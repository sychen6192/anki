import { alignCards } from './align'
import { db, type Local, type LocalDeck } from './db'
import type { CardRecord, CardSuspended, DeckRecord, NoteRecord, ReviewLogRecord } from '../../shared/types'
import { TRASH_DAYS } from '../../shared/limits'
import type { NoteProgress } from '../lib/ankiProgress'
import { newCardFields, State, type FsrsFields } from '../lib/fsrs'
import { liveCardsOf, liveNotesOf } from './queries'
import { stampAfter, stampInOrder } from './stamp'

export interface NoteInput {
  expression: string; reading: string; meaning: string; reversed: boolean; accent: string
  /** 例句,選填 */
  example?: string
}

const now = () => Date.now()

export async function createDeck(name: string, newPerDay = 20): Promise<DeckRecord> {
  const deck: Local<DeckRecord> = {
    id: crypto.randomUUID(), name: name.trim(), new_per_day: newPerDay,
    updated_at: now(), deleted: 0, dirty: 1,
  }
  await db.decks.add(deck)
  return deck
}

export async function updateDeck(id: string, patch: Partial<Pick<DeckRecord, 'name' | 'new_per_day'>>): Promise<void> {
  await db.transaction('rw', db.decks, async () => {
    const deck = await db.decks.get(id)
    if (deck !== undefined) await db.decks.update(id, { ...patch, updated_at: stampAfter([deck]), dirty: 1 })
  })
}

/**
 * 刪牌組:還在的字與卡片一起刪,記號是 2(跟著牌組刪的)。之前就個別刪掉的字不動 ——
 * restoreDeck 靠記號分得出哪些是這次一起刪的
 */
export async function softDeleteDeck(id: string): Promise<void> {
  await db.transaction('rw', [db.decks, db.notes, db.cards], async () => {
    const deck = await db.decks.get(id)
    if (deck === undefined || deck.deleted) return
    const t = stampAfter([deck])
    await db.decks.update(id, { deleted: 2, updated_at: t, dirty: 1 })
    const notes = stampInOrder(await liveNotesOf(id).toArray(), t).map((n) => ({ ...n, deleted: 2 as const, dirty: 1 as const }))
    await db.notes.bulkPut(notes)
    await db.cards.bulkPut(alignCards(notes, await liveCardsOf(id).toArray()))
  })
}

/** 跟著這副牌組一起刪掉的字。舊版 App 刪的牌組沒有記號,只能照時間猜:刪掉的時間不早於牌組的都是 */
async function notesDeletedWith(deck: DeckRecord): Promise<Local<NoteRecord>[]> {
  return (await db.notes.where('[deck_id+deleted]').between([deck.id, 1], [deck.id, 2], true, true).toArray())
    // 沒有內容的:刪掉太久、伺服器已經清掉文字(worker/cleanup.ts)之後才下載到這台的
    .filter((n) => n.expression !== '' && (n.deleted === 2 || (deck.deleted === 1 && n.updated_at >= deck.updated_at)))
}

/**
 * 復原刪掉的牌組:跟著它一起刪的字與卡片都回來,複習進度和先後照舊。回傳救回幾個字。
 * 字的內容沒有變,時間只往後 1 毫秒:別台在刪掉之後又改過的,才不會被這裡的舊內容蓋掉
 */
export async function restoreDeck(id: string): Promise<number> {
  return db.transaction('rw', [db.decks, db.notes, db.cards], async () => {
    const deck = await db.decks.get(id)
    if (deck === undefined || !deck.deleted) return 0
    const notes = (await notesDeletedWith(deck)).map((n) => (
      { ...n, deleted: 0 as const, updated_at: n.updated_at + 1, dirty: 1 as const }))
    await db.notes.bulkPut(notes)
    await db.cards.bulkPut(alignCards(notes, await db.cards.where('deck_id').equals(id).toArray()))
    await db.decks.update(id, { deleted: 0, updated_at: stampAfter([deck]), dirty: 1 })
    return notes.length
  })
}

export interface DeletedDeck { id: string; name: string; at: number; words: number }

/**
 * 還救得回來的牌組(TRASH_DAYS 天內刪的、裡面有字的),剛刪的在前。別台刪的從這台看到的那天算:
 * 抽屜裡的舊平板一個月前刪的,今天才同步上來 —— 這台一直在背的那副突然不見,要找得到、救得回來
 */
export async function deletedDecks(at = now()): Promise<DeletedDeck[]> {
  return db.transaction('r', [db.decks, db.notes], async () => {
    const goneAt = (d: LocalDeck) => Math.max(d.updated_at, d.deleted_seen_at ?? 0)
    const decks = (await db.decks.toArray())
      .filter((d) => d.deleted && d.name !== '' && goneAt(d) > at - TRASH_DAYS * 86400_000)
    const words = await Promise.all(decks.map(notesDeletedWith))
    return decks.map((d, i) => ({ id: d.id, name: d.name, at: goneAt(d), words: words[i].length }))
      .filter((d) => d.words > 0)
      .sort((a, b) => b.at - a.at)
  })
}

function makeCard(
  note: NoteRecord, direction: CardRecord['direction'], t: number, suspended: CardSuspended = 0,
  schedule: FsrsFields | null = null,
): Local<CardRecord> {
  return {
    id: crypto.randomUUID(), note_id: note.id, deck_id: note.deck_id, direction,
    ...(schedule ?? newCardFields(t)), suspended, updated_at: t, deleted: 0, dirty: 1,
  }
}

export async function createNote(deckId: string, input: NoteInput): Promise<NoteRecord> {
  const t = now()
  const note: Local<NoteRecord> = {
    id: crypto.randomUUID(), deck_id: deckId,
    expression: input.expression.trim(), reading: input.reading.trim(), meaning: input.meaning.trim(),
    accent: input.accent.trim(), example: (input.example ?? '').trim(),
    reversed: input.reversed ? 1 : 0, updated_at: t, deleted: 0, dirty: 1,
  }
  await db.transaction('rw', [db.notes, db.cards], async () => {
    await db.notes.add(note)
    await db.cards.add(makeCard(note, 'forward', t))
    if (note.reversed) await db.cards.add(makeCard(note, 'reverse', t))
  })
  return note
}

/** progress:從 Anki 帶過來的進度,沒有的就是新卡 */
export async function createNotes(deckId: string, inputs: (NoteInput & { progress?: NoteProgress })[]): Promise<NoteRecord[]> {
  const t = now()
  // updated_at 逐筆 +1ms:同批匯入的 note 才有穩定的先後,列表能還原匯入順序
  const notes: Local<NoteRecord>[] = inputs.map((input, i) => ({
    id: crypto.randomUUID(), deck_id: deckId,
    expression: input.expression.trim(), reading: input.reading.trim(), meaning: input.meaning.trim(),
    accent: input.accent.trim(), example: (input.example ?? '').trim(),
    reversed: input.reversed ? 1 : 0, updated_at: t + i, deleted: 0, dirty: 1,
  }))
  const cards = notes.flatMap((n, i) => {
    const { progress: p } = inputs[i]
    return (n.reversed ? ['forward', 'reverse'] as const : ['forward'] as const)
      .map((direction) => makeCard(n, direction, n.updated_at, p?.suspended, p?.[direction]))
  })
  await db.transaction('rw', [db.notes, db.cards], async () => {
    await db.notes.bulkAdd(notes)
    await db.cards.bulkAdd(cards)
  })
  return notes
}

/**
 * 幫已經有的字補上例句(再匯入一次、範本後來加了例句):只補還空著的,自己寫過的不動。
 * 幾千個字一次寫回,列表裡維持原本的先後。回傳補了幾個
 */
export async function fillExamples(examples: ReadonlyMap<string, string>): Promise<number> {
  return db.transaction('rw', db.notes, async () => {
    const notes = (await db.notes.bulkGet([...examples.keys()]))
      .filter((n): n is Local<NoteRecord> => n !== undefined && !n.deleted && !n.example)
      .map((n) => ({ ...n, example: examples.get(n.id)!.trim(), dirty: 1 as const }))
      .filter((n) => n.example !== '')
    await db.notes.bulkPut(stampInOrder(notes))
    return notes.length
  })
}

/**
 * 幫這副牌組裡已經有、還沒背過的字接上 Anki 的進度(先匯入了牌組,之後才帶著進度再匯一次)。
 * 在這裡背過、暫停過的不動。回傳接上幾個字、跟著暫停幾個字
 */
export async function fillProgress(deckId: string, progress: ReadonlyMap<string, NoteProgress>): Promise<{ filled: number; paused: number }> {
  return db.transaction('rw', db.cards, async () => {
    const t = now()
    const filled = new Set<string>(), paused = new Set<string>()
    const cards = (await liveCardsOf(deckId).toArray()).flatMap((c) => {
      const p = progress.get(c.note_id)
      if (p === undefined || c.suspended || c.reps > 0 || c.state !== State.New || (p[c.direction] === null && !p.suspended)) return []
      if (p[c.direction] !== null) filled.add(c.note_id)
      if (p.suspended) paused.add(c.note_id)
      return [{ ...c, ...p[c.direction], suspended: p.suspended, updated_at: stampAfter([c], t), dirty: 1 as const }]
    })
    await db.cards.bulkPut(cards)
    return { filled: filled.size, paused: paused.size }
  })
}

/**
 * 改一個字(與它的反向卡)。字已經刪掉了(別的分頁或裝置刪的)就什麼都不寫、回傳 false ——
 * 寫進刪掉的那筆會把反向卡救回來,留下一張找不到字的卡,之後的「復原」也對不上。
 */
export async function updateNote(id: string, patch: Partial<NoteInput>): Promise<boolean> {
  let written = false
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (!note || note.deleted) return
    written = true
    const t = stampAfter([note])
    const reversed: 0 | 1 = patch.reversed === undefined ? note.reversed : patch.reversed ? 1 : 0
    const example = (patch.example ?? note.example ?? '').trim()
    await db.notes.update(id, {
      expression: (patch.expression ?? note.expression).trim(),
      reading: (patch.reading ?? note.reading).trim(),
      meaning: (patch.meaning ?? note.meaning).trim(),
      accent: (patch.accent ?? note.accent).trim(),
      // 有改才寫:這台不知道有沒有例句的字(沒有這一欄),表單上是空白的,寫進空字串會把別台寫好的洗掉
      ...(example !== (note.example ?? '') ? { example } : {}),
      reversed, updated_at: t, dirty: 1,
    })
    await toggleReverse({ ...note, reversed, updated_at: t })
  })
  return written
}

/**
 * 反向卡跟上字的 reversed:關掉就刪、打開就把原本那張救回來(進度照舊),從來沒有過就建一張。
 * 新建、救回來的狀態跟著正向卡 —— 已經會了、先不學的字,開反向卡也不該跑回佇列
 */
async function toggleReverse(note: NoteRecord): Promise<void> {
  const cards = await db.cards.where('note_id').equals(note.id).toArray()
  const suspended = cards.find((c) => c.direction === 'forward' && !c.deleted)?.suspended ?? 0
  await db.cards.bulkPut(alignCards([note], cards).map((c) => (
    c.direction === 'reverse' && !c.deleted ? { ...c, suspended, updated_at: stampAfter([c]) } : c)))
  if (note.reversed && !cards.some((c) => c.direction === 'reverse')) {
    await db.cards.add(makeCard(note, 'reverse', note.updated_at, suspended))
  }
}

/**
 * 為整副牌組還沒有反向卡的 note 批次開啟反向卡。
 * 曾勾過又取消的 note 復原原本那張(保留 id 與複習進度),與 updateNote 同一套規則。
 * 回傳實際開啟的 note 數。
 */
export async function enableReverseCards(deckId: string): Promise<number> {
  let changed = 0
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const targets = stampInOrder((await liveNotesOf(deckId).toArray()).filter((n) => n.reversed === 0))
    for (const note of targets) {
      await db.notes.update(note.id, { reversed: 1, updated_at: note.updated_at, dirty: 1 })
      await toggleReverse({ ...note, reversed: 1 })
      changed++
    }
  })
  return changed
}

/** 改一個字的位置或刪除狀態,它的卡片跟上(見 align.ts) */
async function putNote(note: Local<NoteRecord>, patch: Partial<Pick<NoteRecord, 'deck_id' | 'deleted'>>): Promise<void> {
  const next = { ...note, ...patch, updated_at: stampAfter([note]), dirty: 1 as const }
  await db.notes.put(next)
  await db.cards.bulkPut(alignCards([next], await db.cards.where('note_id').equals(note.id).toArray()))
}

/** 把 note 連同底下所有卡片搬到另一副牌組;排程進度不動。 */
export async function moveNote(id: string, deckId: string): Promise<void> {
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (note !== undefined && !note.deleted) await putNote(note, { deck_id: deckId })
  })
}

export async function softDeleteNote(id: string): Promise<void> {
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (note !== undefined && !note.deleted) await putNote(note, { deleted: 1 })
  })
}

/** 復原剛刪掉的字:它的卡片跟著回來(進度照舊),之前關掉的反向卡維持關掉。跟著牌組刪掉的(2)要整副復原 */
export async function restoreNote(id: string): Promise<void> {
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (note?.deleted === 1) await putNote(note, { deleted: 0 })
  })
}

/** 評分用的是畫面上的舊資料:這張卡在那之後被改過(多半是同步拉到別台的複習),不能拿舊排程蓋掉 */
export class StaleCardError extends Error {
  constructor() {
    super('這張卡在其他裝置更新過了')
    this.name = 'StaleCardError'
  }
}

/**
 * 回傳新增的 review_log id,讓呼叫端可以復原這次評分。
 * `card` 是評分時畫面上的那份:資料庫裡的已經不一樣(被刪、或 updated_at 變了)就丟 StaleCardError,什麼都不寫 ——
 * 比對和寫入在同一個交易裡,中間不會被同步插隊。
 */
export async function applyReview(
  card: CardRecord, fields: FsrsFields, log: Omit<ReviewLogRecord, 'id' | 'card_id'>,
): Promise<string> {
  const logId = crypto.randomUUID()
  await db.transaction('rw', [db.cards, db.review_logs], async () => {
    const cur = await db.cards.get(card.id)
    if (cur === undefined || cur.deleted || cur.updated_at !== card.updated_at) throw new StaleCardError()
    await db.cards.update(card.id, { ...fields, updated_at: stampAfter([cur]), dirty: 1 })
    await db.review_logs.add({ id: logId, card_id: card.id, ...log, dirty: 1 })
  })
  return logId
}

/**
 * 復原一次評分:把卡片的排程欄位還原成 `card` 的內容,並刪掉那筆 review_log。
 * 還原用的是新的 updated_at,所以其他裝置會透過 LWW 收到「還原後」的狀態。
 * 注意:review_logs 在伺服器端是 append-only(無墓碑),若這筆 log 已經推送過,
 * 伺服器上的那一列會留著 — 對單人使用只影響「今日新卡數」的統計,不影響排程。
 */
export async function undoReview(card: CardRecord, logId: string): Promise<void> {
  await db.transaction('rw', [db.cards, db.review_logs], async () => {
    const cur = await db.cards.get(card.id)
    await db.cards.update(card.id, {
      due: card.due, stability: card.stability, difficulty: card.difficulty,
      elapsed_days: card.elapsed_days, scheduled_days: card.scheduled_days,
      learning_steps: card.learning_steps, reps: card.reps, lapses: card.lapses,
      state: card.state, last_review: card.last_review,
      updated_at: stampAfter([card, cur]), dirty: 1,
    })
    await db.review_logs.delete(logId)
  })
}

export interface SuspendedSnapshot { id: string; suspended: CardSuspended }

/**
 * 把一筆 note 底下所有(未刪除)卡片一起設成某個狀態:0 學習中、1 暫停、2 已經會了。
 * 動作以「字」為單位是刻意的:使用者看到的是單字,不是正反兩張卡。
 * 回傳改動前每張卡的值,讓複習頁的「復原」可以精確寫回去。
 */
export async function setNoteSuspended(noteId: string, value: CardSuspended): Promise<SuspendedSnapshot[]> {
  const prev: SuspendedSnapshot[] = []
  await db.transaction('rw', [db.cards], async () => {
    const cards = await db.cards.where('note_id').equals(noteId).filter((c) => !c.deleted).toArray()
    for (const c of cards) {
      prev.push({ id: c.id, suspended: c.suspended ?? 0 })
      if ((c.suspended ?? 0) !== value) await db.cards.update(c.id, { suspended: value, updated_at: stampAfter([c]), dirty: 1 })
    }
  })
  return prev
}

/** 批次版(牌組頁勾選多筆)。回傳實際改到的卡片數,已經是該狀態的不動。 */
export async function setNotesSuspended(noteIds: string[], value: CardSuspended): Promise<number> {
  return (await setNotesSuspendedUndoable(noteIds, value)).length
}

/** 同 setNotesSuspended,回傳改動前的狀態:交給 restoreCardsSuspended 就能復原 */
export async function setNotesSuspendedUndoable(noteIds: string[], value: CardSuspended): Promise<SuspendedSnapshot[]> {
  const prev: SuspendedSnapshot[] = []
  await db.transaction('rw', [db.cards], async () => {
    await db.cards.where('note_id').anyOf(noteIds)
      .filter((c) => !c.deleted && (c.suspended ?? 0) !== value)
      .modify((c) => {
        prev.push({ id: c.id, suspended: (c.suspended ?? 0) as CardSuspended })
        c.suspended = value; c.updated_at = stampAfter([c]); c.dirty = 1
      })
  })
  return prev
}

/** 復原 setNoteSuspended:逐張寫回原值。用新的 updated_at,其他裝置才會經 LWW 收到復原結果。 */
export async function restoreCardsSuspended(prev: SuspendedSnapshot[]): Promise<void> {
  await db.transaction('rw', [db.cards], async () => {
    const cards = await db.cards.bulkGet(prev.map((p) => p.id))
    await db.cards.bulkPut(cards.flatMap((c, i) => (
      c === undefined ? [] : [{ ...c, suspended: prev[i].suspended, updated_at: stampAfter([c]), dirty: 1 as const }])))
  })
}

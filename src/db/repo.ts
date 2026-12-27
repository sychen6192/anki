import { db, type Local } from './db'
import type { CardRecord, CardSuspended, DeckRecord, NoteRecord, ReviewLogRecord } from '../../shared/types'
import { TRASH_DAYS } from '../../shared/limits'
import { newCardFields, type FsrsFields } from '../lib/fsrs'
import { liveCardsOf, liveNotesOf } from './queries'
import { stampAfter, stampInOrder } from './stamp'

export interface NoteInput {
  expression: string; reading: string; meaning: string; reversed: boolean; accent: string
  /** 例句,選填 */
  example?: string
}

const now = () => Date.now()

export async function createDeck(name: string): Promise<DeckRecord> {
  const deck: Local<DeckRecord> = {
    id: crypto.randomUUID(), name: name.trim(), new_per_day: 20,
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
 * 刪牌組:還在的字與卡片一起刪,蓋的時間都不早於牌組的。之前就個別刪掉的字不再蓋章,
 * restoreDeck 才分得出哪些是這次一起刪的
 */
export async function softDeleteDeck(id: string): Promise<void> {
  await db.transaction('rw', [db.decks, db.notes, db.cards], async () => {
    const deck = await db.decks.get(id)
    if (deck === undefined || deck.deleted) return
    const t = stampAfter([deck])
    await db.decks.update(id, { deleted: 1, updated_at: t, dirty: 1 })
    const notes = stampInOrder(await liveNotesOf(id).toArray(), t)
    await db.notes.bulkPut(notes.map((n) => ({ ...n, deleted: 1, dirty: 1 })))
    const cards = await liveCardsOf(id).toArray()
    await db.cards.bulkPut(cards.map((c) => ({ ...c, deleted: 1, updated_at: stampAfter([c], t), dirty: 1 })))
  })
}

/** 跟著牌組一起刪掉的字:牌組刪掉之後字就碰不到了,所以時間不早於牌組的都是 */
async function notesDeletedWith(deck: DeckRecord): Promise<Local<NoteRecord>[]> {
  return (await db.notes.where('[deck_id+deleted]').equals([deck.id, 1]).toArray())
    // 沒有內容的:刪掉太久、伺服器已經清掉文字(worker/cleanup.ts)之後才下載到這台的
    .filter((n) => n.updated_at >= deck.updated_at && n.expression !== '')
}

/** 復原刪掉的牌組:跟著它一起刪的字與卡片都回來,複習進度和先後照舊。回傳救回幾個字 */
export async function restoreDeck(id: string): Promise<number> {
  return db.transaction('rw', [db.decks, db.notes, db.cards], async () => {
    const deck = await db.decks.get(id)
    if (deck === undefined || !deck.deleted) return 0
    const notes = stampInOrder(await notesDeletedWith(deck))
    await db.notes.bulkPut(notes.map((n) => ({ ...n, deleted: 0, dirty: 1 })))
    // 每個字該有哪幾張卡看它自己的設定,不看卡片的時間:關掉的反向卡不回來;
    // 同一個方向有兩張的(兩台各自開過反向卡,見 sync.ts 的 reconcile),只留後來才刪的那張
    const reversed = new Map(notes.map((n) => [n.id, n.reversed]))
    const back = new Map<string, Local<CardRecord>>()
    for (const c of await db.cards.where('deck_id').equals(id).toArray()) {
      const both = reversed.get(c.note_id)
      if (both === undefined || (c.direction === 'reverse' && !both)) continue
      const key = `${c.note_id}|${c.direction}`
      const other = back.get(key)
      if (other === undefined || c.updated_at > other.updated_at) back.set(key, c)
    }
    await db.cards.bulkPut([...back.values()].map((c) => ({ ...c, deleted: 0, updated_at: stampAfter([c]), dirty: 1 })))
    await db.decks.update(id, { deleted: 0, updated_at: stampAfter([deck]), dirty: 1 })
    return notes.length
  })
}

export interface DeletedDeck { id: string; name: string; at: number; words: number }

/** 還救得回來的牌組(TRASH_DAYS 天內刪的、裡面有字的),剛刪的在前 */
export async function deletedDecks(at = now()): Promise<DeletedDeck[]> {
  return db.transaction('r', [db.decks, db.notes], async () => {
    const decks = (await db.decks.toArray())
      .filter((d) => d.deleted === 1 && d.name !== '' && d.updated_at > at - TRASH_DAYS * 86400_000)
    const words = await Promise.all(decks.map(notesDeletedWith))
    return decks.map((d, i) => ({ id: d.id, name: d.name, at: d.updated_at, words: words[i].length }))
      .filter((d) => d.words > 0)
      .sort((a, b) => b.at - a.at)
  })
}

function makeCard(
  note: NoteRecord, direction: CardRecord['direction'], t: number, suspended: CardSuspended = 0,
): Local<CardRecord> {
  return {
    id: crypto.randomUUID(), note_id: note.id, deck_id: note.deck_id, direction,
    ...newCardFields(t), suspended, updated_at: t, deleted: 0, dirty: 1,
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

export async function createNotes(deckId: string, inputs: NoteInput[]): Promise<NoteRecord[]> {
  const t = now()
  // updated_at 逐筆 +1ms:同批匯入的 note 才有穩定的先後,列表能還原匯入順序
  const notes: Local<NoteRecord>[] = inputs.map((input, i) => ({
    id: crypto.randomUUID(), deck_id: deckId,
    expression: input.expression.trim(), reading: input.reading.trim(), meaning: input.meaning.trim(),
    accent: input.accent.trim(), example: (input.example ?? '').trim(),
    reversed: input.reversed ? 1 : 0, updated_at: t + i, deleted: 0, dirty: 1,
  }))
  const cards = notes.flatMap((n) => n.reversed
    ? [makeCard(n, 'forward', n.updated_at), makeCard(n, 'reverse', n.updated_at)]
    : [makeCard(n, 'forward', n.updated_at)])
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
      .filter((n): n is Local<NoteRecord> => n !== undefined && !n.deleted && n.example === '')
      .map((n) => ({ ...n, example: examples.get(n.id)!.trim(), dirty: 1 as const }))
      .filter((n) => n.example !== '')
    await db.notes.bulkPut(stampInOrder(notes))
    return notes.length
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
    await db.notes.update(id, {
      expression: (patch.expression ?? note.expression).trim(),
      reading: (patch.reading ?? note.reading).trim(),
      meaning: (patch.meaning ?? note.meaning).trim(),
      accent: (patch.accent ?? note.accent).trim(),
      example: (patch.example ?? note.example ?? '').trim(),
      reversed, updated_at: t, dirty: 1,
    })
    const cardsOfNote = await db.cards.where('note_id').equals(id).toArray()
    const rev = cardsOfNote.find((c) => c.direction === 'reverse')
    // 新建的反向卡跟著正向卡的狀態:已經會了的字,開反向卡也不該跑回佇列
    const inherited = cardsOfNote.find((c) => c.direction === 'forward' && !c.deleted)?.suspended ?? 0
    if (reversed && rev?.deleted) {
      // 復原保留舊複習進度;狀態跟著正向卡(已經會了/先不學的字,復原的反向卡也不該跑回佇列)
      await db.cards.update(rev.id, { deleted: 0, suspended: inherited, updated_at: stampAfter([rev]), dirty: 1 })
    } else if (reversed && !rev) {
      await db.cards.add(makeCard({ ...note, reversed }, 'reverse', t, inherited))
    } else if (!reversed && rev && !rev.deleted) {
      await db.cards.update(rev.id, { deleted: 1, updated_at: stampAfter([rev]), dirty: 1 })
    }
  })
  return written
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
      const cardsOfNote = await db.cards.where('note_id').equals(note.id).toArray()
      const rev = cardsOfNote.find((c) => c.direction === 'reverse')
      const inherited = cardsOfNote.find((c) => c.direction === 'forward' && !c.deleted)?.suspended ?? 0
      if (rev && rev.deleted) await db.cards.update(rev.id, { deleted: 0, suspended: inherited, updated_at: stampAfter([rev]), dirty: 1 })
      else if (!rev) await db.cards.add(makeCard({ ...note, reversed: 1 }, 'reverse', note.updated_at, inherited))
      changed++
    }
  })
  return changed
}

/** 把 note 連同底下所有卡片搬到另一副牌組;排程進度不動。 */
export async function moveNote(id: string, deckId: string): Promise<void> {
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (!note || note.deleted) return // 刪掉的字不搬(不然刪除的時間戳被改掉,「復原」就對不上它的卡)
    await db.notes.update(id, { deck_id: deckId, updated_at: stampAfter([note]), dirty: 1 })
    await db.cards.where('note_id').equals(id).modify((c) => { c.deck_id = deckId; c.updated_at = stampAfter([c]); c.dirty = 1 })
  })
}

export async function softDeleteNote(id: string): Promise<void> {
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (note === undefined || note.deleted) return
    const cards = (await db.cards.where('note_id').equals(id).toArray()).filter((c) => !c.deleted)
    // 字和卡片蓋同一個時間;已經刪掉的卡不再蓋章,restoreNote 才分得出哪些是這次一起刪的
    const t = stampAfter([note, ...cards])
    await db.notes.update(id, { deleted: 1, updated_at: t, dirty: 1 })
    await db.cards.bulkPut(cards.map((c) => ({ ...c, deleted: 1, updated_at: t, dirty: 1 })))
  })
}

/**
 * 復原剛刪掉的筆記:筆記與「跟著它一起刪」的卡片(同一個時間戳)改回未刪除,時間戳往前推讓 LWW 傳播。
 * 在這之前就刪掉的卡(例如先前關掉的反向卡)維持刪除。
 */
export async function restoreNote(id: string): Promise<void> {
  await db.transaction('rw', [db.notes, db.cards], async () => {
    const note = await db.notes.get(id)
    if (note === undefined || note.deleted !== 1) return
    const deletedAt = note.updated_at
    const t = stampAfter([note])
    await db.notes.update(id, { deleted: 0, updated_at: t, dirty: 1 })
    await db.cards.where('note_id').equals(id)
      .filter((c) => c.deleted === 1 && c.updated_at === deletedAt)
      .modify({ deleted: 0, updated_at: t, dirty: 1 })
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

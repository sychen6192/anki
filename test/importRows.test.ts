import 'fake-indexeddb/auto'
import { beforeEach, describe, it, expect, vi, afterEach } from 'vitest'
import { db } from '../src/db/db'
import { importRows } from '../src/db/importRows'
import { createDeck, createNote, softDeleteDeck } from '../src/db/repo'
import { liveCardsOf, liveNotesOf } from '../src/db/queries'
import { newCardFields, State, type FsrsFields } from '../src/lib/fsrs'
import type { NoteProgress } from '../src/lib/ankiProgress'
import type { ParsedRow } from '../src/lib/csv'

const row = (expression: string, over: Partial<ParsedRow> = {}): ParsedRow =>
  ({ expression, reading: '', meaning: `${expression}的意思`, accent: '', example: '', ...over })
/** 字典:每個字都查得到重音 1 */
const annotate = (async <T extends ParsedRow>(rows: T[]) =>
  ({ rows: rows.map((r) => ({ ...r, accent: r.accent || '1' })), filled: rows.filter((r) => r.accent === '').length, missed: 0 })) as never
const offline = (async () => { throw new Error('Failed to fetch') }) as never

beforeEach(async () => {
  await db.transaction('rw', db.tables, async () => { for (const t of db.tables) await t.clear() })
})
afterEach(() => vi.unstubAllGlobals())

describe('importRows', () => {
  it('建立新牌組、補重音、寫入字與卡片(反向卡照選擇)', async () => {
    const { summary, deckId } = await importRows({ newName: '動詞' }, [row('食べる', { example: '食べる。' }), row('飲む')], true, annotate)
    expect(summary).toEqual({ imported: 2, skipped: [], examples: 0, progress: 0, paused: 0, annotated: 2, missed: 0, annotateSkipped: false })
    expect((await db.decks.get(deckId))!.name).toBe('動詞')
    const notes = await liveNotesOf(deckId).toArray()
    expect(notes.map((n) => [n.expression, n.accent, n.example]).sort()).toEqual([['食べる', '1', '食べる。'], ['飲む', '1', '']])
    expect(await liveCardsOf(deckId).count()).toBe(4)
  })

  it('以名字找牌組:有同名的就加進去,已經有的字跳過;沒有才建', async () => {
    const first = await importRows({ name: '動詞' }, [row('食べる')], false, annotate)
    const again = await importRows({ name: '動詞' }, [row('食べる'), row('飲む')], false, annotate)
    expect(again.deckId).toBe(first.deckId)
    expect(again.summary).toMatchObject({ imported: 1, examples: 0 })
    expect(again.summary.skipped.map((r) => r.expression)).toEqual(['食べる'])
    expect(await db.decks.count()).toBe(1)
  })

  it('範本選的每天幾個新字:新建的牌組照選的;本來就有同名的,他自己設的不改', async () => {
    const { deckId } = await importRows({ name: '動詞', newPerDay: 5 }, [row('食べる')], false, null)
    expect((await db.decks.get(deckId))!.new_per_day).toBe(5)
    await importRows({ name: '動詞', newPerDay: 30 }, [row('飲む')], false, null)
    expect((await db.decks.get(deckId))!.new_per_day).toBe(5)
  })

  it('newName 一定新建一副,就算有同名的', async () => {
    await importRows({ newName: '動詞' }, [row('食べる')], false, annotate)
    await importRows({ newName: '動詞' }, [row('食べる')], false, annotate)
    expect(await db.decks.count()).toBe(2)
  })

  it('查不到字典(離線)照樣匯入,重音先空著', async () => {
    const { summary, deckId } = await importRows({ newName: '動詞' }, [row('食べる')], false, offline)
    expect(summary).toMatchObject({ imported: 1, annotateSkipped: true })
    expect((await liveNotesOf(deckId).toArray())[0].accent).toBe('')
  })

  it('範本自帶重音(annotate 給 null):不查字典,離線也不說「沒連上字典」', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    const { summary, deckId } = await importRows({ name: '範本' }, [row('食べる', { accent: '2' }), row('おはようございます')], false, null)
    expect(summary).toEqual({ imported: 2, skipped: [], examples: 0, progress: 0, paused: 0, annotated: 0, missed: 0, annotateSkipped: false })
    expect((await liveNotesOf(deckId).toArray()).map((n) => n.accent).sort()).toEqual(['', '2'])
  })

  it('選好的牌組在按下匯入前被刪掉:講清楚,一個字都不寫', async () => {
    const deck = await createDeck('A')
    await softDeleteDeck(deck.id)
    await expect(importRows({ id: deck.id }, [row('食べる')], false, annotate)).rejects.toThrow('已經刪除')
    expect(await db.notes.count()).toBe(0)
  })

  it('兩次匯入同時跑(查字典那幾秒又按了一次):每個字只進來一次', async () => {
    const [a, b] = await Promise.all([
      importRows({ name: '動詞' }, [row('食べる'), row('飲む')], false, annotate),
      importRows({ name: '動詞' }, [row('食べる'), row('飲む')], false, annotate),
    ])
    expect(a.summary.imported + b.summary.imported).toBe(2)
    expect(a.deckId).toBe(b.deckId)
    expect(await db.notes.count()).toBe(2)
  })
})

describe('已經有的字補上例句', () => {
  it('還沒有例句的補上(會同步);自己寫過例句的、意思與重音都不動', async () => {
    const deck = await createDeck('動詞')
    const blank = await createNote(deck.id, { expression: '食べる', reading: 'たべる', meaning: '自己改的意思', accent: '2', reversed: false })
    const mine = await createNote(deck.id, { expression: '飲む', reading: 'のむ', meaning: '喝', accent: '', reversed: false, example: '自分の例文。' })
    const other = await createNote(deck.id, { expression: '行く', reading: 'いく', meaning: '去', accent: '', reversed: false })
    await db.notes.toCollection().modify({ dirty: 0 })
    const { summary } = await importRows({ name: '動詞' }, [
      row('食べる', { reading: 'たべる', example: 'パンを食べる。\n吃麵包。', accent: '9' }),
      row('飲む', { reading: 'のむ', example: '水を飲む。' }),
      row('行く', { reading: 'ゆく', example: '学校へ行く。' }), // 讀音不同,是另一個字
    ], false, annotate)
    expect(summary).toMatchObject({ imported: 1, examples: 1 })
    expect(await db.notes.get(blank.id)).toMatchObject({ example: 'パンを食べる。\n吃麵包。', meaning: '自己改的意思', accent: '2', dirty: 1 })
    expect(await db.notes.get(mine.id)).toMatchObject({ example: '自分の例文。', dirty: 0 })
    expect(await db.notes.get(other.id)).toMatchObject({ example: '', dirty: 0 })
  })

  it('整份都已經有了、只補例句:列表裡的先後不變', async () => {
    const words = ['一', '二', '三', '四']
    const { deckId } = await importRows({ name: '數字' }, words.map((w) => row(w)), false, annotate)
    const order = async () => (await liveNotesOf(deckId).toArray()).sort((a, b) => a.updated_at - b.updated_at).map((n) => n.expression)
    const before = await order()
    const { summary } = await importRows({ name: '數字' }, [...words].reverse().map((w) => row(w, { example: `${w}です。` })), false, annotate)
    expect(summary).toMatchObject({ imported: 0, examples: 4 })
    expect(await order()).toEqual(before)
  })

  it('同一份裡重複的字:用第一個有例句的', async () => {
    await importRows({ name: '動詞' }, [row('食べる')], false, annotate)
    await importRows({ name: '動詞' }, [row('食べる'), row('食べる', { example: '一つ目。' }), row('食べる', { example: '二つ目。' })], false, annotate)
    expect((await db.notes.toArray()).map((n) => n.example)).toEqual(['一つ目。'])
  })
})

describe('從 Anki 帶過來的進度', () => {
  const schedule = (interval: number): FsrsFields => ({
    due: 1_800_000_000_000 + interval, stability: interval, difficulty: 6, elapsed_days: 0, scheduled_days: interval, learning_steps: 0,
    reps: 5, lapses: 1, state: State.Review, last_review: 1_790_000_000_000,
  })
  const progress = (over: Partial<NoteProgress> = {}): NoteProgress => ({ forward: schedule(30), reverse: null, suspended: 0, ...over })
  const cardsOf = async (deckId: string) => {
    const words = new Map((await liveNotesOf(deckId).toArray()).map((n) => [n.id, n.expression]))
    return new Map((await liveCardsOf(deckId).toArray()).map((c) => [`${words.get(c.note_id)} ${c.direction}`, c]))
  }

  it('新加的字:照原本的排程,沒背過的是新卡;反向卡、暫停一起帶', async () => {
    const { summary, deckId } = await importRows({ newName: '動詞' }, [
      row('食べる', { progress: progress({ reverse: schedule(7) }) }),
      row('飲む', { progress: progress() }),
      row('行く', { progress: progress({ forward: null, suspended: 1 }) }),
      row('来る'),
    ], true, null)
    expect(summary).toMatchObject({ imported: 4, progress: 2, paused: 1 })
    const cards = await cardsOf(deckId)
    expect(cards.get('食べる forward')).toMatchObject({ ...schedule(30), suspended: 0, dirty: 1 })
    expect(cards.get('食べる reverse')).toMatchObject({ ...schedule(7), suspended: 0 })
    expect(cards.get('飲む forward')).toMatchObject(schedule(30))
    for (const fresh of ['飲む reverse', '行く forward', '行く reverse', '来る forward', '来る reverse']) {
      const { due: _, ...fields } = newCardFields(0)
      expect(cards.get(fresh), fresh).toMatchObject(fields)
    }
    expect(['行く forward', '行く reverse', '来る forward'].map((k) => cards.get(k)!.suspended)).toEqual([1, 1, 0])
  })

  it('先匯過一次、還沒背的字:再帶著進度匯一次就接上;在這裡背過、暫停的不動', async () => {
    const words = ['食べる', '飲む', '行く', '来る']
    const { deckId } = await importRows({ newName: '動詞' }, words.map((w) => row(w)), true, null)
    const before = await cardsOf(deckId)
    await db.cards.update(before.get('飲む forward')!.id, { reps: 1, state: State.Learning })
    await db.cards.update(before.get('行く forward')!.id, { suspended: 2 })
    await db.cards.toCollection().modify({ dirty: 0 })
    const { summary } = await importRows({ id: deckId }, words.map((w) => row(w, { progress: progress({ suspended: w === '来る' ? 1 : 0 }) })), false, null)
    expect(summary).toMatchObject({ imported: 0, progress: 2, paused: 1 })
    const after = await cardsOf(deckId)
    expect(after.get('食べる forward')).toMatchObject({ ...schedule(30), suspended: 0, dirty: 1 })
    expect(after.get('食べる forward')!.updated_at).toBeGreaterThan(before.get('食べる forward')!.updated_at)
    // Anki 裡沒有反向卡的進度:原本的反向卡還是新卡
    expect(after.get('食べる reverse')).toMatchObject({ state: State.New, dirty: 0 })
    expect(after.get('来る forward')).toMatchObject({ ...schedule(30), suspended: 1 })
    expect(after.get('飲む forward')).toMatchObject({ reps: 1, state: State.Learning, dirty: 0 })
    expect(after.get('行く forward')).toMatchObject({ reps: 0, state: State.New, suspended: 2, dirty: 0 })
    // 同一份再匯一次:都接過了,什麼都不做
    await db.cards.toCollection().modify({ dirty: 0 })
    expect((await importRows({ id: deckId }, words.map((w) => row(w, { progress: progress() })), false, null)).summary).toMatchObject({ imported: 0, progress: 0 })
    expect(await db.cards.where('dirty').equals(1).count()).toBe(0)
  })

  it('同一個字在 Anki 的兩副牌組裡都有:不管背過的是哪一份,進度都接得上;例句、重音也互補', async () => {
    const copies = (w: string) => [
      row(w, { progress: progress({ forward: null, suspended: 1 }) }), // 前面那份暫停、沒背過
      row(w, { progress: progress(), accent: '2', example: `${w}。` }),
      row(w),
    ]
    const { summary, deckId } = await importRows({ newName: '全部' }, copies('食べる'), false, null)
    expect(summary).toMatchObject({ imported: 1, progress: 1, paused: 0 })
    expect(summary.skipped).toHaveLength(2)
    expect((await cardsOf(deckId)).get('食べる forward')).toMatchObject({ ...schedule(30), suspended: 0 })
    expect((await liveNotesOf(deckId).toArray())[0]).toMatchObject({ accent: '2', example: '食べる。' })

    // 先匯了單字、之後才帶著進度再匯:一樣
    const later = await importRows({ newName: '先匯字' }, [row('飲む')], false, null)
    expect((await importRows({ id: later.deckId }, copies('飲む'), false, null)).summary).toMatchObject({ imported: 0, progress: 1, examples: 1 })
    expect((await cardsOf(later.deckId)).get('飲む forward')).toMatchObject({ ...schedule(30), suspended: 0 })
  })
})

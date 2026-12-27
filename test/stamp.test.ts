import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../src/db/db'
import {
  applyReview, createDeck, createNote, createNotes, deletedDecks, enableReverseCards, fillExamples, moveNote, restoreCardsSuspended,
  restoreDeck, restoreNote, setNoteSuspended, setNotesSuspended, setNotesSuspendedUndoable, softDeleteDeck, softDeleteNote,
  undoReview, updateDeck, updateNote,
} from '../src/db/repo'
import { stampAfter, stampInOrder } from '../src/db/stamp'
import { exportBackup, importBackup, pruneToBackup } from '../src/lib/backup'
import { inAddedOrder } from '../src/lib/csv'
import { rate } from '../src/lib/fsrs'
import { getFsrsSettings, saveFsrsSettings } from '../src/lib/fsrsSettings'
import { reconcile } from '../src/lib/sync'

beforeEach(async () => {
  await db.delete()
  await db.open()
})

const input = (expression: string, over: object = {}) => ({ expression, reading: '', meaning: 'm', reversed: true, accent: '', ...over })

describe('stampAfter / stampInOrder', () => {
  it('不早於 from,而且比原本的都新', () => {
    expect(stampAfter([], 100)).toBe(100)
    expect(stampAfter([{ updated_at: 50 }, undefined], 100)).toBe(100)
    expect(stampAfter([{ updated_at: 100 }], 100)).toBe(101)
    expect(stampAfter([{ updated_at: 300 }, { updated_at: 200 }], 100)).toBe(301)
  })

  it('照原本的先後往後排,每一列都比自己原本的新', () => {
    const rows = [{ id: 'c', updated_at: 500 }, { id: 'a', updated_at: 1 }, { id: 'b', updated_at: 100 }]
    expect(stampInOrder(rows, 100)).toEqual([
      { id: 'a', updated_at: 100 }, { id: 'b', updated_at: 101 }, { id: 'c', updated_at: 501 },
    ])
    expect(rows[0].updated_at).toBe(500) // 不改到傳進來的
  })
})

describe('別台的時鐘比較快:這台後改的還是贏得過(LWW)', () => {
  const AHEAD = 10 * 60_000

  /** 一副牌組、兩個字(正反各一張卡)、設定;每一列都是別台在「10 分鐘後」存的、已經同步過 */
  async function synced() {
    const deck = await createDeck('A')
    const [note, other] = await createNotes(deck.id, [input('猫'), input('犬')])
    await saveFsrsSettings(await getFsrsSettings())
    return { deck, note, other, card: (await fromAhead()).find((c) => c.note_id === note.id && c.direction === 'forward')! }
  }
  async function fromAhead() {
    const t = Date.now() + AHEAD
    for (const table of [db.decks, db.notes, db.cards, db.settings]) {
      await (table as typeof db.decks).toCollection().modify({ updated_at: t, dirty: 0 })
    }
    return db.cards.toArray()
  }

  type Ctx = Awaited<ReturnType<typeof synced>>
  const review = (c: Ctx) => {
    const { fields, log } = rate(c.card, 3, Date.now())
    return applyReview(c.card, fields, log)
  }
  const cases: [string, (c: Ctx) => Promise<unknown>][] = [
    ['改牌組名稱', (c) => updateDeck(c.deck.id, { name: 'B' })],
    ['刪牌組', (c) => softDeleteDeck(c.deck.id)],
    ['復原牌組', async (c) => { await softDeleteDeck(c.deck.id); await fromAhead(); await restoreDeck(c.deck.id) }],
    ['改字', (c) => updateNote(c.note.id, { meaning: '貓咪' })],
    ['關掉反向卡', (c) => updateNote(c.note.id, { reversed: false })],
    ['再打開反向卡', async (c) => { await updateNote(c.note.id, { reversed: false }); await fromAhead(); await updateNote(c.note.id, { reversed: true }) }],
    ['整副開反向卡', async (c) => { await updateNote(c.note.id, { reversed: false }); await fromAhead(); await enableReverseCards(c.deck.id) }],
    ['補例句', (c) => fillExamples(new Map([[c.note.id, '猫がいる。']]))],
    ['搬到別副', async (c) => moveNote(c.note.id, (await createDeck('B')).id)],
    ['刪字', (c) => softDeleteNote(c.note.id)],
    ['復原字', async (c) => { await softDeleteNote(c.note.id); await fromAhead(); await restoreNote(c.note.id) }],
    ['評分', review],
    ['復原評分', async (c) => { const log = await review(c); await fromAhead(); await undoReview(c.card, log) }],
    ['已經會了', (c) => setNoteSuspended(c.note.id, 2)],
    ['批次先不學', (c) => setNotesSuspended([c.note.id, c.other.id], 1)],
    ['復原批次', async (c) => { const prev = await setNotesSuspendedUndoable([c.note.id], 1); await fromAhead(); await restoreCardsSuspended(prev) }],
    ['改設定', async () => saveFsrsSettings({ ...await getFsrsSettings(), desired_retention: 0.8 })],
    ['還原備份', async () => importBackup(await exportBackup())],
    ['還原後刪掉備份裡沒有的', async () => pruneToBackup(JSON.stringify({ version: 1 }))],
    ['收斂:別台刪了牌組,字還活著', async (c) => { await db.decks.update(c.deck.id, { deleted: 1 }); await reconcile() }],
  ]
  it.each(cases)('%s', async (_name, change) => {
    const ctx = await synced()
    const before = Date.now() + AHEAD - 1000 // 每一列都比這個晚
    await change(ctx)
    const rows = [db.decks, db.notes, db.cards, db.settings]
    const changed = (await Promise.all(rows.map((t) => (t as typeof db.decks).toArray()))).flat().filter((r) => r.dirty === 1)
    expect(changed.length).toBeGreaterThan(0)
    // 新加的列(搬去的那副、新的卡)沒有舊的可以輸;有舊的那些,時間都要比 10 分鐘後還晚
    for (const r of changed) if (r.name !== 'B' || r.id === ctx.deck.id) expect(r.updated_at).toBeGreaterThan(before)
  })
})

describe('一次改很多字,列表的先後不變', () => {
  const words = Array.from({ length: 30 }, (_, i) => `字${String(i).padStart(2, '0')}`)
  const order = async () => inAddedOrder((await db.notes.toArray()).filter((n) => !n.deleted)).map((n) => n.expression)

  it('整副開反向卡', async () => {
    const deck = await createDeck('A')
    await createNotes(deck.id, words.map((w) => input(w, { reversed: false })))
    expect(await enableReverseCards(deck.id)).toBe(30)
    expect(await order()).toEqual(words)
  })

  it('還原備份', async () => {
    const deck = await createDeck('A')
    await createNotes(deck.id, words.map((w) => input(w)))
    await importBackup(await exportBackup())
    expect(await order()).toEqual(words)
  })

  it('刪掉整副再復原', async () => {
    const deck = await createDeck('A')
    await createNotes(deck.id, words.map((w) => input(w)))
    await softDeleteDeck(deck.id)
    await restoreDeck(deck.id)
    expect(await order()).toEqual(words)
  })
})

describe('還原備份之後的「最近刪除的牌組」', () => {
  it('備份當時就刪掉的不算剛刪的;還原時被整理掉的救得回來', async () => {
    const old = await createDeck('備份前就刪了')
    await createNote(old.id, input('一'))
    await softDeleteDeck(old.id)
    const kept = await createDeck('留著')
    await createNote(kept.id, input('二'))
    const backup = await exportBackup()

    // 同步中還原:備份裡沒有的牌組(備份之後才加的)從雲端拉回來,再整理掉
    await importBackup(backup)
    const later = await createDeck('備份之後加的')
    await createNotes(later.id, [input('三'), input('四')])
    expect(await deletedDecks()).toEqual([])
    await pruneToBackup(backup)
    expect((await deletedDecks()).map((d) => [d.name, d.words])).toEqual([['備份之後加的', 2]])
    expect(await restoreDeck(later.id)).toBe(2)
    expect((await db.cards.where('deck_id').equals(later.id).toArray()).filter((c) => !c.deleted)).toHaveLength(4)
  })
})

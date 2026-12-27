import 'fake-indexeddb/auto'
import { beforeEach, describe, it, expect } from 'vitest'
import Dexie from 'dexie'

const V1_STORES = {
  decks: 'id, dirty',
  notes: 'id, deck_id, dirty',
  cards: 'id, note_id, deck_id, due, dirty',
  review_logs: 'id, card_id, reviewed_at, dirty',
  meta: 'key',
}

/** 建一個 accent 功能之前的舊資料庫(schema v1),裡面的 note 沒有 accent 欄 */
async function seedV1(notes: Record<string, unknown>[]) {
  const v1 = new Dexie('anki-pwa')
  v1.version(1).stores(V1_STORES)
  await v1.open()
  await v1.table('notes').bulkAdd(notes)
  v1.close()
}

beforeEach(async () => {
  await Dexie.delete('anki-pwa')
})

describe('Dexie schema v1 → v2 升級', () => {
  it('舊 note 沒有 accent 欄時補成空字串,其餘欄位原封不動', async () => {
    await seedV1([{
      id: 'n1', deck_id: 'd1', expression: '犬', reading: 'いぬ', meaning: '狗',
      reversed: 0, updated_at: 123, deleted: 0, dirty: 1,
    }])

    const { db } = await import('../src/db/db')
    await db.open()
    const note = await db.notes.get('n1')

    expect(note!.accent).toBe('')
    expect(note!.expression).toBe('犬')
    expect(note!.reading).toBe('いぬ')
    expect(note!.updated_at).toBe(123)
    expect(note!.dirty).toBe(1)
    db.close()
  })

  it('升級當下已經帶 accent 的資料不會被清掉', async () => {
    await seedV1([{
      id: 'n1', deck_id: 'd1', expression: '橋', reading: 'はし', meaning: '橋',
      accent: '2', reversed: 0, updated_at: 1, deleted: 0, dirty: 0,
    }])

    const { db } = await import('../src/db/db')
    await db.open()
    expect((await db.notes.get('n1'))!.accent).toBe('2')
    db.close()
  })
})

describe('Dexie schema v2 → v3 升級', () => {
  it('多出 settings 表,既有資料原封不動', async () => {
    const v2 = new Dexie('anki-pwa')
    v2.version(2).stores(V1_STORES) // v2 的 stores 定義與 v1 相同,只是補了 accent
    await v2.open()
    await v2.table('notes').add({
      id: 'n1', deck_id: 'd1', expression: '犬', reading: 'いぬ', meaning: '狗',
      accent: '2', reversed: 0, updated_at: 123, deleted: 0, dirty: 0,
    })
    v2.close()

    const { db } = await import('../src/db/db')
    await db.open()
    expect(await db.settings.count()).toBe(0)
    await db.settings.put({ id: 'fsrs', value: '{}', updated_at: 1, deleted: 0, dirty: 1 })
    expect(await db.settings.where('dirty').equals(1).count()).toBe(1)
    expect((await db.notes.get('n1'))!.accent).toBe('2')
    db.close()
  })
})

describe('Dexie schema v3 → v4 升級', () => {
  const V3_STORES = { ...V1_STORES, settings: 'id, dirty' }
  const cardRow = (over: Record<string, unknown>) => ({
    id: 'c', note_id: 'n1', deck_id: 'd1', direction: 'forward', due: 1, stability: 1, difficulty: 5,
    elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: null,
    updated_at: 1, deleted: 0, dirty: 0, ...over,
  })

  it('舊卡片沒有 suspended 時補 0;升級當下已經帶值的不動', async () => {
    const v3 = new Dexie('anki-pwa')
    v3.version(3).stores(V3_STORES)
    await v3.open()
    await v3.table('cards').bulkAdd([cardRow({ id: 'old' }), cardRow({ id: 'known', suspended: 2 })])
    v3.close()

    const { db } = await import('../src/db/db')
    await db.open()
    expect((await db.cards.get('old'))!.suspended).toBe(0)
    expect((await db.cards.get('known'))!.suspended).toBe(2)
    db.close()
  })
})

describe('Dexie schema v4 → v5 升級', () => {
  const V4_STORES = { ...V1_STORES, settings: 'id, dirty' }
  const noteRow = (over: Record<string, unknown>) => ({
    id: 'n', deck_id: 'd1', expression: '犬', reading: 'いぬ', meaning: '狗', accent: '2', reversed: 0,
    updated_at: 123, deleted: 0, dirty: 1, ...over,
  })
  const cardRow = (over: Record<string, unknown>) => ({
    id: 'c', note_id: 'n1', deck_id: 'd1', direction: 'forward', due: 1, stability: 1, difficulty: 5,
    elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: null,
    suspended: 0, updated_at: 1, deleted: 0, dirty: 0, ...over,
  })

  it('舊的字沒有例句那一欄,不補成空白(推上去會洗掉別台寫好的);已經有的、其餘欄位都原封不動', async () => {
    const v4 = new Dexie('anki-pwa')
    v4.version(4).stores(V4_STORES)
    await v4.open()
    await v4.table('notes').bulkAdd([noteRow({ id: 'n1' }), noteRow({ id: 'n2', example: '犬がいる。' })])
    await v4.table('meta').bulkAdd([{ key: 'sync_space', value: 'aaaa-bbbb-cccc' }, { key: 'sync_cursor', value: 99 }])
    v4.close()

    const { db } = await import('../src/db/db')
    await db.open()
    expect(await db.notes.get('n1')).toEqual(noteRow({ id: 'n1' }))
    expect(await db.notes.get('n2')).toEqual(noteRow({ id: 'n2', example: '犬がいる。' }))
    // 更新後第一次同步從頭核對一次:以前合併留下的殘骸、舊版沒收下的例句
    expect(await db.meta.get('sync_cursor')).toBeUndefined()
    expect(await db.meta.get('reconcile_pending')).toBeDefined()
    expect((await db.meta.get('sync_space'))!.value).toBe('aaaa-bbbb-cccc')
    db.close()
  })

  it('原本的卡片與紀錄都進得了新的索引;缺 suspended 的卡(怪資料)也補上,不會從佇列消失', async () => {
    const v4 = new Dexie('anki-pwa')
    v4.version(4).stores(V4_STORES)
    await v4.open()
    const { suspended: _s, ...broken } = cardRow({ id: 'c2' })
    await v4.table('cards').bulkAdd([cardRow({ id: 'c1' }), broken, cardRow({ id: 'c3', suspended: 1 }), cardRow({ id: 'c4', deleted: 1 })])
    await v4.table('notes').add(noteRow({ id: 'n1' }))
    await v4.table('review_logs').add({ id: 'l1', card_id: 'c1', rating: 1, state: 2, reviewed_at: 5, dirty: 0 })
    v4.close()

    const { db } = await import('../src/db/db')
    const { countNewCards, liveCardsOf, liveNotesOf, reviewStats } = await import('../src/db/queries')
    await db.open()
    expect(await countNewCards(['d1'])).toBe(2)
    expect((await liveCardsOf('d1').toArray()).map((c) => c.id).sort()).toEqual(['c1', 'c2', 'c3'])
    expect(await liveNotesOf('d1').count()).toBe(1)
    expect((await reviewStats(new Date(2026, 0, 1, 4).getTime(), 30)).retention.all).toEqual({ passed: 0, total: 1 })
    db.close()
  })
})

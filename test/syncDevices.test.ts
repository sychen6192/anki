import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { db } from '../src/db/db'
import {
  applyReview, createDeck, createNote, createNotes, deletedDecks, moveNote, restoreDeck, softDeleteDeck, softDeleteNote, updateDeck,
  updateNote,
} from '../src/db/repo'
import { syncNow } from '../src/lib/sync'
import type { CardRecord } from '../shared/types'
import { DAY, makeSpace, MIN, now, problems, useDevices, wait } from './devices'

const word = (expression: string) => ({ expression, reading: '', meaning: '意思', reversed: false, accent: '' })
const cardOf = async (noteId: string) => (await db.cards.where('note_id').equals(noteId).filter((c) => !c.deleted).first())!
async function review(noteId: string): Promise<void> {
  const c: CardRecord = await cardOf(noteId)
  const { due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, lapses } = c
  await applyReview(c, {
    due: due + DAY, stability, difficulty, elapsed_days, scheduled_days, learning_steps, lapses, reps: c.reps + 1, state: 2, last_review: now(),
  }, { rating: 3, state: c.state, due, stability, difficulty, elapsed_days, last_elapsed_days: 0, scheduled_days, reviewed_at: now() })
}
const live = async () => (await db.notes.filter((n) => !n.deleted).toArray()).map((n) => n.expression).sort()

/** 兩台都有同一副牌組、裡面幾個字 */
async function twoDevices(...words: string[]) {
  const space = makeSpace({ devices: 2 })
  await space.on(0)
  const deck = await createDeck('A')
  const notes = []
  for (const w of words) { wait(1000); notes.push(await createNote(deck.id, word(w))) }
  await space.settle(1)
  wait(MIN)
  return { space, deck, notes }
}
/** 全部同步完:每台與伺服器一模一樣,沒有對不上的 */
async function same(space: ReturnType<typeof makeSpace>) {
  await space.settle()
  const views = await space.views()
  for (const [who, view] of Object.entries(views)) expect(view, who).toEqual(views['伺服器'])
  expect(await problems(true)).toEqual([])
}

describe('兩台各自離線改過,再同步', () => {
  useDevices()

  it('字搬到別副、舊牌組刪掉,另一台剛好複習過那個字:卡片跟著過去,那次複習也還在', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬')
    await space.on(1); await review(n.id)
    wait(MIN)
    await space.on(0)
    const other = await createDeck('B')
    await moveNote(n.id, other.id)
    await softDeleteDeck(deck.id)
    await same(space)
    expect(await cardOf(n.id)).toMatchObject({ deck_id: other.id, reps: 1 })
    expect(await deletedDecks()).toEqual([]) // 舊牌組裡沒有東西了
  })

  it('先搬走、另一台後來才複習:卡片一樣跟著字', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬')
    const other = await createDeck('B')
    await moveNote(n.id, other.id)
    await softDeleteDeck(deck.id)
    wait(MIN)
    await space.on(1); await review(n.id)
    await same(space)
    expect(await cardOf(n.id)).toMatchObject({ deck_id: other.id, reps: 1 })
  })

  it('一台把字搬走、另一台後來改了它的意思:字留在原本那副,卡片也回去;那副刪掉再復原,字和進度都回來', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬')
    await space.on(0)
    await review(n.id)
    await moveNote(n.id, (await createDeck('B')).id)
    wait(MIN)
    await space.on(1); await updateNote(n.id, { meaning: '狗狗' })
    await same(space)
    expect(await db.notes.get(n.id)).toMatchObject({ meaning: '狗狗', deck_id: deck.id })
    expect(await cardOf(n.id)).toMatchObject({ deck_id: deck.id, reps: 1 })
    await softDeleteDeck(deck.id)
    expect(await db.cards.filter((c) => !c.deleted).count()).toBe(0)
    expect(await restoreDeck(deck.id)).toBe(1)
    expect(await cardOf(n.id)).toMatchObject({ deck_id: deck.id, reps: 1 })
    await same(space)
  })

  it('一台刪了一個字、另一台後來又改了它:字留著,卡片也要在(不然看得到卻永遠不會出現)', async () => {
    const { space, notes: [n] } = await twoDevices('犬')
    await space.on(0); await review(n.id); await softDeleteNote(n.id)
    wait(MIN)
    await space.on(1); await updateNote(n.id, { meaning: '狗狗' })
    await same(space)
    expect((await db.notes.get(n.id))!).toMatchObject({ meaning: '狗狗', deleted: 0 })
    expect(await cardOf(n.id)).toMatchObject({ reps: 1 })
  })

  it('刪掉再復原,不會洗掉另一台還沒同步的複習', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬', '猫')
    await space.on(1); await review(n.id)
    wait(MIN)
    await space.on(0); await softDeleteDeck(deck.id)
    wait(MIN)
    await restoreDeck(deck.id)
    await same(space)
    expect(await live()).toEqual(['犬', '猫'])
    expect(await cardOf(n.id)).toMatchObject({ reps: 1 })
  })

  it('刪掉再復原,中間另一台改了一個字:改的留著', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬', '猫')
    await space.on(0); await softDeleteDeck(deck.id)
    wait(MIN)
    await space.on(1); await updateNote(n.id, { meaning: '狗狗' })
    wait(MIN)
    await space.on(0); await restoreDeck(deck.id)
    await same(space)
    expect(await live()).toEqual(['犬', '猫'])
    expect(await db.notes.get(n.id)).toMatchObject({ meaning: '狗狗' })
  })

  it('兩台都刪了同一副,晚刪的那台不知道新加的字:復原時全部都回來', async () => {
    const { space, deck } = await twoDevices('一', '二', '三')
    await space.on(0)
    for (const w of ['四', '五']) await createNote(deck.id, word(w))
    await softDeleteDeck(deck.id)
    wait(MIN)
    await space.on(1); await softDeleteDeck(deck.id)
    await same(space)
    expect(await deletedDecks()).toMatchObject([{ id: deck.id, words: 5 }])
    expect(await restoreDeck(deck.id)).toBe(5)
    await same(space)
    expect(await live()).toEqual(['一', '三', '二', '五', '四'])
  })

  it('一台刪了整副、另一台後來改了牌組的設定:牌組留下來,字也要在', async () => {
    const { space, deck, notes } = await twoDevices('一', '二')
    await space.on(0)
    await softDeleteNote(notes[1].id) // 之前就個別刪掉的
    wait(MIN)
    await softDeleteDeck(deck.id)
    wait(MIN)
    await space.on(1); await updateDeck(deck.id, { new_per_day: 5 })
    await same(space)
    expect(await db.decks.get(deck.id)).toMatchObject({ new_per_day: 5, deleted: 0 })
    expect(await live()).toEqual(['一'])
  })

  it('整副刪掉只推了一半就斷線:另一台先看到完整的牌組,推完才整副消失;復原時一個字都不少', async () => {
    const { space, deck } = await twoDevices()
    // 一批只有 200 列:字和卡片加起來超過,刪掉時就要分兩批推
    await createNotes(deck.id, Array.from({ length: 120 }, (_, i) => word(`字${i}`)))
    await space.settle(2)
    await space.on(0); await softDeleteDeck(deck.id)
    let sent = 0
    const cut = ((input: never, init?: RequestInit) => (init?.method === 'POST' && ++sent > 1
      ? Promise.resolve(new Response('', { status: 400 })) : space.fetchFn(input, init))) as typeof fetch
    expect((await syncNow(cut)).ok).toBe(false)
    expect((await space.sync(1)).ok).toBe(true)
    expect((await live()).length).toBe(120)
    expect(await problems(true)).toEqual([])
    await same(space)
    expect(await live()).toEqual([])
    expect(await deletedDecks()).toMatchObject([{ id: deck.id, words: 120 }])
    expect(await restoreDeck(deck.id)).toBe(120)
    await same(space)
    expect((await live()).length).toBe(120)
  })

  it('很久沒開的裝置一個月前刪的,今天才同步上來:一直在背的這台找得到、救得回來', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬')
    await space.on(1); await softDeleteDeck(deck.id)
    for (let i = 0; i < 31; i++) { wait(DAY); await space.on(0); await review(n.id); await space.sync(0) }
    await space.sync(1)
    await space.sync(0)
    expect((await db.decks.get(deck.id))!.deleted).toBe(2)
    expect(await deletedDecks()).toMatchObject([{ id: deck.id, words: 1, at: now() }])
    await restoreDeck(deck.id)
    await same(space)
    expect(await cardOf(n.id)).toMatchObject({ reps: 31 })
    expect(JSON.stringify(space.pushes)).not.toMatch(/dirty|deleted_seen_at/) // 只存在這台的欄位不推上去
    // 過了三十天就不再列
    await softDeleteDeck(deck.id)
    expect(await deletedDecks(now() + 29 * DAY)).toHaveLength(1)
    expect(await deletedDecks(now() + 31 * DAY)).toHaveLength(0)
  })

  it('刪掉超過 30 天、伺服器已經清掉文字之後才同步到:這台自己的內容留著,救得回來,別台也跟著回來', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬')
    await space.on(0); await updateNote(n.id, { example: '犬がいる。' }); await review(n.id)
    await space.settle(2)
    await space.on(1); await softDeleteDeck(deck.id); await space.sync(1)
    wait(31 * DAY)
    space.purge()
    expect(space.tables.notes.get(n.id)).toMatchObject({ expression: '', deleted: 2 })
    await space.sync(0)
    expect(await live()).toEqual([])
    expect(await deletedDecks()).toMatchObject([{ name: 'A', words: 1 }])
    await restoreDeck(deck.id)
    await same(space)
    expect(space.tables.decks.get(deck.id)).toMatchObject({ name: 'A', deleted: 0 })
    expect(space.tables.notes.get(n.id)).toMatchObject({ expression: '犬', meaning: '意思', example: '犬がいる。', deleted: 0 })
    expect(await cardOf(n.id)).toMatchObject({ reps: 1 })
  })

  it('別台的時鐘快,兩台都在它改過之後改了同一副(時間只能蓋成一樣的):最後大家都一樣,不會一直互相蓋', async () => {
    const space = makeSpace({ devices: 3, skews: [0, 0, 10 * MIN] })
    await space.on(0)
    const deck = await createDeck('A')
    const n = await createNote(deck.id, word('犬'))
    await space.settle(2)
    await space.on(2); await updateDeck(deck.id, { name: '改名' })
    await space.settle(1); await space.sync(0); await space.sync(1)
    // 兩台的時鐘都還沒走到那個時間:一台刪掉、一台改設定
    await space.on(0); await softDeleteDeck(deck.id)
    await space.on(1); await updateDeck(deck.id, { new_per_day: 5 })
    const stamps = []
    for (const d of [0, 1]) { await space.on(d); stamps.push((await db.decks.get(deck.id))!.updated_at) }
    expect(stamps[0]).toBe(stamps[1])
    await same(space)
    const pushed = space.pushes.length
    await space.settle(2)
    expect(space.pushes.length).toBe(pushed)
    // 先同步的那台算數,字跟著牌組
    expect((await db.decks.get(deck.id))!.deleted).toBe(2)
    expect((await db.notes.get(n.id))!.deleted).toBe(2)
  })

  it('時間剛好一樣、這台又還沒推上去的:不會被蓋掉,推上去之後大家都用這台的', async () => {
    const { space, deck, notes: [n] } = await twoDevices('犬')
    const t = now() + 10 * MIN // 兩台的時鐘都還沒走到的時間
    await space.on(1)
    await db.notes.update(n.id, { meaning: '第二台', updated_at: t, dirty: 1 })
    await space.sync(1)
    // 第一台正在下載的時候又改了同一個字
    await space.on(0)
    const slow = (async (input: never, init?: RequestInit) => {
      const res = await space.fetchFn(input, init)
      if (init?.method !== 'POST') await db.notes.update(n.id, { meaning: '第一台', updated_at: t, dirty: 1 })
      return res
    }) as typeof fetch
    await syncNow(slow)
    expect(await db.notes.get(n.id)).toMatchObject({ meaning: '第一台', deck_id: deck.id, updated_at: t + 1 })
    await same(space)
    expect((await db.notes.get(n.id))!.meaning).toBe('第一台')
  })

  it('時鐘快的裝置之前個別刪掉的字,不會跟著整副一起復原', async () => {
    const space = makeSpace({ devices: 2, skews: [0, 10 * MIN] })
    await space.on(0)
    const deck = await createDeck('A')
    await createNote(deck.id, word('一'))
    const gone = await createNote(deck.id, word('二'))
    await space.settle(1)
    await space.on(1); await softDeleteNote(gone.id) // 時間蓋的是十分鐘後
    await space.settle(2)
    wait(MIN)
    await space.on(0); await softDeleteDeck(deck.id)
    expect(await deletedDecks()).toMatchObject([{ words: 1 }])
    expect(await restoreDeck(deck.id)).toBe(1)
    await same(space)
    expect(await live()).toEqual(['一'])
  })
})

describe('舊版 App 留下的字(沒有例句那一欄)', () => {
  useDevices()

  it('在舊版改過、更新後才推上去:別台寫好的例句還在,也會補回這台', async () => {
    const space = makeSpace({ devices: 2 })
    await space.on(0)
    const deck = await createDeck('A')
    const n = await createNote(deck.id, word('犬'))
    await space.settle(1)
    // 第二台是舊版:本機的字沒有例句欄,離線改了意思
    await space.on(1)
    await db.notes.where('id').equals(n.id).modify((row) => { delete row.example })
    wait(MIN)
    await space.on(0); await updateNote(n.id, { example: '犬がいる。' }); await space.sync(0)
    wait(MIN)
    await space.on(1)
    await db.notes.update(n.id, { meaning: '狗狗', updated_at: now(), dirty: 1 })
    // 更新成新版,同步
    await space.sync(1)
    expect(space.pushes.at(-1)!.notes[0]).not.toHaveProperty('example')
    expect(await db.notes.get(n.id)).toMatchObject({ meaning: '狗狗', example: '犬がいる。' })
    await space.sync(0)
    expect(await db.notes.get(n.id)).toMatchObject({ meaning: '狗狗', example: '犬がいる。' })
  })

  it('不知道有沒有例句的字,只改別的欄位時不會寫進空白;整副刪掉再復原也不會', async () => {
    const deck = await createDeck('A')
    const n = await createNote(deck.id, word('犬'))
    await db.notes.where('id').equals(n.id).modify((row) => { delete row.example })
    await updateNote(n.id, { meaning: '狗狗', example: '' }) // 編輯表單上例句那格是空的
    expect(await db.notes.get(n.id)).not.toHaveProperty('example')
    await softDeleteDeck(deck.id)
    await restoreDeck(deck.id)
    expect(await db.notes.get(n.id)).not.toHaveProperty('example')
    await updateNote(n.id, { example: ' 犬がいる。 ' })
    expect((await db.notes.get(n.id))!.example).toBe('犬がいる。')
    await updateNote(n.id, { example: '' }) // 知道有、自己清掉的才寫空白
    expect((await db.notes.get(n.id))!.example).toBe('')
  })
})

describe('伺服器的資料庫從備份還原到比較早的時候', () => {
  useDevices()

  /** 備份之後兩台又做了各種事、都同步了,然後伺服器還原 */
  async function restored(byScript: boolean) {
    const { space, deck, notes: [n, gone] } = await twoDevices('犬', '猫')
    const restore = space.backup()
    await space.on(0)
    const added = await createNote(deck.id, word('鳥'))
    await review(n.id); await review(added.id)
    await space.on(1); await softDeleteNote(gone.id); await createDeck('B')
    await space.settle(2)
    const before = await space.views()
    const logs = [...space.tables.review_logs.keys()].sort()
    restore(byScript)
    expect(space.tables.notes.has(added.id)).toBe(false)
    expect(space.tables.review_logs.size).toBe(0)
    return { space, deck, before, logs }
  }

  it.each([true, false])('備份之後新增的、複習的、刪掉的,第一台同步的時候就補回去了(照腳本還原:%s)', async (byScript) => {
    const { space, before, logs } = await restored(byScript)
    await space.sync(0)
    expect((await space.views())['伺服器']).toEqual(before['伺服器'])
    expect([...space.tables.review_logs.keys()].sort()).toEqual(logs)
    await same(space)
    expect(await space.views()).toEqual(before)
    // 核對一次就好,之後照常
    const pushed = space.pushes.length
    const asked: string[] = []
    await space.on(1)
    await syncNow((async (input: never, init?: RequestInit) => { asked.push(String(input)); return space.fetchFn(input, init) }) as typeof fetch)
    expect(asked).toHaveLength(1)
    expect(asked[0]).not.toContain('since=0&')
    expect(space.pushes.length).toBe(pushed)
  })

  it('還原之後、另一台同步之前,這台已經推了新的:另一台兩邊都不會漏', async () => {
    const { space, deck, before } = await restored(true)
    await space.on(0)
    for (const w of ['馬', '牛', '羊']) await createNote(deck.id, word(w))
    await space.sync(0)
    await space.sync(1)
    expect(await live()).toEqual(['犬', '鳥', '馬', '牛', '羊'].sort())
    await same(space)
    // 之前的卡片(含複習進度)一張都沒變
    const after = (await space.views())['伺服器'].cards
    for (const c of before['伺服器'].cards) expect(after).toContainEqual(c)
  })

  it('核對到一半斷線:下次從頭來,一樣補得齊', async () => {
    const { space, before } = await restored(true)
    await space.on(0)
    let gets = 0
    const flaky = (async (input: never, init?: RequestInit) => {
      if (init?.method !== 'POST' && ++gets === 2) throw new TypeError('Failed to fetch')
      return space.fetchFn(input, init)
    }) as typeof fetch
    expect((await syncNow(flaky)).ok).toBe(false)
    expect(space.tables.review_logs.size).toBe(0)
    await space.sync(0)
    expect((await space.views())['伺服器']).toEqual(before['伺服器'])
  })

  it('還原過之後才加入的裝置:照常下載,不會多推什麼', async () => {
    const { space, before } = await restored(true)
    await space.settle(2)
    const fresh = makeSpace({ devices: 1 })
    await fresh.on(0) // 全新的一台,接到同一個伺服器
    await db.meta.put({ key: 'sync_space', value: 'testkey' })
    const pushed = space.pushes.length
    const asked: string[] = []
    expect(await syncNow((async (input: never, init?: RequestInit) => { asked.push(String(input)); return space.fetchFn(input, init) }) as typeof fetch)).toEqual({ ok: true })
    expect(asked).toHaveLength(1)
    expect(space.pushes.length).toBe(pushed)
    expect(await live()).toEqual(before['伺服器'].notes.filter((r) => !r.deleted).map((r) => r.expression as string).sort())
  })
})

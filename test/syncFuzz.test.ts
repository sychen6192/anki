import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { db } from '../src/db/db'
import {
  applyReview, createDeck, createNote, deletedDecks, enableReverseCards, fillExamples, moveNote, restoreDeck, restoreNote,
  setNoteSuspended, softDeleteDeck, softDeleteNote, undoReview, updateDeck, updateNote,
} from '../src/db/repo'
import { stampAfter } from '../src/db/stamp'
import { reconcile } from '../src/lib/sync'
import { DAY, makeSpace, MIN, now, problems, random, seedIds, useDevices, wait, type Random } from './devices'

/**
 * 幾台裝置各自亂改、隨時斷線、時鐘不準,最後都要一致,而且沒有對不上的資料。
 * 亂數是固定的:哪個種子失敗,就用那個種子重現。要多跑一些:FUZZ=1001-2000 npx vitest run test/syncFuzz.test.ts
 */
const [first, last] = (process.env.FUZZ ?? '1-10').split('-').map(Number)
const SEEDS = Array.from({ length: last - first + 1 }, (_, i) => first + i)

const live = async () => {
  const pick = (rows: { id: string; deleted: number }[]) => rows.filter((r) => !r.deleted)
    .map(({ dirty: _d, updated_at: _u, deleted_seen_at: _s, ...r }: any) => r).sort((a, b) => (a.id < b.id ? -1 : 1))
  return { decks: pick(await db.decks.toArray()), notes: pick(await db.notes.toArray()), cards: pick(await db.cards.toArray()) }
}

/**
 * 刪掉再復原之後,什麼都不能變。只有一種例外:兩台各自開過反向卡,同一個方向有兩張(整理時刪掉一張),
 * 復原時可能換成另一張 —— 一樣只有一張,而且背過的次數不能比原本少
 */
async function expectSame(before: Awaited<ReturnType<typeof live>>): Promise<void> {
  const after = await live()
  const count = new Map<string, number>()
  const side = (c: { note_id: string; direction: string }) => `${c.note_id}/${c.direction}`
  for (const c of await db.cards.toArray()) count.set(side(c), (count.get(side(c)) ?? 0) + 1)
  const split = (s: typeof before) => ({
    ...s,
    cards: s.cards.filter((c) => count.get(side(c)) === 1),
    twins: s.cards.filter((c) => count.get(side(c)) !== 1).map((c) => `${side(c)}/${c.deck_id}`).sort(),
  })
  expect(split(after), '刪掉再復原').toEqual(split(before))
  const reps = new Map(after.cards.map((c) => [side(c), c.reps]))
  for (const c of before.cards) expect(reps.get(side(c)), '復原後的進度').toBeGreaterThanOrEqual(c.reps)
}

/** 使用者會做的一件事 */
async function act(rand: Random): Promise<void> {
  wait(1 + Math.floor(rand() * MIN))
  const pick = <T,>(xs: T[]): T | undefined => xs[Math.floor(rand() * xs.length)]
  const some = (what: string) => `${what}${Math.floor(rand() * 99)}`
  const deck = pick(await db.decks.filter((d) => !d.deleted).toArray())
  const note = pick(await db.notes.filter((n) => !n.deleted).toArray())
  const r = rand()
  if (deck === undefined || r < 0.06) return void await createDeck(some('牌組'))
  if (note === undefined || r < 0.28) {
    return void await createNote(deck.id, { expression: some('字'), reading: '', meaning: '意思', reversed: rand() < 0.3, accent: '' })
  }
  if (r < 0.34) return void await updateNote(note.id, { reversed: rand() < 0.5, meaning: some('改') })
  if (r < 0.38) return void await updateNote(note.id, { example: rand() < 0.3 ? '' : some('例句') })
  if (r < 0.40) return void await fillExamples(new Map([[note.id, some('補')]]))
  // 舊版 App 改的字:沒有例句那一欄
  if (r < 0.42) {
    return void await db.notes.where('id').equals(note.id).modify((n) => {
      delete n.example; n.meaning = some('舊'); n.updated_at = stampAfter([n]); n.dirty = 1
    })
  }
  if (r < 0.50) return void await moveNote(note.id, deck.id)
  if (r < 0.55) return void await softDeleteNote(note.id)
  if (r < 0.60) return void await setNoteSuspended(note.id, pick([0, 1, 2] as const)!)
  if (r < 0.63) return void await enableReverseCards(deck.id)
  if (r < 0.68) return void await updateDeck(deck.id, { name: some('改名') })
  if (r < 0.82) {
    const card = pick(await db.cards.filter((c) => !c.deleted).toArray())
    if (card === undefined) return
    const before = await live()
    const id = await applyReview(card, { ...card, reps: card.reps + 1, state: 2, due: now() + DAY, last_review: now() }, {
      rating: 3, state: card.state, due: card.due, stability: card.stability, difficulty: card.difficulty,
      elapsed_days: 0, last_elapsed_days: 0, scheduled_days: 0, reviewed_at: now(),
    })
    if (rand() < 0.2) { await undoReview(card, id); expect(await live(), '復原評分').toEqual(before) }
    return
  }
  // 刪掉馬上復原:什麼都不能變。上次下載到一半斷線、還對不上的除外 —— 復原時會順便對齊
  if (r < 0.90) {
    const before = await live()
    const sound = (await problems()).length === 0
    if (r < 0.86) {
      await softDeleteNote(note.id)
      await restoreNote(note.id)
    } else {
      await softDeleteDeck(deck.id)
      const listed = (await deletedDecks()).find((d) => d.id === deck.id)?.words ?? 0
      if (sound) expect(listed, '最近刪除列的字數').toBe(before.notes.filter((n) => n.deck_id === deck.id).length)
      expect(await restoreDeck(deck.id), '救回來的字數').toBe(listed)
    }
    if (sound) await expectSame(before)
    return
  }
  if (r < 0.95) return void await softDeleteDeck(deck.id)
  const gone = pick(await deletedDecks())
  if (gone !== undefined) expect(await restoreDeck(gone.id), '救回來的字數').toBe(gone.words)
}

async function run(seed: number, devices: number, skew: number): Promise<void> {
  const rand = random(seed)
  seedIds(seed)
  const space = makeSpace({ devices, random: rand, skews: Array.from({ length: devices }, () => Math.floor((rand() - 0.5) * 2 * skew)) })
  // 上次同步有沒有拉完整:沒拉完的話,字到了、卡片還沒到是正常的
  const whole = Array(devices).fill(true)
  // 伺服器在哪一輪備份、哪一輪還原(有的種子不還原)
  const [backupAt, restoreAt] = [Math.floor(rand() * 8), 4 + Math.floor(rand() * 16)]
  let restore = space.backup()
  let rewound = false
  for (let round = 0; round < 12; round++) {
    if (round === backupAt) restore = space.backup()
    if (round === restoreAt && restoreAt > backupAt) { restore(); rewound = true }
    const d = Math.floor(rand() * devices)
    await space.on(d)
    for (let i = 0; i < 1 + Math.floor(rand() * 6); i++) await act(rand)
    if (rand() < 0.75) whole[d] = (await space.sync(d)).ok
    // 伺服器剛還原、別台還沒補完:卡片先到、字還沒到也是正常的
    if (whole[d] && !rewound) expect(await problems(), `第 ${round + 1} 輪`).toEqual([])
    if (rand() < 0.04) { wait(31 * DAY); space.purge() }
  }
  await space.settle()
  const pushed = space.pushes.length
  await space.settle(1)
  expect(space.pushes.length, '都一致了就不再推').toBe(pushed)
  const views = await space.views()
  for (const [who, view] of Object.entries(views)) expect(view, who).toEqual(views['伺服器'])
  for (let d = 0; d < devices; d++) {
    await space.on(d)
    expect(await problems(true)).toEqual([])
    expect(await reconcile(), '整張表再看一遍').toBe(0)
  }
  // 全部一致之後伺服器還原到以前:裝置會補回去,和還原之前一樣
  const logs = [...space.tables.review_logs.keys()].sort()
  restore(rand() < 0.5)
  await space.settle(2)
  expect(await space.views(), '伺服器還原之後').toEqual(views)
  expect([...space.tables.review_logs.keys()].sort(), '伺服器還原之後的複習紀錄').toEqual(logs)
}

describe('幾台裝置各自亂改,同步之後都一樣、資料都對得上', () => {
  useDevices()
  it.each(SEEDS)('一台(種子 %i)', (seed) => run(seed, 1, 0))
  it.each(SEEDS)('兩台(種子 %i)', (seed) => run(seed, 2, 0))
  it.each(SEEDS)('三台,時鐘最多差二十分鐘(種子 %i)', (seed) => run(seed, 3, 10 * MIN))
})

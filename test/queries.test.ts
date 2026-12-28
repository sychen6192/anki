import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db, type Local } from '../src/db/db'
import {
  cardOverview, cardsOfLogs, countNewCards, currentStreak, decksToday, LEECH_LAPSES, leeches, newPerDay, queueCandidates,
  reviewLogsOf, reviewStats, reviewStatsOf, todayReviewLogs,
} from '../src/db/queries'
import { State } from '../src/lib/fsrs'
import {
  buildMultiDeckQueue, deckQueue, LEARN_AHEAD_MS, newOverLimit, splitCounts, startOfToday, todayCards,
} from '../src/lib/queue'
import { DAY, streakDays } from '../src/lib/stats'
import { nextLearningDue } from '../src/lib/useNow'
import type { CardRecord, DeckRecord, NoteRecord, ReviewLogRecord } from '../shared/types'

/** 固定種子的亂數:失敗時看種子就能重現 */
function rng(seed: number) {
  let x = seed
  return () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    return x / 0x7fffffff
  }
}

const MIN = 60_000
// 下午三點:離換日線夠遠,「今天」的前後都放得下資料
const NOW = new Date(2026, 6, 15, 15, 0, 0).getTime()

/** 隨機但什麼情況都有的資料:刪掉的、暫停的、各種狀態、剛看過的、逾期的、好幾個月的紀錄 */
async function seed(n: number): Promise<{ decks: DeckRecord[]; cards: CardRecord[]; logs: ReviewLogRecord[] }> {
  const rand = rng(n)
  const pick = <T,>(...xs: T[]): T => xs[Math.floor(rand() * xs.length)]
  let id = 0
  const uid = (p: string) => `${p}${String(Math.floor(rand() * 1e9)).padStart(9, '0')}-${id++}`
  const decks: Local<DeckRecord>[] = Array.from({ length: 4 }, (_, i) => ({
    id: uid('d'), name: `牌組 ${i}`, new_per_day: pick(0, 1, 3, 20), updated_at: NOW, deleted: i === 3 ? 1 : 0, dirty: 0,
  }))
  const notes: Local<NoteRecord>[] = []
  const cards: Local<CardRecord>[] = []
  const logs: Local<ReviewLogRecord>[] = []
  for (let i = 0; i < 60; i++) {
    const deck = pick(...decks)
    const deleted = deck.deleted || rand() < 0.1 ? 1 as const : 0 as const
    const suspended = rand() < 0.15 ? pick(1 as const, 2 as const) : 0 as const
    const created = NOW - Math.floor(rand() * 90) * DAY - i
    const note: Local<NoteRecord> = {
      id: uid('n'), deck_id: deck.id, expression: `字${i}`, reading: '', meaning: `意思${i}`, accent: '', example: '',
      reversed: rand() < 0.4 ? 1 : 0, updated_at: created, deleted, dirty: 0,
    }
    notes.push(note)
    for (const direction of note.reversed ? ['forward', 'reverse'] as const : ['forward'] as const) {
      const state = pick(State.New, State.New, State.Learning, State.Review, State.Review, State.Relearning)
      const due = state === State.New ? created
        : state === State.Review ? NOW + Math.floor((rand() * 40 - 10) * DAY)
          : NOW + Math.floor((rand() * 90 - 30) * MIN) // 學習中:過期的、馬上到期的、20 分鐘以外的都有
      const card: Local<CardRecord> = {
        id: uid('c'), note_id: note.id, deck_id: deck.id, direction, due,
        stability: 3, difficulty: 5, elapsed_days: 0, scheduled_days: 0, learning_steps: 0,
        reps: state === State.New ? 0 : 3, lapses: state === State.New ? 0 : Math.floor(rand() * 8), state,
        last_review: state === State.New ? null : NOW - DAY, suspended, updated_at: NOW - Math.floor(rand() * 9) * DAY,
        deleted, dirty: 0,
      }
      cards.push(card)
      const history = state === State.New ? 0 : 1 + Math.floor(rand() * 6)
      for (let k = 0; k < history; k++) {
        logs.push({
          id: uid('l'), card_id: card.id, rating: pick(1, 2, 3, 3, 4), state: k === 0 ? State.New : pick(State.Learning, State.Review, State.Review),
          due, stability: 3, difficulty: 5, elapsed_days: 1, last_elapsed_days: 1, scheduled_days: 1,
          // 集中在最近幾天才有連續天數;一部分就在剛才(正反兩面要隔開)
          reviewed_at: rand() < 0.2 ? NOW - Math.floor(rand() * 40) * MIN : NOW - Math.floor(rand() * rand() * 100 * DAY),
          dirty: 0,
        })
      }
    }
  }
  await db.decks.bulkAdd(decks)
  await db.notes.bulkAdd(notes)
  await db.cards.bulkAdd(cards)
  await db.review_logs.bulkAdd(logs)
  return { decks: decks.filter((d) => !d.deleted), cards: await db.cards.toArray(), logs: await db.review_logs.toArray() }
}

beforeEach(async () => { await Promise.all(db.tables.map((t) => t.clear())) })

describe('索引查詢和整張表一起算的結果一樣', () => {
  it.each(Array.from({ length: 12 }, (_, i) => i + 1))('首頁的張數、字數與喚醒時間(種子 %i)', async (n) => {
    const { decks, cards, logs } = await seed(n)
    const todayLogs = logs.filter((l) => l.reviewed_at >= startOfToday(NOW))
    const got = await decksToday(decks, NOW)
    for (const d of decks) {
      const full = todayCards(deckQueue(d.id, d.new_per_day, cards, todayLogs, NOW))
      const mine = cards.filter((c) => c.deck_id === d.id)
      expect(got.get(d.id)).toEqual({
        counts: splitCounts(full),
        words: new Set(mine.filter((c) => !c.deleted).map((c) => c.note_id)).size,
        wakeAt: nextLearningDue(mine, NOW, LEARN_AHEAD_MS),
      })
    }
  })

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))('複習的佇列,含加碼新卡(種子 %i)', async (n) => {
    const { decks, cards, logs } = await seed(n)
    const todayLogs = logs.filter((l) => l.reviewed_at >= startOfToday(NOW))
    const gotLogs = await todayReviewLogs(NOW)
    const answered = await cardsOfLogs(gotLogs)
    expect(newOverLimit(decks, answered, gotLogs, NOW)).toBe(newOverLimit(decks, cards, todayLogs, NOW))
    for (const extra of [0, 5]) {
      const pool = await queueCandidates(decks, answered, NOW, extra)
      expect(buildMultiDeckQueue(decks, pool, gotLogs, NOW, extra)).toEqual(buildMultiDeckQueue(decks, cards, todayLogs, NOW, extra))
      for (const d of decks) {
        const one = await queueCandidates([d], answered, NOW, extra)
        expect(deckQueue(d.id, d.new_per_day + extra, one, gotLogs, NOW))
          .toEqual(deckQueue(d.id, d.new_per_day + extra, cards, todayLogs, NOW))
      }
    }
    // 現在一天會出幾張新卡:照上限,快學完的只算剩下的
    expect(await newPerDay(decks)).toBe(decks.reduce((sum, d) => sum + Math.min(d.new_per_day,
      cards.filter((c) => c.deck_id === d.id && !c.deleted && !c.suspended && c.state === State.New).length), 0))
    const live = new Set(decks.map((d) => d.id))
    expect(await countNewCards([...live])).toBe(
      cards.filter((c) => live.has(c.deck_id) && !c.deleted && !c.suspended && c.state === State.New).length)
  })

  it.each([1, 2, 3, 4])('統計:全部牌組用數的,和逐筆算的一樣(種子 %i)', async (n) => {
    const { decks, cards, logs } = await seed(n)
    const today = startOfToday(NOW)
    const got = await reviewStats(today, 119)
    expect(got).toEqual(reviewStatsOf(logs, today, 119))
    expect(await currentStreak(today)).toBe(streakDays(logs.map((l) => l.reviewed_at), today))
    for (const d of decks) {
      const ids = new Set(cards.filter((c) => c.deck_id === d.id).map((c) => c.id))
      const mine = await reviewLogsOf(d.id)
      const byId = (a: ReviewLogRecord, b: ReviewLogRecord) => (a.id < b.id ? -1 : 1)
      expect([...mine].sort(byId)).toEqual(logs.filter((l) => ids.has(l.card_id)).sort(byId))
    }
  })

  it.each([1, 2, 3, 4])('卡片狀態與未來到期量(種子 %i)', async (n) => {
    const { decks, cards } = await seed(n)
    const today = startOfToday(NOW)
    const live = new Set(decks.map((d) => d.id))
    const all = cards.filter((c) => !c.deleted && live.has(c.deck_id))
    const active = all.filter((c) => !c.suspended)
    const scheduled = active.filter((c) => c.state !== State.New)
    const forecast = new Array<number>(30).fill(0)
    for (const c of scheduled) {
      const i = Math.floor((Math.max(c.due, today) - today) / DAY)
      if (i < 30) forecast[i] += 1
    }
    expect(await cardOverview([...live], today, 30)).toEqual({
      news: active.filter((c) => c.state === State.New).length,
      learning: active.filter((c) => c.state === State.Learning || c.state === State.Relearning).length,
      review: active.filter((c) => c.state === State.Review).length,
      known: all.filter((c) => c.suspended === 2).length,
      paused: all.filter((c) => c.suspended === 1).length,
      overdue: scheduled.filter((c) => c.due < today).length,
      forecast,
    })
  })

  it('常忘的字:忘最多次的在前,正反兩張取多的;刪掉的、已會的、別副牌組的不算', async () => {
    const { decks, cards } = await seed(7)
    const live = new Set(decks.map((d) => d.id))
    const worst = new Map<string, number>()
    for (const c of cards) {
      if (c.deleted || c.suspended || !live.has(c.deck_id) || c.lapses < LEECH_LAPSES) continue
      worst.set(c.note_id, Math.max(worst.get(c.note_id) ?? 0, c.lapses))
    }
    const got = await leeches([...live], 5)
    expect(got.length).toBe(Math.min(5, worst.size))
    expect(got.map((l) => l.lapses)).toEqual([...worst.values()].sort((a, b) => b - a).slice(0, 5))
    for (const l of got) expect(worst.get(l.note.id)).toBe(l.lapses)
  })
})

describe('連續天數', () => {
  const log = (id: number, at: number): Local<ReviewLogRecord> => ({
    id: `l${id}`, card_id: 'c', rating: 3, state: 2, due: 0, stability: 1, difficulty: 5,
    elapsed_days: 1, last_elapsed_days: 1, scheduled_days: 1, reviewed_at: at, dirty: 0,
  })

  it('連續好幾個月也數得完(一批問不完會接著問下一批)', async () => {
    const today = startOfToday(NOW)
    await db.review_logs.bulkAdd(Array.from({ length: 200 }, (_, i) => log(i, NOW - i * DAY)))
    expect(await currentStreak(today)).toBe(200)
  })

  it('今天還沒複習不算斷;昨天也沒有就是 0', async () => {
    const today = startOfToday(NOW)
    await db.review_logs.bulkAdd([log(1, NOW - DAY), log(2, NOW - 2 * DAY), log(3, NOW - 4 * DAY)])
    expect(await currentStreak(today)).toBe(2)
    await db.review_logs.clear()
    await db.review_logs.add(log(4, NOW - 2 * DAY))
    expect(await currentStreak(today)).toBe(0)
  })
})

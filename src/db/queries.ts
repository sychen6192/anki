import Dexie from 'dexie'
import { db } from './db'
import { State } from '../lib/fsrs'
import { LEARN_AHEAD_MS, startOfToday, type QueueCounts } from '../lib/queue'
import {
  dayStart, lastDayStarts, lastNDays, nextDayStart, prevDayStart, streakDays, trueRetention, type Retention,
} from '../lib/stats'
import type { CardRecord, DeckRecord, NoteRecord, ReviewLogRecord } from '../../shared/types'

/**
 * 畫面用的查詢。卡片會長到上萬張,複習紀錄每天幾百筆、一直累積 —— 整張表讀出來再篩,
 * 用個一兩年首頁就要等好幾秒。所以這裡一律走索引:只數數量、或只讀真的會用到的列。
 * 算法本身(佇列的順序、額度、連續天數)還是 queue.ts 與 stats.ts 那一套,
 * test/queries.test.ts 拿隨機資料對照兩邊的結果。
 */

const BY_STATE = '[deck_id+deleted+suspended+state+due]'

/** 某副牌組裡在學的卡(沒刪、沒暫停、不是已會),某個狀態、due 在範圍內,依 due 排 */
function activeCards(deckId: string, state: State, from: number = -Infinity, to: number | typeof Dexie.maxKey = Dexie.maxKey) {
  return db.cards.where(BY_STATE).between([deckId, 0, 0, state, from], [deckId, 0, 0, state, to], true, true)
}

/** 某副牌組沒刪的卡 */
export function liveCardsOf(deckId: string) {
  return db.cards.where(BY_STATE).between([deckId, 0], [deckId, 0, Dexie.maxKey])
}

/** 某副牌組沒刪的字 */
export function liveNotesOf(deckId: string) {
  return db.notes.where('[deck_id+deleted]').equals([deckId, 0])
}

export function todayReviewLogs(now = Date.now()): Promise<ReviewLogRecord[]> {
  return db.review_logs.where('reviewed_at').aboveOrEqual(startOfToday(now)).toArray()
}

/** 這些紀錄是哪幾張卡的(已刪的卡也算:今天學過的新卡,刪掉了還是用掉一個額度) */
export async function cardsOfLogs(logs: readonly ReviewLogRecord[]): Promise<CardRecord[]> {
  const found = await db.cards.bulkGet([...new Set(logs.map((l) => l.card_id))])
  return found.filter((c) => c !== undefined)
}

export interface DeckToday {
  /** 今天還要看的,分三類(和複習畫面同一組,含幾分鐘內會回來的學習中卡片) */
  counts: QueueCounts
  /** 牌組裡幾個字 */
  words: number
  /** 下一張學習中的卡什麼時候進到「今天還要看的」;沒有就是 null */
  wakeAt: number | null
}

/** 每副牌組今天還有幾張。等於 splitCounts(todayCards(deckQueue(…))),只是用數的 */
export async function decksToday(
  decks: readonly Pick<DeckRecord, 'id' | 'new_per_day'>[], now = Date.now(),
): Promise<Map<string, DeckToday>> {
  return db.transaction('r', [db.cards, db.notes, db.review_logs], async () => {
    const logs = (await todayReviewLogs(now)).filter((l) => l.state === State.New)
    const deckOf = new Map((await cardsOfLogs(logs)).map((c) => [c.id, c.deck_id]))
    const learned = new Map<string, number>()
    for (const l of logs) {
      const id = deckOf.get(l.card_id)
      if (id !== undefined) learned.set(id, (learned.get(id) ?? 0) + 1)
    }
    // 學習中的卡提前 LEARN_AHEAD_MS 就算「今天還要看的」
    const ahead = now + LEARN_AHEAD_MS
    const soon = (deckId: string, state: State) => activeCards(deckId, state, -Infinity, ahead).count()
    const later = async (deckId: string, state: State) =>
      (await db.cards.where(BY_STATE).between([deckId, 0, 0, state, ahead], [deckId, 0, 0, state, Dexie.maxKey], false, true).first())?.due
    const out = await Promise.all(decks.map(async (d): Promise<[string, DeckToday]> => {
      const [fresh, rev, l1, l2, next1, next2, words] = await Promise.all([
        activeCards(d.id, State.New).count(),
        activeCards(d.id, State.Review, -Infinity, now).count(),
        soon(d.id, State.Learning), soon(d.id, State.Relearning),
        later(d.id, State.Learning), later(d.id, State.Relearning),
        liveNotesOf(d.id).count(),
      ])
      const quota = Math.max(0, d.new_per_day - (learned.get(d.id) ?? 0))
      const next = [next1, next2].filter((t) => t !== undefined)
      return [d.id, {
        counts: { news: Math.min(quota, fresh), learn: l1 + l2, rev },
        words,
        wakeAt: next.length > 0 ? Math.min(...next) - LEARN_AHEAD_MS : null,
      }]
    }))
    return new Map(out)
  })
}

export const countOf = (c: QueueCounts): number => c.news + c.learn + c.rev

/** 今天全部還有幾張(App 圖示上的數字、每天的提醒) */
export async function dueToday(now = Date.now()): Promise<number> {
  const decks = await db.decks.filter((d) => !d.deleted).toArray()
  return [...(await decksToday(decks, now)).values()].reduce((n, d) => n + countOf(d.counts), 0)
}

/** 今天之後,第一個有東西要背的那一天(的起點);全部背完、也沒有新卡了就是 null */
export async function nextBusyDay(now = Date.now()): Promise<number | null> {
  const tomorrow = nextDayStart(startOfToday(now))
  const decks = await db.decks.filter((d) => !d.deleted).toArray()
  const firsts = await db.transaction('r', db.cards, () => Promise.all(decks.flatMap((d) => [
    // 還有沒學過的:明天的額度一到就有
    d.new_per_day > 0 ? activeCards(d.id, State.New).first().then((c) => c && tomorrow) : undefined,
    ...[State.Learning, State.Relearning, State.Review].map((s) => activeCards(d.id, s).first().then((c) => c?.due)),
  ])))
  const first = Math.min(...firsts.filter((t) => t !== undefined))
  return Number.isFinite(first) ? Math.max(tomorrow, dayStart(first)) : null
}

/**
 * 排今天的佇列需要的卡:到期的複習卡、所有學習中的卡、每副牌組最前面幾張新卡,加上今天答過的
 * (算今天學了幾張新卡、剛看過哪個字的另一面)。交給 deckQueue / buildMultiDeckQueue,
 * 結果和給整張表一樣 —— 排在後面的新卡今天本來就輪不到。
 * moreNew:除了每日上限之外再多拿幾張新卡(加碼的份、還有要跳過的壞卡)
 */
export async function queueCandidates(
  decks: readonly Pick<DeckRecord, 'id' | 'new_per_day'>[], answered: readonly CardRecord[], now: number, moreNew = 0,
): Promise<CardRecord[]> {
  const found = await db.transaction('r', db.cards, () => Promise.all(decks.flatMap((d) => [
    activeCards(d.id, State.New).limit(Math.max(0, d.new_per_day) + moreNew).toArray(),
    activeCards(d.id, State.Learning).toArray(),
    activeCards(d.id, State.Relearning).toArray(),
    activeCards(d.id, State.Review, -Infinity, now).toArray(),
  ])))
  const byId = new Map<string, CardRecord>(answered.map((c) => [c.id, c]))
  for (const list of found) for (const c of list) byId.set(c.id, c)
  return [...byId.values()]
}

/** 還沒學過的新卡有幾張(不管每日上限) */
export async function countNewCards(deckIds: readonly string[]): Promise<number> {
  const counts = await db.transaction('r', db.cards, () =>
    Promise.all(deckIds.map((id) => activeCards(id, State.New).count())))
  return counts.reduce((a, b) => a + b, 0)
}

/** 這幾副現在一天會出幾張新卡:照各自的上限,快學完的只算剩下的 */
export async function newPerDay(decks: readonly Pick<DeckRecord, 'id' | 'new_per_day'>[]): Promise<number> {
  const counts = await db.transaction('r', db.cards, () => Promise.all(decks.map((d) =>
    activeCards(d.id, State.New).limit(Math.max(0, d.new_per_day)).count())))
  return counts.reduce((a, b) => a + b, 0)
}

/** 連續複習幾天(規則見 stats.ts 的 streakDays):從今天往回一天一天問索引「那天有沒有」,斷了就停 */
export async function currentStreak(today: number): Promise<number> {
  return db.transaction('r', db.review_logs, async () => {
    const reviewed = async (start: number, end: number) =>
      (await db.review_logs.where('reviewed_at').between(start, end, true, false).limit(1).primaryKeys()).length > 0
    let streak = await reviewed(today, nextDayStart(today)) ? 1 : 0
    let end = today
    // 一批一起問,不必一天等一次;一批問完還沒斷就再往回
    for (;;) {
      const days: { start: number; end: number }[] = []
      while (days.length < 60) {
        const start = prevDayStart(end)
        days.push({ start, end })
        end = start
      }
      const hits = await Promise.all(days.map((d) => reviewed(d.start, d.end)))
      const gap = hits.indexOf(false)
      if (gap >= 0) return streak + gap
      streak += days.length
    }
  })
}

/** 複習紀錄的統計:全部牌組用索引數(reviewStats),篩某副牌組時拿那副的紀錄算(reviewStatsOf) */
export interface ReviewStats {
  total: number
  today: number
  streak: number
  /** 最近幾天每天的次數,由舊到新 */
  days: { start: number; count: number }[]
  retention: { week: Retention; month: Retention; all: Retention }
}

/** 真實保持率(規則見 stats.ts 的 trueRetention) */
async function retentionSince(since: number): Promise<Retention> {
  const [again, hard, good, easy] = await Promise.all([1, 2, 3, 4].map((rating) =>
    db.review_logs.where('[state+rating+reviewed_at]')
      .between([State.Review, rating, since], [State.Review, rating, Dexie.maxKey], true, true).count()))
  return { passed: hard + good + easy, total: again + hard + good + easy }
}

export async function reviewStats(today: number, days: number): Promise<ReviewStats> {
  const starts = lastDayStarts(today, days)
  return db.transaction('r', db.review_logs, async () => {
    const [total, todayCount, streak, perDay, week, month, all] = await Promise.all([
      db.review_logs.count(),
      db.review_logs.where('reviewed_at').aboveOrEqual(today).count(),
      currentStreak(today),
      Promise.all(starts.map((start, i) => db.review_logs.where('reviewed_at')
        .between(start, starts[i + 1] ?? nextDayStart(today), true, false).count())),
      retentionSince(starts[days - 7]), retentionSince(starts[days - 30]), retentionSince(-Infinity),
    ])
    return {
      total, today: todayCount, streak,
      days: starts.map((start, i) => ({ start, count: perDay[i] })),
      retention: { week, month, all },
    }
  })
}

/** 同 reviewStats,從一批紀錄算(篩某副牌組時) */
export function reviewStatsOf(logs: ReviewLogRecord[], today: number, days: number): ReviewStats {
  const stamps = logs.map((l) => l.reviewed_at)
  const perDay = lastNDays(stamps, today, days)
  return {
    total: logs.length,
    today: stamps.filter((ts) => ts >= today).length,
    streak: streakDays(stamps, today),
    days: perDay,
    retention: {
      week: trueRetention(logs, perDay[days - 7].start),
      month: trueRetention(logs, perDay[days - 30].start),
      all: trueRetention(logs),
    },
  }
}

/**
 * 某副牌組的複習紀錄。紀錄上沒有牌組,要經過卡片查:一張卡一次查詢、同時送出去
 * (含已刪的卡,舊紀錄才不會因為卡片刪了就歸不了戶)。牌組佔了大半的卡時,整張表讀出來再篩比較快。
 */
export async function reviewLogsOf(deckId: string): Promise<ReviewLogRecord[]> {
  return db.transaction('r', [db.cards, db.review_logs], async () => {
    const [ids, total] = await Promise.all([db.cards.where('deck_id').equals(deckId).primaryKeys(), db.cards.count()])
    if (ids.length * 4 > total) {
      const mine = new Set(ids)
      return (await db.review_logs.toArray()).filter((l) => mine.has(l.card_id))
    }
    return (await Promise.all(ids.map((id) => db.review_logs.where('card_id').equals(id).toArray()))).flat()
  })
}

export interface CardOverview {
  news: number
  learning: number
  review: number
  /** 已經會了 / 先不學:不在排程裡,另外報數量 */
  known: number
  paused: number
  /** 之前到期、還沒複習的 */
  overdue: number
  /** 今天起每天到期幾張;逾期的都算在今天 */
  forecast: number[]
}

/** 這些牌組的卡片狀態與接下來 days 天的到期量 */
export async function cardOverview(deckIds: readonly string[], today: number, days: number): Promise<CardOverview> {
  // 每天的終點:到期時間落在哪兩個終點之間就算哪一天
  const ends: number[] = []
  for (let end = nextDayStart(today); ends.length < days; end = nextDayStart(end)) ends.push(end)
  const out: CardOverview = {
    news: 0, learning: 0, review: 0, known: 0, paused: 0, overdue: 0, forecast: new Array<number>(days).fill(0),
  }
  await db.transaction('r', db.cards, () => Promise.all(deckIds.map(async (id) => {
    const before = (state: State, end: number) => db.cards.where(BY_STATE)
      .between([id, 0, 0, state, -Infinity], [id, 0, 0, state, end], true, false).count()
    const parked = (value: 1 | 2) => db.cards.where(BY_STATE).between([id, 0, value], [id, 0, value, Dexie.maxKey]).count()
    const scheduled = [State.Learning, State.Relearning, State.Review] as const
    const [news, known, paused, totals, overdue, upTo] = await Promise.all([
      activeCards(id, State.New).count(), parked(2), parked(1),
      Promise.all(scheduled.map((s) => activeCards(id, s).count())),
      Promise.all(scheduled.map((s) => before(s, today))),
      Promise.all(ends.map(async (end) => (await Promise.all(scheduled.map((s) => before(s, end)))).reduce((a, b) => a + b, 0))),
    ])
    out.news += news
    out.known += known
    out.paused += paused
    out.learning += totals[0] + totals[1]
    out.review += totals[2]
    out.overdue += overdue[0] + overdue[1] + overdue[2]
    upTo.forEach((n, i) => { out.forecast[i] += n - (i === 0 ? 0 : upTo[i - 1]) })
  })))
  return out
}

/** 忘記過幾次以上算「常忘的字」 */
export const LEECH_LAPSES = 4

export interface Leech { note: NoteRecord; lapses: number }

/**
 * 常忘的字:學過之後又忘記很多次的,忘最多次的在前。正反兩張卡看忘比較多次的那張;
 * 已經標成會了、先不學的不算。
 */
export async function leeches(deckIds: readonly string[], limit: number): Promise<Leech[]> {
  const decks = new Set(deckIds)
  return db.transaction('r', [db.cards, db.notes], async () => {
    const cards = (await db.cards.where('lapses').aboveOrEqual(LEECH_LAPSES).toArray())
      .filter((c) => !c.deleted && !c.suspended && decks.has(c.deck_id))
    const worst = new Map<string, number>()
    for (const c of cards) worst.set(c.note_id, Math.max(worst.get(c.note_id) ?? 0, c.lapses))
    const top = [...worst].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit)
    const notes = await db.notes.bulkGet(top.map(([id]) => id))
    return top.flatMap(([, lapses], i) => {
      const note = notes[i]
      return note !== undefined && !note.deleted ? [{ note, lapses }] : []
    })
  })
}

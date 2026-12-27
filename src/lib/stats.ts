import { State } from './fsrs'
import type { ReviewLogRecord } from '../../shared/types'

/** 統計用的日期分桶:一律以凌晨 4 點換日(與排程的 startOfToday 同一套規則)。 */

export const DAY = 86400_000

/**
 * 這個時間點屬於哪一天:回傳該天的起點(當地時間凌晨 4 點)。和 queue.ts 的 startOfToday 同一種算法
 * —— 以前是「午夜 + 固定 4 小時」,日光節約那天會變成 5 點,和 startOfToday 對不上,連續天數少一天。
 */
export function dayStart(ts: number): number {
  const d = new Date(ts)
  if (d.getHours() < 4) d.setDate(d.getDate() - 1)
  d.setHours(4, 0, 0, 0)
  return d.getTime()
}

/** 前一天的起點 */
export const prevDayStart = (start: number): number => dayStart(start - 1)

/** 後一天的起點;用日期加一天而不是加 24 小時,遇到日光節約也對 */
export function nextDayStart(start: number): number {
  const d = new Date(start)
  d.setDate(d.getDate() + 1)
  return d.getTime()
}

/** 最近 days 天(含今天)每天的起點,由舊到新 */
export function lastDayStarts(today: number, days: number): number[] {
  const out = [today]
  while (out.length < days) out.push(prevDayStart(out[out.length - 1]))
  return out.reverse()
}

/** 連續複習天數。今天複習過就從今天起算;還沒的話從昨天往回數(今天不算斷)。 */
export function streakDays(timestamps: number[], todayStart: number): number {
  const days = new Set(timestamps.map(dayStart))
  let cursor = days.has(todayStart) ? todayStart : prevDayStart(todayStart)
  let n = 0
  while (days.has(cursor)) {
    n += 1
    cursor = prevDayStart(cursor)
  }
  return n
}

/** 最近 days 天(含今天)每天的筆數,由舊到新,附每天的起點時間戳。 */
export function lastNDays(
  timestamps: number[], todayStart: number, days: number,
): { start: number; count: number }[] {
  const counts = new Map<number, number>()
  for (const ts of timestamps) {
    const k = dayStart(ts)
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const out: { start: number; count: number }[] = []
  let cursor = todayStart
  for (let i = 0; i < days; i += 1) {
    out.unshift({ start: cursor, count: counts.get(cursor) ?? 0 })
    cursor = prevDayStart(cursor)
  }
  return out
}

/**
 * 最近 span 天平均一天幾次。counts 是每天的次數(由舊到新,比 span 長),total 是從以前到現在的總次數。
 * 剛開始用的人從第一次複習那天算起:第一天背了 7 次就是 7 次,不攤給之前還沒用過的 29 天變成「平均每天 0 次」。
 */
export function dailyAverage(counts: readonly number[], span: number, total: number): number {
  const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0)
  const first = total > sum(counts) ? 0 : counts.findIndex((n) => n > 0)
  return sum(counts.slice(-span)) / Math.min(span, counts.length - Math.max(first, 0))
}

export interface Retention { passed: number; total: number }

/**
 * 真實保持率(Anki 的 true retention):只算「複習中」狀態卡片的複習,
 * 答對(困難/普通/簡單)÷ 全部。新卡與學習中/重學中的步驟不算 —— 那是同一天內的
 * 短期記憶,不是排程在考的東西。拿來對照目標保持率,才知道參數該不該調。
 */
export function trueRetention(logs: ReviewLogRecord[], since = -Infinity): Retention {
  let passed = 0
  let total = 0
  for (const l of logs) {
    if (l.state !== State.Review || l.reviewed_at < since) continue
    total += 1
    if (l.rating > 1) passed += 1
  }
  return { passed, total }
}

/**
 * 長條圖的縱軸刻度:從 0 開始、間距是 1、2、5 乘上 10 的次方,大約分 target 格,
 * 最上面一格剛好蓋過最大值。次數都是整數,間距至少 1。
 */
export function niceTicks(max: number, target = 4): number[] {
  if (!(max > 0)) return [0, 1]
  const raw = max / target
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag)
  const top = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let v = 0; v <= top; v += step) ticks.push(v)
  return ticks
}

/**
 * 從 Anki 搬過來時接著原本的進度:把 .apkg 裡卡片的排程換成我們的欄位。
 * 兩邊都是 FSRS 的話,穩定度和難度直接拿來用;還在用舊排程(SM-2)的照 Anki 自己切換時的公式換算。
 */
import { fromSm2, State, type FsrsFields } from './fsrs'
import { DAY, dayStart } from './stats'
import type { CardSuspended } from '../../shared/types'

/** .apkg 裡的一張卡(Anki 的 cards 表),照檔案裡寫的 */
export interface AnkiCard {
  /** 第幾個樣板,0 起算 */
  ord: number
  /** 0 新卡、1 學習中、2 複習、3 重學(背過、忘了、還沒背回來) */
  type: number
  /** -1 = 暫停 */
  queue: number
  /** 複習卡哪一天到期:從牌組建立那天數起的第幾天 */
  day: number
  /** 間隔幾天 */
  interval: number
  /** 舊排程的倍率:2.5 倍寫成 2500 */
  factor: number
  reps: number; lapses: number
  /** JSON。開了 FSRS 才有穩定度 s、難度 d;新版 Anki 還有上次複習的時間 lrt(秒) */
  data: string
}

/** 一個字接過來的進度:兩張卡的排程(null = 還沒背過)、是不是暫停 */
export interface NoteProgress { forward: FsrsFields | null; reverse: FsrsFields | null; suspended: CardSuspended }

/** Anki 的間隔最長 100 年 */
const MAX_DAYS = 36500

/** 別人給的檔案數字可能亂寫:夾在合理的範圍裡,不是數字的當作最小的。伺服器只收正常的數字,一張不對就一直傳不上去 */
const within = (n: unknown, min: number, max: number) => (typeof n === 'number' && n > min ? Math.min(n, max) : min)

function cardData(json: string): { s?: unknown; d?: unknown; lrt?: unknown } {
  try {
    return (JSON.parse(json || '{}') as object | null) ?? {}
  } catch {
    return {}
  }
}

/** 還在最前面幾步的(1)當新卡:差一兩次而已,從頭來不吃虧 */
const learned = (c: AnkiCard | undefined): c is AnkiCard => c !== undefined && (c.type === 2 || c.type === 3)

function scheduleOf(c: AnkiCard, dayAt: (day: number) => number, now: number): FsrsFields {
  const { s, d, lrt } = cardData(c.data)
  const interval = within(c.interval, 1, MAX_DAYS)
  const stability = within(s, 0, MAX_DAYS)
  const due = c.type === 3 ? dayStart(now) : within(dayAt(c.day), 0, now + MAX_DAYS * DAY) // 重學中的今天就要再看
  // 舊版 Anki 沒記上次複習的時間:到期日就是複習那天加上間隔,往回推,算在那天中午。複習紀錄裡也有,但背了幾年的人
  // 有上百萬筆,在手機上要讀好幾秒
  const last = typeof lrt === 'number' ? lrt * 1000 : due - interval * DAY + 8 * 3600_000
  return {
    ...(stability > 0 ? { stability, difficulty: within(d, 1, 10) } : fromSm2(interval, c.factor > 0 ? c.factor / 1000 : 2.5)),
    due, state: State.Review, scheduled_days: interval, elapsed_days: 0, learning_steps: 0,
    reps: within(c.reps, 1, 1e6), lapses: within(c.lapses, 0, 1e6), last_review: within(last, 0, now),
  }
}

/**
 * 一個字在 Anki 可能有好幾張卡(看日文、看中文、聽…)。看日文那張接第一個背過的樣板,反向卡接第二個樣板;
 * 每一張都暫停了才算暫停。沒有東西要帶(全是新卡)回 null。
 * dayAt:Anki 的第幾天(見 AnkiCard.day)從什麼時候開始
 */
export function noteProgress(cards: readonly AnkiCard[], dayAt: (day: number) => number, now: number): NoteProgress | null {
  const sorted = [...cards].sort((a, b) => a.ord - b.ord)
  const active = sorted.filter((c) => c.queue !== -1)
  const forward = active.find(learned) ?? sorted.find(learned)
  const reverse = sorted.find((c) => c.ord === 1)
  const suspended = sorted.length > 0 && active.length === 0 ? 1 : 0
  if (forward === undefined && suspended === 0) return null
  return {
    forward: forward === undefined ? null : scheduleOf(forward, dayAt, now),
    reverse: learned(reverse) ? scheduleOf(reverse, dayAt, now) : null,
    suspended,
  }
}

/**
 * 同一個字在 Anki 有兩份(兩副牌組都有它),合成一份:哪一份背過就接哪一份,兩份都背過接沒暫停的(都一樣就接前面那份);
 * 兩份都暫停了才算暫停。undefined = 還沒背過、也沒暫停
 */
export function mergeProgress(a: NoteProgress | undefined, b: NoteProgress | undefined): NoteProgress | undefined {
  const suspended = a?.suspended && b?.suspended ? a.suspended : 0
  const [best, other] = b?.forward && (!a?.forward || (a.suspended && !b.suspended)) ? [b, a] : [a, b]
  if (!best?.forward) return suspended ? best : undefined
  return { ...best, reverse: best.reverse ?? other?.reverse ?? null, suspended }
}

import {
  createEmptyCard, default_request_retention, fsrs, generatorParameters, GenSeedStrategyWithCardId,
  Rating, State, StrategyMode,
  type Card as FsrsCard, type Grade,
} from 'ts-fsrs'
import type { CardRecord, ReviewLogRecord } from '../../shared/types'

export { Rating, State }
export type RatingValue = 1 | 2 | 3 | 4

// fuzz 的亂數種子預設含「評分當下的毫秒時間」。按鈕上的間隔在 render 時算、評分在點擊時
// 再算一次,兩個時間點不同,超過 2.5 天的間隔就會被 fuzz 抖成不同的值 —— 按鈕寫 4 天,
// 實際排 3 天或 5 天,連重新 render 都會讓按鈕上的數字跳動。改用「卡片 id + 第幾次複習」
// 當種子:同一張卡同一天怎麼算都一樣;不同卡片、下一次複習仍各自錯開(fuzz 的本意是分散到期日)。
export interface SchedulerSettings {
  /** null = ts-fsrs 預設參數;17/19/21 個都吃,ts-fsrs 會自己升到 FSRS-6 */
  w: readonly number[] | null
  desired_retention: number
}

function buildScheduler(s: SchedulerSettings) {
  return fsrs(generatorParameters({
    ...(s.w !== null ? { w: s.w } : {}),
    request_retention: s.desired_retention,
    enable_fuzz: true,
  })).useStrategy(StrategyMode.SEED, GenSeedStrategyWithCardId('id'))
}

let f = buildScheduler({ w: null, desired_retention: default_request_retention })

/**
 * 換上使用者的參數與目標保持率:設定頁存檔後、複習頁載入時呼叫,
 * 之後的 rate / previewIntervals 都用新的排程器。參數存在會同步的 settings 表,
 * 所以每台裝置算出來的間隔一致。
 */
export function applyFsrsSettings(s: SchedulerSettings): void {
  f = buildScheduler(s)
}

export type FsrsFields = Pick<CardRecord,
  'due' | 'stability' | 'difficulty' | 'elapsed_days' | 'scheduled_days' |
  'learning_steps' | 'reps' | 'lapses' | 'state' | 'last_review'>

export function newCardFields(now = Date.now()): FsrsFields {
  return fromFsrs(createEmptyCard(new Date(now)))
}

function toFsrs(c: CardRecord): FsrsCard {
  return {
    id: c.id, // ts-fsrs 的 Card 沒這欄;只給上面的 seed 策略讀
    due: new Date(c.due), stability: c.stability, difficulty: c.difficulty,
    elapsed_days: c.elapsed_days, scheduled_days: c.scheduled_days,
    learning_steps: c.learning_steps, reps: c.reps, lapses: c.lapses,
    state: c.state as State,
    last_review: c.last_review == null ? undefined : new Date(c.last_review),
  } as FsrsCard
}

function fromFsrs(c: FsrsCard): FsrsFields {
  return {
    due: c.due.getTime(), stability: c.stability, difficulty: c.difficulty,
    elapsed_days: c.elapsed_days, scheduled_days: c.scheduled_days,
    learning_steps: (c as { learning_steps?: number }).learning_steps ?? 0,
    reps: c.reps, lapses: c.lapses, state: c.state,
    last_review: c.last_review ? new Date(c.last_review).getTime() : null,
  }
}

export function rate(card: CardRecord, rating: RatingValue, now = Date.now()):
  { fields: FsrsFields; log: Omit<ReviewLogRecord, 'id' | 'card_id'> } {
  const item = f.repeat(toFsrs(card), new Date(now))[rating as Grade]
  return {
    fields: fromFsrs(item.card),
    log: {
      rating, state: item.log.state, due: item.log.due.getTime(),
      stability: item.log.stability, difficulty: item.log.difficulty,
      elapsed_days: item.log.elapsed_days, last_elapsed_days: item.log.last_elapsed_days,
      scheduled_days: item.log.scheduled_days, reviewed_at: item.log.review.getTime(),
    },
  }
}

/**
 * Anki 的舊排程(SM-2)只有間隔和倍率,換成 FSRS 的記憶狀態。和 Anki 自己切換到 FSRS 時同一個公式
 * (fsrs-rs 的 memory_state_from_sm2):穩定度就是現在的間隔,難度取「準時複習、答普通,間隔剛好乘上原本的倍率」的那個值
 */
export function fromSm2(interval: number, ease: number): Pick<FsrsFields, 'stability' | 'difficulty'> {
  const { w } = f.parameters
  const growth = Math.exp(w[8]) * interval ** -w[9] * Math.expm1(0.1 * w[10])
  return { stability: interval, difficulty: Math.min(10, Math.max(1, 11 - (ease - 1) / growth)) }
}

/**
 * 一直維持每天幾個新字的話,一個月後每天大約要背幾張(新字加複習),取到十位。
 * 拿這裡的排程、預設參數模擬出來的(見 test/fsrs.test.ts):每天 5 個 → 21 張,10 個 → 46 張,20 個 → 91 張,30 個 → 138 張。
 * 沒背過的人想不到會有這麼多,選每天幾個時要告訴他
 */
export const cardsPerDayInAMonth = (newPerDay: number): number => Math.round((newPerDay * 4.5) / 10) * 10

/**
 * 這張卡照「普通」一路答下去,今天還要答幾次:到期的複習卡 1 次;新卡與學習中的卡是學習步驟還剩幾步
 * (預設 1 分、10 分:新卡 2 次),重學是重學步驟還剩幾步。複習畫面的進度條用它估「還剩多少」——
 * 只數張數的話,學習中的卡答完一步還會回來,進度看起來就停住了。
 */
export function answersLeft(card: Pick<CardRecord, 'state' | 'learning_steps'>): number {
  const { learning_steps, relearning_steps } = f.parameters
  if (card.state === State.New) return Math.max(1, learning_steps.length)
  if (card.state === State.Learning) return Math.max(1, learning_steps.length - card.learning_steps)
  if (card.state === State.Relearning) return Math.max(1, relearning_steps.length - card.learning_steps)
  return 1
}

export function previewIntervals(card: CardRecord, now = Date.now()): Record<RatingValue, string> {
  const rec = f.repeat(toFsrs(card), new Date(now))
  const out = {} as Record<RatingValue, string>
  for (const r of [1, 2, 3, 4] as const) out[r] = formatInterval(rec[r as Grade].card.due.getTime() - now)
  return out
}

/** 間隔轉成中文:「10 分鐘」「3 小時」「19 天」「1.4 個月」「1.1 年」(「1.4月」讀起來像日期) */
export function formatInterval(ms: number): string {
  const min = ms / 60000
  if (min < 60) return `${Math.max(1, Math.round(min))} 分鐘`
  const hr = min / 60
  if (hr < 24) return `${Math.round(hr)} 小時`
  const day = hr / 24
  if (day < 31) return `${Math.round(day)} 天`
  const mon = day / 30.44
  if (mon < 12) return `${mon.toFixed(1)} 個月`
  return `${(day / 365.25).toFixed(1)} 年`
}

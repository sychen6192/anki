import { afterEach, describe, it, expect } from 'vitest'
import { default_w, forgetting_curve } from 'ts-fsrs'
import {
  answersLeft, applyFsrsSettings, cardsPerDayInAMonth, fromSm2, formatInterval, newCardFields, previewIntervals, rate, State, type RatingValue,
} from '../src/lib/fsrs'
import type { CardRecord } from '../shared/types'

const NOW = new Date('2026-07-13T12:00:00Z').getTime()

function makeCard(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    id: 'c1', note_id: 'n1', deck_id: 'd1', direction: 'forward',
    ...newCardFields(NOW), suspended: 0, updated_at: NOW, deleted: 0, ...overrides,
  }
}

describe('newCardFields', () => {
  it('產生 New 狀態、due=now 的初始欄位', () => {
    const f = newCardFields(NOW)
    expect(f.state).toBe(State.New)
    expect(f.reps).toBe(0)
    expect(f.due).toBe(NOW)
    expect(f.last_review).toBeNull()
  })
})

describe('rate', () => {
  it('新卡評 Good:reps+1、due 推進、log 記下評分當下狀態', () => {
    const { fields, log } = rate(makeCard(), 3, NOW)
    expect(fields.reps).toBe(1)
    expect(fields.due).toBeGreaterThan(NOW)
    expect(log.rating).toBe(3)
    expect(log.state).toBe(State.New) // log.state = 評分前的狀態
    expect(log.reviewed_at).toBe(NOW)
  })

  it('新卡評 Easy:直接進 Review、間隔至少 1 天', () => {
    const { fields } = rate(makeCard(), 4, NOW)
    expect(fields.state).toBe(State.Review)
    expect(fields.due - NOW).toBeGreaterThanOrEqual(24 * 3600 * 1000)
  })

  it('Again 的間隔 ≤ Easy 的間隔', () => {
    const again = rate(makeCard(), 1, NOW).fields.due
    const easy = rate(makeCard(), 4, NOW).fields.due
    expect(again).toBeLessThanOrEqual(easy)
  })
})

describe('previewIntervals', () => {
  it('回傳 1~4 各一個非空字串', () => {
    const p = previewIntervals(makeCard(), NOW)
    for (const r of [1, 2, 3, 4] as const) {
      expect(p[r]).toBeTruthy()
      expect(typeof p[r]).toBe('string')
    }
  })
})

describe('formatInterval', () => {
  it.each([
    [30 * 1000, '1 分鐘'],          // 不足 1 分鐘進位為 1 分鐘
    [5 * 60 * 1000, '5 分鐘'],
    [3 * 3600 * 1000, '3 小時'],
    [3 * 24 * 3600 * 1000, '3 天'],
    [45 * 24 * 3600 * 1000, '1.5 個月'],
    [400 * 24 * 3600 * 1000, '1.1 年'],
  ])('%i ms → %s', (ms, expected) => {
    expect(formatInterval(ms)).toBe(expected)
  })
})

describe('fuzz 種子:按鈕上的預覽 = 實際套用的間隔', () => {
  // 複習中的卡,下次間隔遠超過 2.5 天,fuzz 才會介入
  const reviewCard = (id = 'c1') => makeCard({
    id, state: State.Review, reps: 3, stability: 30, difficulty: 5,
    elapsed_days: 10, scheduled_days: 30,
    last_review: NOW - 10 * 86400_000, due: NOW - 86400_000,
  })

  it('render 與點擊隔了一段時間,四個按鈕顯示的間隔仍等於評分後排進去的間隔', () => {
    const card = reviewCard()
    const preview = previewIntervals(card, NOW)
    for (const r of [1, 2, 3, 4] as const) {
      const { fields, log } = rate(card, r, NOW + 90_000)
      expect(formatInterval(fields.due - log.reviewed_at)).toBe(preview[r])
    }
  })

  it('同一張卡同一天算幾次,間隔都一樣(以前每毫秒都可能不同)', () => {
    const card = reviewCard()
    const a = rate(card, 3, NOW).fields.due - NOW
    const b = rate(card, 3, NOW + 5 * 60_000).fields.due - (NOW + 5 * 60_000)
    expect(a).toBe(b)
  })

  it('fuzz 仍在:欄位相同但 id 不同的卡片,到期日會錯開', () => {
    const dues = new Set(Array.from({ length: 30 }, (_, i) => rate(reviewCard(`c${i}`), 3, NOW).fields.due))
    expect(dues.size).toBeGreaterThan(1)
  })
})

describe('applyFsrsSettings', () => {
  const reviewCard = () => makeCard({
    state: State.Review, reps: 3, stability: 30, difficulty: 5, elapsed_days: 10, scheduled_days: 30,
    last_review: NOW - 10 * 86400_000, due: NOW - 86400_000,
  })
  afterEach(() => applyFsrsSettings({ w: null, desired_retention: 0.9 }))

  it('目標保持率越低,同一張卡評 Good 的間隔越長', () => {
    applyFsrsSettings({ w: null, desired_retention: 0.8 })
    const relaxed = rate(reviewCard(), 3, NOW).fields.due
    applyFsrsSettings({ w: null, desired_retention: 0.95 })
    const strict = rate(reviewCard(), 3, NOW).fields.due
    expect(relaxed).toBeGreaterThan(strict)
  })

  it('自訂參數會被用上:把 Easy 的初始穩定度(w3)調成三倍,新卡評 Easy 的間隔變長', () => {
    const base = rate(makeCard(), 4, NOW).fields.due
    const w = [...default_w]
    w[3] *= 3
    applyFsrsSettings({ w, desired_retention: 0.9 })
    expect(rate(makeCard(), 4, NOW).fields.due).toBeGreaterThan(base)
  })
})

describe('answersLeft:照「普通」答完今天還要答幾次(複習畫面的進度條)', () => {
  const step = (c: CardRecord, rating: 1 | 2 | 3 | 4, at: number): CardRecord => ({ ...c, ...rate(c, rating, at).fields })

  it('新卡 2 次(1 分、10 分兩步);每按一次「普通」少一次,畢業後是到期的複習卡的 1 次', () => {
    let c = makeCard()
    expect(answersLeft(c)).toBe(2)
    c = step(c, 3, NOW)
    expect(c.state).toBe(State.Learning)
    expect(answersLeft(c)).toBe(1)
    c = step(c, 3, c.due)
    expect(c.state).toBe(State.Review)
    expect(answersLeft(c)).toBe(1)
  })

  it('「困難」停在同一步、「重來」回到第一步:剩下的次數不會變少', () => {
    const fresh = makeCard()
    const hard = step(fresh, 2, NOW)
    expect(hard.state).toBe(State.Learning)
    expect(answersLeft(hard)).toBe(2)
    const second = step(fresh, 3, NOW)
    expect(answersLeft(step(second, 1, second.due))).toBe(2)
  })

  it('到期的複習卡答錯進重學:還要再答 1 次(重學一步 10 分)', () => {
    const graduated = step(step(makeCard(), 3, NOW), 3, NOW + 10 * 60_000)
    const lapsed = step(graduated, 1, graduated.due)
    expect(lapsed.state).toBe(State.Relearning)
    expect(answersLeft(lapsed)).toBe(1)
    expect(step(lapsed, 3, lapsed.due).state).toBe(State.Review)
  })
})

describe('cardsPerDayInAMonth', () => {
  it('跟照預設參數的遺忘曲線模擬一個月的結果差不多', () => {
    const DAY = 86400_000
    let seed = 7
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const pick = (chances: number[]) => {
      let r = random()
      const i = chances.findIndex((c) => (r -= c) < 0)
      return i < 0 ? chances.length - 1 : i
    }
    /** FSRS 官方模擬器的預設:新字第一次怎麼評(重來…簡單)、想得起來時怎麼評(困難…簡單) */
    const FIRST = [0.24, 0.094, 0.495, 0.171], RECALLED = [0.224, 0.631, 0.145]
    const answer = (c: CardRecord, now: number): RatingValue => {
      if (c.state === State.New) return (pick(FIRST) + 1) as RatingValue
      if (c.state !== State.Review) return random() < 0.9 ? 3 : 1 // 學習步驟:幾分鐘前才看過
      return random() < forgetting_curve([...default_w], (now - c.last_review!) / DAY, c.stability) ? (pick(RECALLED) + 2) as RatingValue : 1
    }
    const N = 20
    const cards: CardRecord[] = []
    const seen: number[] = []
    for (let day = 0; day < 32; day++) {
      const start = NOW + day * DAY
      for (let i = 0; i < N; i++) cards.push(makeCard({ id: `c${cards.length}`, ...newCardFields(start) }))
      let count = 0
      for (const c of cards) {
        if (c.due > start + DAY / 2) continue
        count++
        let now = start
        do {
          Object.assign(c, rate(c, answer(c, now), now).fields)
          now = Math.max(now + 1000, c.due)
        } while (c.due < start + DAY / 2)
      }
      seen.push(count)
    }
    expect(seen[0]).toBe(N)
    const month = seen.slice(-5).reduce((a, b) => a + b, 0) / 5
    expect(cardsPerDayInAMonth(N)).toBe(90)
    expect(Math.abs(month - 90)).toBeLessThan(10)
  })
})

describe('fromSm2:Anki 舊排程(間隔、倍率)換成記憶狀態', () => {
  it('和 Anki 切換到 FSRS 時算的一樣', () => {
    // 期望值是 fsrs-browser(Anki 用的 fsrs-rs)的 memoryStateFromSm2(倍率, 間隔, 0.9) 算出來的
    for (const [ease, interval, difficulty] of [
      [2.5, 1, 8.2159], [2.5, 10, 6.9141], [2.5, 45, 5.7505], [2.5, 1500, 1.5848],
      [1.8, 200, 7.4104], [3.1, 45, 3.6507], [3.1, 1500, 1], [1.3, 45, 9.9501], [1.3, 10, 10],
    ]) {
      const m = fromSm2(interval, ease)
      expect(m.stability).toBe(interval)
      expect(m.difficulty, `${ease} 倍、${interval} 天`).toBeCloseTo(difficulty, 3)
    }
  })

  it('準時複習、答「普通」:間隔差不多就是乘上原本的倍率', () => {
    const last = NOW - 45 * 86_400_000
    const card = makeCard({ ...fromSm2(45, 2.5), state: State.Review, reps: 5, last_review: last, due: NOW, scheduled_days: 45 })
    expect(rate(card, 3, NOW).fields.stability / 45).toBeCloseTo(2.5, 1)
  })
})

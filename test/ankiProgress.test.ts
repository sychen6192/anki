import { describe, expect, it } from 'vitest'
import { mergeProgress, noteProgress, type AnkiCard, type NoteProgress } from '../src/lib/ankiProgress'
import { State } from '../src/lib/fsrs'
import { DAY, dayStart } from '../src/lib/stats'

const HOUR = 3600_000
const NOW = new Date(2026, 11, 27, 10).getTime()
/** 測試裡的第 0 天是今天 */
const dayAt = (day: number) => dayStart(NOW) + day * DAY
/** 舊排程(SM-2)的複習卡:間隔 10 天,3 天後到期 */
const card = (over: Partial<AnkiCard> = {}): AnkiCard =>
  ({ ord: 0, type: 2, queue: 2, day: 3, interval: 10, factor: 2500, reps: 5, lapses: 1, data: '', ...over })
const progress = (...cards: AnkiCard[]) => noteProgress(cards, dayAt, NOW)

describe('noteProgress', () => {
  it('複習卡:到期日、間隔、次數照搬,穩定度就是間隔;沒記上次複習的時間就從到期日往回推', () => {
    expect(progress(card())).toEqual({
      forward: {
        stability: 10, difficulty: expect.closeTo(6.914, 2), due: dayAt(3), state: State.Review,
        scheduled_days: 10, elapsed_days: 0, learning_steps: 0, reps: 5, lapses: 1, last_review: dayAt(-7) + 8 * HOUR,
      },
      reverse: null, suspended: 0,
    })
  })

  it('Anki 開了 FSRS:穩定度、難度、上次複習的時間用它記的', () => {
    const last = NOW - 6 * DAY
    expect(progress(card({ data: `{"pos":1,"s":14.5,"d":3.25,"dr":0.9,"lrt":${last / 1000}}` }))!.forward)
      .toMatchObject({ stability: 14.5, difficulty: 3.25, last_review: last, scheduled_days: 10, due: dayAt(3) })
  })

  it('重學中的(背過、忘了)今天就要再看;新的、還在最前面幾步的當新卡', () => {
    // 重學中的 due 是幾點幾分,不是第幾天
    expect(progress(card({ type: 3, queue: 1, day: NOW / 1000 + 600, interval: 1 }))!.forward)
      .toMatchObject({ due: dayStart(NOW), state: State.Review, scheduled_days: 1 })
    expect(progress(card({ type: 0, queue: 0 }))).toBeNull()
    expect(progress(card({ type: 1, queue: 1 }), card({ ord: 1, type: 0, queue: 0 }))).toBeNull()
    expect(progress()).toBeNull()
  })

  it('好幾種卡:看日文那張接第一個背過的,反向卡只接第二個樣板的', () => {
    const p = progress(card({ ord: 2, interval: 30 }), card({ ord: 0, type: 0, queue: 0 }), card({ ord: 1, interval: 20 }))!
    expect([p.forward!.scheduled_days, p.reverse!.scheduled_days]).toEqual([20, 20])
    expect(progress(card(), card({ ord: 1, type: 0, queue: 0 }))!.reverse).toBeNull()
    expect(progress(card({ ord: 0, type: 0, queue: 0 }), card({ ord: 2 }))!.reverse).toBeNull()
  })

  it('每一張都暫停才算暫停;還有一張在背的就接那張', () => {
    const off = { queue: -1 }
    expect(progress(card({ ...off, interval: 40 }), card({ ord: 1, interval: 7 }))).toMatchObject({ suspended: 0, forward: { scheduled_days: 7 } })
    expect(progress(card(off), card({ ord: 1, type: 0, ...off }))).toMatchObject({ suspended: 1, forward: { scheduled_days: 10 }, reverse: null })
    // 還沒背就暫停的:只帶暫停
    expect(progress(card({ type: 0, ...off }))).toEqual({ forward: null, reverse: null, suspended: 1 })
    // 今天先埋起來的(-2、-3)明天就會回來,不算暫停
    expect(progress(card({ queue: -3 }))!.suspended).toBe(0)
  })

  it('數字亂寫的檔案:存進去的一定是合理的數字(不然那張卡永遠傳不上伺服器)', () => {
    const wild = [NaN, Infinity, -Infinity, -5, 0, 1e300, null, 'abc', undefined] as number[]
    for (const v of wild) {
      for (const field of ['day', 'interval', 'factor', 'reps', 'lapses'] as const) {
        for (const data of ['', 'null', '[1', '{"s":-1,"d":99,"lrt":-1}', '{"s":1e300,"d":0,"lrt":1e300}', '{"s":"x","d":"y","lrt":"z"}']) {
          const f = progress(card({ [field]: v, data }))!.forward!
          const label = `${field}=${v} data=${data}`
          for (const n of Object.values(f)) expect(Number.isFinite(n), label).toBe(true)
          expect(f.stability, label).toBeGreaterThan(0)
          expect(f.stability, label).toBeLessThanOrEqual(36500)
          expect(f.difficulty >= 1 && f.difficulty <= 10, label).toBe(true)
          expect(f.scheduled_days >= 1 && f.scheduled_days <= 36500, label).toBe(true)
          expect(f.last_review! >= 0 && f.last_review! <= NOW, label).toBe(true)
          expect(f.due >= 0 && f.due <= NOW + 36500 * DAY, label).toBe(true)
        }
      }
    }
  })
})

describe('mergeProgress:同一個字在 Anki 有兩份', () => {
  const at = (day: number) => progress(card({ day }))!.forward!
  const of = (forward: NoteProgress['forward'], suspended: 0 | 1 = 0, reverse: NoteProgress['reverse'] = null): NoteProgress => ({ forward, reverse, suspended })

  it('哪一份背過就接哪一份,不管先後', () => {
    expect(mergeProgress(undefined, of(at(3)))).toEqual(of(at(3)))
    expect(mergeProgress(of(at(3)), undefined)).toEqual(of(at(3)))
    expect(mergeProgress(of(null, 1), of(at(3)))).toEqual(of(at(3)))
    expect(mergeProgress(undefined, undefined)).toBeUndefined()
  })

  it('兩份都背過:接沒暫停的;一樣的話接前面那份,反向卡少的用另一份補', () => {
    expect(mergeProgress(of(at(3)), of(at(9)))).toEqual(of(at(3)))
    expect(mergeProgress(of(at(3), 1), of(at(9)))).toEqual(of(at(9)))
    expect(mergeProgress(of(at(3)), of(at(9), 0, at(5)))).toEqual(of(at(3), 0, at(5)))
  })

  it('兩份都暫停才算暫停', () => {
    expect(mergeProgress(of(null, 1), of(null, 1))).toEqual(of(null, 1))
    expect(mergeProgress(of(at(3), 1), of(null, 1))).toEqual(of(at(3), 1))
    // 有一份還是新卡、沒暫停:背過的那份就算暫停,也不該整個字不出現
    expect(mergeProgress(of(at(3), 1), undefined)).toEqual(of(at(3), 0))
    expect(mergeProgress(undefined, of(null, 1))).toBeUndefined()
  })
})

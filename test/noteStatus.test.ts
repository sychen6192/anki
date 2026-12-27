import { describe, expect, it } from 'vitest'
import { State } from '../src/lib/fsrs'
import { groupByNote, noteStateBadge, noteStatus, type CardLite } from '../src/lib/noteStatus'

const NOW = 1_000_000
const card = (state: State, due = NOW + 1, suspended: 0 | 1 | 2 = 0): CardLite => ({ state, due, suspended })
const label = (...cards: CardLite[]) => noteStateBadge(cards, NOW)?.label ?? null

describe('列表上每個字的狀態(牌組頁、搜尋頁)', () => {
  it('新卡、排在之後的不標', () => {
    expect(label(card(State.New, 0))).toBeNull()
    expect(label(card(State.Review))).toBeNull()
    expect(label()).toBeNull()
    expect(noteStateBadge(undefined, NOW)).toBeNull()
  })

  it('到期的標「待複習」,還沒到的學習中卡片標「學習中」', () => {
    expect(label(card(State.Review, NOW))).toBe('待複習')
    expect(label(card(State.Learning, NOW - 1))).toBe('待複習')
    expect(label(card(State.Learning))).toBe('學習中')
    expect(label(card(State.Relearning))).toBe('學習中')
  })

  it('正反兩張卡合起來看:已會 > 先不學 > 待複習 > 學習中', () => {
    expect(label(card(State.New), card(State.Review, NOW))).toBe('待複習')
    expect(label(card(State.Learning), card(State.Review, NOW))).toBe('待複習')
    expect(label(card(State.Review, NOW), card(State.Review, NOW, 1))).toBe('先不學')
    expect(label(card(State.Review, NOW, 1), card(State.New, 0, 2))).toBe('已會')
    expect(noteStatus([card(State.New), card(State.New, 0, 1)])).toBe('paused')
  })

  it('舊資料沒有 suspended:當成在學', () => {
    expect(noteStatus([{ state: State.Review, due: NOW }])).toBe('active')
    expect(label({ state: State.Review, due: NOW })).toBe('待複習')
  })

  it('groupByNote:照字分組', () => {
    const cards = [{ id: 'c1', note_id: 'a' }, { id: 'c2', note_id: 'b' }, { id: 'c3', note_id: 'a' }]
    expect([...groupByNote(cards)].map(([k, v]) => [k, v.map((c) => c.id)])).toEqual([['a', ['c1', 'c3']], ['b', ['c2']]])
  })
})

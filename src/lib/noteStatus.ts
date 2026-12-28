import { State } from './fsrs'

export type NoteStatus = 'active' | 'paused' | 'known'
export type CardLite = { state: number; due: number; suspended?: number }

/** 一筆 note 的狀態(彙總它的卡片):任一張已會 → 已會;任一張先不學 → 先不學;否則學習中 */
export function noteStatus(cards: CardLite[] | undefined): NoteStatus {
  const s = Math.max(0, ...(cards ?? []).map((c) => c.suspended ?? 0))
  return s === 2 ? 'known' : s === 1 ? 'paused' : 'active'
}

/**
 * 一筆 note 的狀態小標(彙總它的正/反向卡):已會/先不學 > 待複習 > 學習中。
 * 新卡與排程中的不標 —— 範本牌組裡上千筆都是新卡,每列都掛一個「新」只是雜訊。
 */
export function noteStateBadge(cards: CardLite[] | undefined, now: number) {
  if (!cards || cards.length === 0) return null
  const status = noteStatus(cards)
  if (status === 'known') return { label: '已會', cls: 'known' }
  if (status === 'paused') return { label: '先不學', cls: 'paused' }
  if (cards.some((c) => c.state !== State.New && c.due <= now)) return { label: '待複習', cls: 'due' }
  if (cards.some((c) => c.state === State.Learning || c.state === State.Relearning)) {
    return { label: '學習中', cls: 'learn' }
  }
  return null
}

/** 每個字有哪幾張卡 */
export function groupByNote<T extends { note_id: string }>(cards: readonly T[]): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const c of cards) {
    const list = m.get(c.note_id)
    if (list) list.push(c)
    else m.set(c.note_id, [c])
  }
  return m
}

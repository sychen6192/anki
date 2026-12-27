import { exampleLines } from '../lib/example'
import { noteStateBadge, type CardLite } from '../lib/noteStatus'
import { foldText, inWord, searchEntry } from '../lib/search'
import type { NoteRecord } from '../../shared/types'

/**
 * 列表裡的一個字:單字 + 狀態,底下讀音 · 意思(牌組頁、搜尋頁共用,樣式在 deck.css)。
 * q:正在找的字(foldText 過的),空字串 = 沒有在找
 */
export function NoteLines({ note, cards, now, q }: { note: NoteRecord; cards: CardLite[] | undefined; now: number; q: string }) {
  const badge = noteStateBadge(cards, now)
  // 只有例句裡找到的:把那一句列出來,不然看不出為什麼會出現在結果裡
  const hit = q === '' || inWord(searchEntry(note), q) ? undefined
    : exampleLines(note.example).find((l) => foldText(l.text).includes(q))
  return (
    <>
      <span className="note-line1">
        <span className="note-expr" lang="ja">{note.expression}</span>
        {badge !== null && <span className={`badge ${badge.cls}`}>{badge.label}</span>}
      </span>
      <span className="row-subtitle note-line2">
        {note.reading && note.reading !== note.expression && <span className="note-reading" lang="ja">{note.reading}</span>}
        <span className="note-meaning">{note.meaning}</span>
      </span>
      {hit !== undefined && <span className="row-subtitle note-example" lang={hit.ja ? 'ja' : undefined}>{hit.text}</span>}
    </>
  )
}

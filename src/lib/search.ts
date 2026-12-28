import { stripRuby } from './ruby'
import type { NoteRecord } from '../../shared/types'

/**
 * 找字時當成一樣的寫法:平假名和片假名(打「らーめん」找得到「ラーメン」,不必先變換)、全形和半形
 * (貼來的單字表常有半形片假名、全形英文)、大小寫、兩種波浪號(Windows 和 Mac 的輸入法打出來不是同一個字)
 */
export function foldText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/〜/g, '~')
    .replace(/[\u30a1-\u30f6\u30fd\u30fe]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
}

/** 先轉成好比對的樣子的一個字:每打一個字都要整份比一次,不必每次重轉 */
export interface SearchEntry {
  note: NoteRecord
  word: string
  reading: string
  meaning: string
  example: string
}

export const searchEntry = (note: NoteRecord): SearchEntry => ({
  note,
  word: foldText(note.expression),
  reading: foldText(note.reading),
  meaning: foldText(note.meaning),
  example: foldText(stripRuby(note.example ?? '')), // 標在漢字後面的讀音會把句子切斷:「毎日[まいにち]日本語」
})

/** q 要先經過 foldText。單字、讀音、意思裡有沒有(沒有的話,列表會把對得上的那句例句列出來) */
export const inWord = (e: SearchEntry, q: string) => e.word.includes(q) || e.reading.includes(q) || e.meaning.includes(q)
export const matches = (e: SearchEntry, q: string) => inWord(e, q) || e.example.includes(q)

/** 整段就是要找的,或「吃、喝」「いい、よい」「今日（きょう）」「～さん」裡的其中一個 */
const isWhole = (text: string, q: string) => text === q || text.split(/[,;()/~\s、・]+/).includes(q)

/** 有多像,0 最像;對不上是 null。單字本身排在意思前面,只有例句裡有的排最後 */
function rank(e: SearchEntry, q: string): number | null {
  const inSpelling = e.word.includes(q) || e.reading.includes(q)
  if (inSpelling && (isWhole(e.word, q) || isWhole(e.reading, q))) return 0
  if (e.word.startsWith(q) || e.reading.startsWith(q)) return 1
  const inMeaning = e.meaning.includes(q)
  if (inMeaning && isWhole(e.meaning, q)) return 2
  if (inSpelling) return 3
  if (inMeaning) return 4
  return e.example.includes(q) ? 5 : null
}

const collator = new Intl.Collator('ja')

/** 最像的在前,一樣像的照五十音。total 是全部對得上幾個,notes 最多 limit 個 */
export function searchNotes(entries: readonly SearchEntry[], q: string, limit: number): { notes: NoteRecord[]; total: number } {
  const groups: SearchEntry[][] = Array.from({ length: 6 }, () => [])
  for (const e of entries) {
    const r = rank(e, q)
    if (r !== null) groups[r].push(e)
  }
  const notes: NoteRecord[] = []
  for (const group of groups) {
    if (notes.length >= limit) break // 後面的列不到,不必排:只打一個假名時可能有好幾千個
    group.sort((a, b) => collator.compare(a.reading || a.word, b.reading || b.word))
    notes.push(...group.slice(0, limit - notes.length).map((e) => e.note))
  }
  return { notes, total: groups.reduce((n, g) => n + g.length, 0) }
}

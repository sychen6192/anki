import type { ApkgNote, ApkgNotetype } from './apkg'
import {
  ACCENT_ALIASES, EXAMPLE_ALIASES, EXAMPLE_TRANSLATION_ALIASES, EXPRESSION_ALIASES, joinExample, MEANING_ALIASES, normalizeHeader,
  READING_ALIASES, usableRow, WHOLE_NAMES, type ParsedRow,
} from './csv'
import { ankiLines, splitFurigana, stripAnkiHtml } from './ankiText'
import { sortDecks } from './deckOrder'
import { stripRuby } from './ruby'
import { isValidAccent, normalizeAccent } from './accent'

export interface ApkgMapping {
  expression: number; reading: number | null; meaning: number; accent: number | null
  example: number | null; exampleTranslation: number | null
}

/** 在這副牌組裡、或它底下的字。看不出在哪一副的,選哪一副都算 */
export const inDeck = (note: ApkgNote, deck: string) =>
  deck === '' || note.deck === '' || note.deck === deck || note.deck.startsWith(`${deck}::`)

/**
 * 檔案裡可以選的牌組:有字的,和它們上面每一層(選「日文」就是連 日文::N5、日文::N4 一起),各有幾個字。
 * 上一層底下只有一副、自己又沒有字的不列,選哪個都一樣
 */
export function decksIn(notes: readonly ApkgNote[]): { name: string; noteCount: number }[] {
  const counts = new Map<string, number>()
  for (const { deck } of notes) {
    // 真的有人分到二十層的話,再下去的算在第二十層裡
    const path = deck === '' ? [] : deck.split('::', 20)
    path.forEach((_, i) => {
      const name = path.slice(0, i + 1).join('::')
      counts.set(name, (counts.get(name) ?? 0) + 1)
    })
  }
  for (const [name, count] of [...counts]) {
    const parent = name.slice(0, Math.max(0, name.lastIndexOf('::')))
    if (counts.get(parent) === count) counts.delete(parent)
  }
  return sortDecks([...counts].map(([name, noteCount]) => ({ name, noteCount })))
}

/** 這些字用了哪幾種筆記類型,各幾個;多的在前 */
export function notetypesIn(types: readonly ApkgNotetype[], notes: readonly ApkgNote[]): (ApkgNotetype & { noteCount: number })[] {
  const counts = new Map<string, number>()
  for (const { notetypeId } of notes) counts.set(notetypeId, (counts.get(notetypeId) ?? 0) + 1)
  return types.flatMap((t) => { const noteCount = counts.get(t.id); return noteCount === undefined ? [] : [{ ...t, noteCount }] })
    .sort((a, b) => b.noteCount - a.noteCount)
}

// 欄位名稱裡看得出來「放的是什麼」的字眼。共享牌組的名稱多半是組合的:Sentence-Audio、Vocabulary-English
const SENTENCE = /sentence|example|例句|例文/
const MEDIA = /audio|sound|image|picture|音声|音檔|発音ファイル|画像|圖片|cloze|index/
const TRANSLATION = /english|chinese|translation|translated|meaning|definition|中文|翻譯|翻译|翻訳|訳|意味|意思/
const READING = /kana|reading|furigana|hiragana|かな|仮名|読み|よみ|讀音/
const WORD = /^(vocab|word|単語|單字|单字|語彙|词汇)/

/** 依欄位名猜對應;猜不到單字/意思時退回位置對應(第 1 欄 / 第 2 或第 3 欄)。 */
export function autoMapFields(fieldNames: string[]): ApkgMapping {
  const norm = fieldNames.map(normalizeHeader)
  const at = (test: (n: string) => boolean): number | null => {
    const i = norm.findIndex((n) => n !== '' && test(n))
    return i === -1 ? null : i
  }
  // Core 2000/6000 這類牌組:單字在 Vocabulary-Kanji,「Expression」「Reading」放的是整句例句。
  // 有另外的單字欄又有 Expression 時就照這樣分,不然匯進來的「單字」會是一整句
  const wordField = at((n) => WORD.test(n) && ![MEDIA, TRANSLATION, READING, SENTENCE].some((re) => re.test(n)))
  const sentenceDeck = wordField !== null && norm.includes('expression')
  const find = (aliases: string[], wholeNames: string[] = []): number | null => {
    const named = (n: string) => aliases.some((a) => n.includes(a)) && !MEDIA.test(n) && !SENTENCE.test(n)
    // 共享牌組常見 "Vocabulary-Furigana"、"Meaning (Chinese)" 這類複合名稱;例句自己的讀音、翻譯不算
    return (sentenceDeck ? at((n) => WORD.test(n) && named(n)) : null)
      ?? at((n) => aliases.includes(n)) ?? at((n) => wholeNames.includes(n)) ?? at(named)
  }
  const expression = sentenceDeck ? wordField : find(EXPRESSION_ALIASES, WHOLE_NAMES.expression)
  const reading = find(READING_ALIASES, WHOLE_NAMES.reading)
  const meaning = find(MEANING_ALIASES, WHOLE_NAMES.meaning)
  const wide = fieldNames.length > 2
  return {
    expression: expression ?? 0,
    reading: reading ?? (expression === null && wide ? 1 : null),
    meaning: meaning ?? (wide ? 2 : 1),
    accent: find(ACCENT_ALIASES),
    example: at((n) => EXAMPLE_ALIASES.includes(n))
      ?? at((n) => SENTENCE.test(n) && ![MEDIA, TRANSLATION, READING].some((re) => re.test(n)))
      ?? (sentenceDeck ? norm.indexOf('expression') : null),
    exampleTranslation: at((n) => EXAMPLE_TRANSLATION_ALIASES.includes(n))
      ?? at((n) => SENTENCE.test(n) && TRANSLATION.test(n) && !MEDIA.test(n)),
  }
}

/**
 * 把 apkg 的 note 欄位映射成匯入用的列。欄位內容一律先清成純文字;
 * 若沒有讀音欄但單字欄帶 furigana(`漢字[かんじ]`),就從中拆出讀音。
 */
export function mapApkgNotes(notes: ApkgNote[], mapping: ApkgMapping): ParsedRow[] {
  const at = (note: ApkgNote, index: number | null) =>
    index === null ? '' : stripAnkiHtml(note.fields[index] ?? '')
  const linesAt = (note: ApkgNote, index: number | null) =>
    index === null ? '' : ankiLines(note.fields[index] ?? '')

  return notes
    .map((note) => {
      let expression = at(note, mapping.expression)
      let reading = at(note, mapping.reading)
      // 讀音欄本身就是「食[た]べる」這種寫法的(Vocabulary-Furigana):只留讀音
      reading = splitFurigana(reading).reading || reading
      if (reading === '') {
        const furigana = splitFurigana(expression)
        if (furigana.reading !== '') {
          expression = furigana.base
          reading = furigana.reading
        }
      } else {
        expression = stripRuby(expression) // 有讀音欄、單字欄又標了一次的:單字只留原本的字
      }
      const accent = normalizeAccent(at(note, mapping.accent))
      return {
        expression,
        reading,
        meaning: at(note, mapping.meaning),
        accent: isValidAccent(accent) ? accent : '',
        example: joinExample(linesAt(note, mapping.example), linesAt(note, mapping.exampleTranslation)),
        ...(note.progress === null ? {} : { progress: note.progress }),
      }
    })
    .filter(usableRow)
}

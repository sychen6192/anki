import Papa from 'papaparse'
import type { NoteRecord } from '../../shared/types'
import { isValidAccent, normalizeAccent } from './accent'
import { mergeProgress, type NoteProgress } from './ankiProgress'
import { MAX_FIELD_CHARS } from '../../shared/limits'

export interface CsvMapping {
  expression: number; reading: number | null; meaning: number; accent: number | null
  /** 例句,和它的翻譯(很多單字表分成兩欄):匯入時接成一段,日文一行、翻譯一行 */
  example: number | null; exampleTranslation: number | null
}
export interface ParsedRow {
  expression: string; reading: string; meaning: string; accent: string; example: string
  /** 從 Anki 帶過來的進度(只有 .apkg 有) */
  progress?: NoteProgress
}

// CSV 與 apkg 匯入共用同一份表頭別名(apkgMap.ts 引用這裡),
// 才不會出現「.apkg 認得 単語/意味、CSV 卻不認得」這種不一致。
export const EXPRESSION_ALIASES = ['漢字', '單字', '单字', '単語', '語彙', '表面', '正面', 'expression', 'word', 'front', 'vocabulary', 'vocab', 'kanji', 'term']
export const READING_ALIASES = ['拼音', '読み', 'よみ', '讀音', '读音', '振り仮名', 'ふりがな', '假名', 'reading', 'kana', 'furigana', 'pronunciation', 'hiragana']
export const MEANING_ALIASES = ['中文翻譯', '中文翻译', '中文', '意味', '意思', '翻譯', '翻译', '訳', '背面', 'meaning', 'back', 'english', 'translation', 'definition', 'gloss']
export const ACCENT_ALIASES = ['重音', 'アクセント', 'accent', 'pitch', 'pitchaccent']
export const EXAMPLE_ALIASES = ['例句', '例文', '日文例句', '例句日文', 'example', 'examples', 'sentence', 'examplesentence', 'sentencejapanese', 'sentencekanji']
export const EXAMPLE_TRANSLATION_ALIASES = [
  '例句翻譯', '例句翻译', '例句中文', '例句意思', '中文例句', '例句中譯', '例文訳', '例文翻訳', '例文の訳', '例文の意味',
  'exampletranslation', 'sentencetranslation', 'examplemeaning', 'sentencemeaning', 'exampleenglish', 'sentenceenglish', 'examplechinese', 'sentencechinese',
]

/**
 * 整個名稱就是這幾個字才算的別名。上面那些 apkg 還會拿去比「名稱裡有沒有」(Vocabulary-Furigana),
 * 這些太短、太常見,那樣比會認錯:「日文例句」不是單字,Anki 牌組的「發音檔」是音檔
 */
export const WHOLE_NAMES = {
  expression: ['日文', '日語', '日语', '日本語', '日文單字', '日語單字', '日文漢字', '生字', '詞彙', '词汇', '單詞', '单词', '言葉', 'ことば', 'japanese'],
  reading: ['読み方', 'よみかた', '読みがな', '読み仮名', 'かな', '仮名', 'ひらがな', '平仮名', '平假名', '發音', '发音', '発音', '讀法', '唸法'],
  meaning: ['中文意思', '中文解釋', '解釋', '解释', '釋義', '释义', '中譯', '中译', '中国語', '中國語', '中国語訳', 'chinese', 'meanings'],
}

/** 欄位名稱比對用:不分大小寫,空白、底線、連字號、冒號不算("Example Sentence" = "example_sentence") */
export const normalizeHeader = (h: string): string => h.trim().toLowerCase().replace(/[\s_:：-]/g, '')

const EXPORT_HEADERS = ['單字', '讀音', '意思', '重音', '例句']

/**
 * 這些字開頭的格子,試算表會當成公式(全形的在日文、中文版的 Excel 也可能算):「-さん」變成 #NAME?;
 * 分享來的牌組要是藏了「=WEBSERVICE(…)」,匯出後用 Excel 打開就會連出去。
 * 匯出時前面加一個「'」,試算表就只當文字;自己匯出的檔案匯入時再拿掉,來回一趟內容不變
 */
const FORMULA_CELL = /^'*[=+\-@\t＝＋－＠]/
const unescapeCell = (s: string): string => (s.startsWith("'") && FORMULA_CELL.test(s) ? s.slice(1) : s)

/**
 * 去掉最後面整列空白的列。從最後一列往前看,不用 /(?:\r?\n[^\S\r\n]*)+$/:
 * 表格中間夾著一大段空白列(在很下面打過一個字的 Excel)時,它每一列都要重試到底,四萬列要半分鐘
 */
function dropBlankTail(text: string): string {
  let end = text.length
  while (end > 0) {
    const newline = text.lastIndexOf('\n', end - 1)
    if (newline === -1 || /[\S\r]/.test(text.slice(newline + 1, end))) break
    end = text[newline - 1] === '\r' ? newline - 1 : newline
  }
  return text.slice(0, end)
}

export function parseCsv(text: string): string[][] {
  // greedy:只有逗號或空白的列(Excel 常在表格下面留一堆「,,」)也不算一列,
  // 不然預覽會說「有 N 列缺少單字或意思」,讓人去找根本不存在的資料。
  // 頭尾只去掉整列空白與引號外多餘的空格,不整段 trim:Excel 的「Unicode 文字」是 tab 分隔,
  // 第一格(或最後一格)空著時,trim 會吃掉那一列的 tab,那列少一欄 —— 表頭少一欄是整份錯位,
  // 列數少的兩欄資料則會讓 Papa 猜不出是 tab 分隔。開頭的空白列還是要去掉(Papa 只看前 10 列猜分隔符號,
  // 全是空白列就猜成逗號);開頭引號前、結尾引號後的空格也會讓引號對不起來
  const trimmed = dropBlankTail(text.replace(/^(?:[^\S\r\n]*\r?\n)+/, ''))
    .replace(/^ +(?=")/, '')
    .replace(/" +$/, '"')
  return unescapeOwnExport(Papa.parse<string[]>(trimmed, { skipEmptyLines: 'greedy' }).data)
}

/**
 * 自己匯出的檔案(表頭一模一樣)拿掉匯出時加的「'」;用試算表另存成 .xlsx 的也算(xlsx.ts)。
 * 別人的檔案不動:開頭的「'」可能是引號('-ing' 形)
 */
export function unescapeOwnExport(rows: string[][]): string[][] {
  const own = rows.length > 0 && rows[0].length === EXPORT_HEADERS.length && rows[0].every((h, i) => h === EXPORT_HEADERS[i])
  return own ? rows.map((r) => r.map(unescapeCell)) : rows
}

export function autoMapHeaders(headers: string[]): CsvMapping | null {
  // 帶括號的先整個比(「例句（中文）」是翻譯),對不到再拿掉括號裡的補充(「讀音（假名）」就是讀音)
  const whole = headers.map((h) => normalizeHeader(h.replace(/[()（）]/g, '')))
  const bare = headers.map((h) => normalizeHeader(h.replace(/[(（][^)）]*[)）]/g, '')))
  const find = (aliases: string[], wholeNames: string[] = []) => {
    const named = (h: string) => aliases.includes(h) || wholeNames.includes(h)
    const i = whole.findIndex(named)
    const j = i === -1 ? bare.findIndex(named) : i
    return j === -1 ? null : j
  }
  const expression = find(EXPRESSION_ALIASES, WHOLE_NAMES.expression)
  const meaning = find(MEANING_ALIASES, WHOLE_NAMES.meaning)
  if (expression === null || meaning === null) return null
  return {
    expression, reading: find(READING_ALIASES, WHOLE_NAMES.reading), meaning, accent: find(ACCENT_ALIASES),
    example: find(EXAMPLE_ALIASES), exampleTranslation: find(EXAMPLE_TRANSLATION_ALIASES),
  }
}

/** 只看最上面幾列:標題不會有很多行 */
const TOP_ROWS = 5

/** 表頭上面的標題(「N5 單字表」、更新日期)拿掉。底下要真的有認得出的表頭才拿:不然那可能是缺了意思的字,預覽要說 */
export function skipTitles(rows: string[][]): string[][] {
  const header = rows.slice(0, TOP_ROWS).findIndex((r) => autoMapHeaders(r) !== null)
  return header > 0 ? rows.slice(header) : rows
}

/** 欄位對應的選單裡,每一欄舉一格當例子:第一列是標題、那一欄空著的話往下找 */
export function columnExamples(rows: string[][]): string[] {
  const top = rows.slice(0, TOP_ROWS)
  const width = Math.max(0, ...top.map((r) => r.length))
  return Array.from({ length: width }, (_, i) => top.map((r) => (r[i] ?? '').trim()).find((c) => c !== '') ?? '')
}

/** 例句和翻譯接成一段(日文一行、翻譯一行);每行去掉前後空白,空的就不留空行 */
export function joinExample(...parts: string[]): string {
  return parts.flatMap((p) => p.split(/\r?\n/)).map((l) => l.trim()).filter((l) => l !== '').join('\n')
}

export function mapRows(rows: string[][], mapping: CsvMapping): ParsedRow[] {
  return rows
    .map((r) => {
      // 「０、２」這類手打的全形寫法先統一成「0,2」;還是不合格式的就留空,匯入時自動查字典
      const accent = mapping.accent === null ? '' : normalizeAccent(r[mapping.accent] ?? '')
      return {
        expression: (r[mapping.expression] ?? '').trim(),
        reading: mapping.reading === null ? '' : (r[mapping.reading] ?? '').trim(),
        meaning: (r[mapping.meaning] ?? '').trim(),
        accent: isValidAccent(accent) ? accent : '',
        example: joinExample(
          mapping.example === null ? '' : r[mapping.example] ?? '',
          mapping.exampleTranslation === null ? '' : r[mapping.exampleTranslation] ?? '',
        ),
      }
    })
    .filter(usableRow)
}

/**
 * 能匯入的列:有單字也有意思,而且每一格都不超過 MAX_FIELD_CHARS 字。超長的多半是 CSV 少了一個引號、
 * 後面整份被當成同一格 —— 這種列伺服器存不下,匯進來只會永遠卡在「還沒同步」。CSV、apkg、分享共用
 */
export function usableRow(r: ParsedRow): boolean {
  return r.expression !== '' && r.meaning !== ''
    && [r.expression, r.reading, r.meaning, r.accent, r.example].every((v) => v.length <= MAX_FIELD_CHARS)
}

export const noteKey = (expression: string, reading: string): string => `${expression}\u0000${reading}`

/**
 * 找牌組裡「單字+讀音」相同的現有筆記(與匯入去重同一個判準,比對前先修剪空白)。
 * excludeId:編輯時排除自己。已刪除的不算。
 */
export function findDuplicateNote<T extends Pick<NoteRecord, 'id' | 'expression' | 'reading' | 'deleted'>>(
  notes: T[], expression: string, reading: string, excludeId?: string,
): T | undefined {
  const key = noteKey(expression.trim(), reading.trim())
  return notes.find((n) => !n.deleted && n.id !== excludeId && noteKey(n.expression.trim(), n.reading.trim()) === key)
}

/**
 * 同一個字在一份檔案裡有好幾列時只會留第一列(dedupeRows)。先把後面幾列有、第一列沒有的補給它:重音、例句、Anki 的進度 ——
 * 同一個字在 Anki 的兩副牌組裡很常見,背過的剛好是後面那張的話,進度就丟了
 */
export function mergeCopies(rows: ParsedRow[]): ParsedRow[] {
  const firstAt = new Map<string, number>()
  const out = [...rows]
  rows.forEach((r, i) => {
    const k = noteKey(r.expression, r.reading)
    const first = firstAt.get(k)
    if (first === undefined) { firstAt.set(k, i); return }
    const kept = out[first]
    out[first] = {
      ...kept, accent: kept.accent || r.accent, example: kept.example || r.example, progress: mergeProgress(kept.progress, r.progress),
    }
  })
  return out
}

export function dedupeRows(rows: ParsedRow[], existingKeys: Set<string>): { toImport: ParsedRow[]; skipped: ParsedRow[] } {
  const seen = new Set(existingKeys)
  const toImport: ParsedRow[] = []
  const skipped: ParsedRow[] = []
  for (const r of rows) {
    const k = noteKey(r.expression, r.reading)
    if (seen.has(k)) skipped.push(r)
    else { seen.add(k); toImport.push(r) }
  }
  return { toImport, skipped }
}

/**
 * 加進來的先後(改過的字移到後面)。資料庫讀出來是照隨機的 id 排:匯出、分享直接用的話順序全亂,
 * 朋友匯入之後學新字的順序也跟著亂
 */
export const inAddedOrder = <T extends Pick<NoteRecord, 'updated_at'>>(notes: readonly T[]): T[] =>
  [...notes].sort((a, b) => a.updated_at - b.updated_at)

export function exportCsv(notes: NoteRecord[]): string {
  const csv = Papa.unparse({
    fields: EXPORT_HEADERS,
    data: inAddedOrder(notes).filter((n) => !n.deleted).map((n) => [n.expression, n.reading, n.meaning, n.accent, n.example ?? '']),
  }, { escapeFormulae: FORMULA_CELL })
  // 開頭的 BOM 讓 Excel 認得這是 UTF-8,不然中日文會變成亂碼(自己的匯入讀得懂,會自動略過)
  return '\uFEFF' + csv.replace(/\r/g, '')
}

/** unknown:哪一種都解不開,只好照 UTF-8 硬解(內容多半有亂碼,畫面要提醒) */
export type TextEncodingName = 'utf-8' | 'big5' | 'shift_jis' | 'utf-16le' | 'utf-16be' | 'unknown'

/**
 * 讀使用者選的 CSV 檔。Excel 預設存的「CSV(逗號分隔)」不是 UTF-8:繁中 Windows 是 Big5,
 * 日文 Windows 是 Shift_JIS。先照 UTF-8 嚴格解,解不開再依序試 Big5、Shift_JIS,並回報用了哪一種。
 * 開頭有 UTF-16 的 BOM(Excel 的「Unicode 文字」、Numbers 匯出)就直接照它解。
 */
export function decodeCsvBytes(bytes: ArrayBuffer | Uint8Array): { text: string; encoding: TextEncodingName } {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (b[0] === 0xff && b[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(b), encoding: 'utf-16le' }
  if (b[0] === 0xfe && b[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(b), encoding: 'utf-16be' }
  for (const encoding of ['utf-8', 'big5', 'shift_jis'] as const) {
    try {
      return { text: new TextDecoder(encoding, { fatal: true }).decode(b), encoding }
    } catch {
      // 這個編碼解不開,換下一個
    }
  }
  return { text: new TextDecoder('utf-8').decode(b), encoding: 'unknown' }
}

/** 選檔後的編碼說明(UTF-8 不必說) */
export function encodingNote(encoding: TextEncodingName): string {
  if (encoding === 'utf-8') return ''
  if (encoding === 'unknown') {
    return '看不出這個檔案用的是哪種編碼，下面的字可能是亂碼。有原本的 Excel 檔（.xlsx）的話，直接選它就好。'
  }
  const name = encoding === 'big5' ? 'Big5' : encoding === 'shift_jis' ? 'Shift_JIS' : 'UTF-16'
  return `這個檔案是 ${name} 編碼，已自動轉換。字看起來不對的話，改選原本的 Excel 檔（.xlsx）。`
}

import { autoMapHeaders, skipTitles, unescapeOwnExport } from './csv'
import { readZipEntry, zipEntries } from './zipEntry'

/**
 * 讀 Excel 檔(.xlsx;Google 試算表、Numbers 匯出的也是)。裡面是一包 zip,一張工作表一個 XML。
 * 只拿看得到的文字:公式拿算好的結果,格式、圖片、隱藏的工作表都不管。
 */
export interface Sheet {
  name: string
  /** 整列、整欄空白的不算,每一列一樣長 */
  rows: string[][]
}

/** 一個 XML 解開後最大多少。三萬個字、五欄大約 10 MB */
const MAX_XML_MB = 60
/** 一張工作表最多幾格。最右邊、最下面不小心打過字的表,補成一樣長會變得非常大 */
const MAX_CELLS = 5_000_000
const TOO_BIG = '這個 Excel 檔太大了，請分成幾個檔案再匯入'
const BROKEN = '這個 Excel 檔不完整（可能只下載了一半），請重新下載，或另存一份再選一次'

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unescapeXml = (s: string): string => (!s.includes('&') ? s
  : s.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (all, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES[name] ?? all
    const code = hex !== undefined ? parseInt(hex, 16) : Number(dec)
    return code <= 0x10ffff ? String.fromCodePoint(code) : ''
  }))

/** 標籤的名稱(不管前綴:有些程式寫成 <x:row>)和屬性 */
const TAG = /<(\/?)(?:[\w.-]+:)?([\w.-]+)([^>]*)>/y

/**
 * 從頭到尾看過每一個標籤。attrs 是 null 代表結尾標籤,text 是它前面的文字。
 * 不用 DOMParser:整份讀成物件的話,三萬列的表要幾百 MB 記憶體。一路往後找、不回頭,內容再奇怪也不會卡住
 */
function walk(xml: string, visit: (tag: string, attrs: string | null, text: string) => void): void {
  let at = 0
  let text = ''
  for (;;) {
    const start = xml.indexOf('<', at)
    if (start === -1) return
    text += unescapeXml(xml.slice(at, start))
    const close = xml.startsWith('<!--', start) ? '-->' : xml.startsWith('<![CDATA[', start) ? ']]>' : '>'
    const end = xml.indexOf(close, start)
    if (end === -1) return
    at = end + close.length
    if (close === ']]>') text += xml.slice(start + 9, end)
    if (close !== '>') continue
    TAG.lastIndex = start
    const m = TAG.exec(xml)
    if (m === null) continue // <?xml …?>
    if (m[1] === '/') visit(m[2], null, text)
    else {
      visit(m[2], m[3], '')
      if (m[3].endsWith('/')) visit(m[2], null, '')
    }
    text = ''
  }
}

const attribute = (name: string) => {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
  return (attrs: string): string => {
    const m = re.exec(attrs)
    return m === null ? '' : unescapeXml(m[1] ?? m[2])
  }
}
const nameOf = attribute('name'), stateOf = attribute('state'), relationOf = attribute('[\\w.-]+:id'), date1904Of = attribute('date1904')
const idOf = attribute('Id'), kindOf = attribute('Type'), targetOf = attribute('Target')
const refOf = attribute('r'), typeOf = attribute('t'), styleOf = attribute('s')
const formatIdOf = attribute('numFmtId'), formatCodeOf = attribute('formatCode')

/** Excel 把控制字元寫成 _x000D_(Windows 的換行) */
const plain = (s: string): string =>
  (s.includes('_x') ? s.replace(/_x([\da-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : s).replace(/\r\n?/g, '\n')

/** 所有工作表共用的文字表。<rPh> 是日文輸入法記下的讀音(漢字上面的假名),收進來的話「漢字」會變成「漢字カンジ」 */
function readStrings(xml: string): string[] {
  const out: string[] = []
  let s = ''
  let phonetic = false
  walk(xml, (tag, attrs, text) => {
    if (tag === 'rPh') phonetic = attrs !== null
    else if (tag === 't' && attrs === null && !phonetic) s += text
    else if (tag === 'si') {
      if (attrs === null) out.push(plain(s))
      s = ''
    }
  })
  return out
}

/** 內建的日期、時間格式,檔案裡只有編號(27 以後是中文、日文版的) */
function builtinFormat(id: number): string {
  if (id === 16) return 'd-m'
  if ((id >= 14 && id <= 17) || id === 22 || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return 'y/m/d'
  return (id >= 18 && id <= 21) || id === 32 || id === 33 || (id >= 45 && id <= 47) ? 'h:m' : ''
}

/**
 * 格式裡決定樣子的那幾個字母。引號、中括號裡和反斜線後面的是照印的字,不算;沒有收尾的一路算到最後 ——
 * 不然亂寫的檔案(十萬個左中括號)每一個都要重找到底,會卡住好幾秒
 */
const formatLetters = (format: string): string =>
  format.replace(/"[^"]*(?:"|$)|\\.|\[[^\]]*(?:\]|$)/g, '').split(';')[0].toLowerCase()

/** 每一種儲存格樣式的數字格式 */
function readFormats(xml: string): string[] {
  const custom = new Map<string, string>()
  const out: string[] = []
  let inCells = false
  walk(xml, (tag, attrs) => {
    if (tag === 'cellXfs') inCells = attrs !== null
    else if (attrs === null) return
    else if (tag === 'numFmt') custom.set(formatIdOf(attrs), formatLetters(formatCodeOf(attrs)))
    else if (tag === 'xf' && inCells) out.push(custom.get(formatIdOf(attrs)) ?? builtinFormat(Number(formatIdOf(attrs))))
  })
  return out
}

/**
 * 數字格照看得到的樣子。日期在檔案裡只是「從 1900 年算起第幾天」:「3月4日」打進 Excel 就會變成日期,
 * 直接拿的話會變成 46085
 */
function numberText(value: string, code: string, date1904: boolean): string {
  const n = Number(value)
  if (value.trim() === '' || !Number.isFinite(n)) return value
  if (!/[ymdhs]/.test(code)) return String(n)
  const at = new Date(Math.round((n + (date1904 ? 1462 : 0) - 25_569) * 86_400) * 1000)
  if (Number.isNaN(at.getTime())) return String(n)
  const [year, month, day] = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()]
  // e 是民國、令和的年份
  if (/[yd]/.test(code)) return /[ye]/.test(code) ? `${year}/${month}/${day}` : `${month}月${day}日`
  return /[hs]/.test(code) ? `${at.getUTCHours()}:${String(at.getUTCMinutes()).padStart(2, '0')}` : `${month}月`
}

/** 「AB12」是第幾欄(從 0 算) */
function columnOf(ref: string): number {
  let n = 0
  for (const c of /^[A-Z]{1,3}/i.exec(ref)?.[0].toUpperCase() ?? '') n = n * 26 + c.charCodeAt(0) - 64
  return n - 1
}

function readRows(xml: string, strings: string[], formats: string[], date1904: boolean): string[][] {
  const rows: string[][] = []
  const used = new Set<number>()
  let row: string[] = []
  let column = -1
  let cell = ''
  let value = ''
  let phonetic = false
  const cellText = (): string => {
    switch (typeOf(cell)) {
      case 's': return strings[Number(value)] ?? ''
      case 'str': case 'inlineStr': case 'd': return plain(value)
      case 'b': return value === '1' ? 'TRUE' : 'FALSE'
      case 'e': return '' // #N/A、#NAME?:當作沒填,預覽會說那一列缺了什麼
      default: return numberText(value, formats[Number(styleOf(cell))] ?? '', date1904)
    }
  }
  walk(xml, (tag, attrs, text) => {
    if (tag === 'row') {
      if (attrs === null && row.length > 0) rows.push(row)
      row = []
      column = -1
    } else if (tag === 'c' && attrs !== null) {
      cell = attrs
      value = ''
      // 位置可以省略:接在前一格的右邊
      const at = columnOf(refOf(attrs))
      column = at === -1 ? column + 1 : at
    } else if (tag === 'c') {
      const s = value === '' ? '' : cellText()
      if (s.trim() === '') return
      row[column] = s
      used.add(column)
    } else if (tag === 'rPh') phonetic = attrs !== null
    else if ((tag === 'v' || tag === 't') && attrs === null && !phonetic) value += text
  })
  if (rows.length * used.size > MAX_CELLS) throw new Error(TOO_BIG)
  // 整欄空白的拿掉(表格從 B 欄開始很常見):沒有表頭時,前三欄就是單字、讀音、意思
  const columns = [...used].sort((a, b) => a - b)
  return rows.map((r) => columns.map((c) => r[c] ?? ''))
}

/** 有資料、沒有隱藏的工作表,照畫面上的順序。不是 Excel 檔回 null */
async function readXlsx(file: Blob): Promise<Sheet[] | null> {
  const found = await zipEntries(file, () => true)
  if (found === null) throw new Error(BROKEN)
  // 有些程式用反斜線,大小寫也不一定對得上
  const entries = new Map([...found].map(([name, entry]) => [name.replace(/\\/g, '/').toLowerCase(), entry]))
  const read = async (path: string): Promise<string> => {
    const entry = entries.get(path.toLowerCase())
    if (entry === undefined) return ''
    if (entry.fullSize > MAX_XML_MB * 1024 * 1024) throw new Error(TOO_BIG)
    const bytes = await readZipEntry(file, entry)
    if (bytes === null) throw new Error(BROKEN)
    return new TextDecoder().decode(bytes)
  }
  /** 這個檔案連到哪些檔案:編號、種類(網址的最後一段)、位置 */
  const relationsOf = async (path: string) => {
    const dir = path.slice(0, path.lastIndexOf('/') + 1)
    const out: { id: string; kind: string; path: string }[] = []
    walk(await read(`${dir}_rels/${path.slice(dir.length)}.rels`), (tag, attrs) => {
      if (tag !== 'Relationship' || attrs === null) return
      const target = targetOf(attrs)
      out.push({ id: idOf(attrs), kind: kindOf(attrs).split('/').pop() ?? '', path: target.startsWith('/') ? target.slice(1) : dir + target })
    })
    return out
  }

  const workbook = (await relationsOf('')).find((r) => r.kind === 'officeDocument')?.path ?? 'xl/workbook.xml'
  const sheets: { name: string; id: string }[] = []
  let isWorkbook = false
  let date1904 = false
  walk(await read(workbook), (tag, attrs) => {
    if (attrs === null) return
    if (tag === 'workbook') isWorkbook = true
    else if (tag === 'workbookPr') date1904 = /^(?:1|true)$/.test(date1904Of(attrs))
    else if (tag === 'sheet' && !/hidden/i.test(stateOf(attrs))) sheets.push({ name: nameOf(attrs), id: relationOf(attrs) })
  })
  if (!isWorkbook) return null

  const relations = await relationsOf(workbook)
  const part = (kind: string) => relations.find((r) => r.kind === kind)?.path ?? ''
  const strings = readStrings(await read(part('sharedStrings')))
  const formats = readFormats(await read(part('styles')))
  const out: Sheet[] = []
  for (const { name, id } of sheets) {
    const rows = readRows(await read(relations.find((r) => r.id === id)?.path ?? ''), strings, formats, date1904)
    if (rows.length > 0) out.push({ name, rows: unescapeOwnExport(rows) })
  }
  return out
}

/**
 * 選進來的檔案是 Excel 檔就讀出每一張工作表;是文字檔(CSV)回 null。
 * 看內容不看副檔名:手機的選檔案畫面選得到任何檔案,改過副檔名的也很多。讀不了的說清楚怎麼辦
 */
export async function readExcel(file: Blob): Promise<Sheet[] | null> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer()).join()
  if (head === '208,207,17,224') {
    // 舊版 Office 的格式。設了密碼的 .xlsx 也包成這種,裡面有一個叫 EncryptedPackage 的檔案
    const encrypted = new TextDecoder('utf-16le').decode(await file.arrayBuffer()).includes('EncryptedPackage')
    throw new Error(encrypted ? '這個檔案設了密碼。在 Excel 打開、拿掉密碼，存檔之後再選一次'
      : '這是舊版的 Excel 檔（.xls）。在 Excel 用「另存新檔」選「Excel 活頁簿（.xlsx）」，再選一次')
  }
  if (head !== '80,75,3,4') return null
  const sheets = await readXlsx(file)
  if (sheets === null) {
    throw new Error(await zipEntries(file, (name) => name.startsWith('collection.anki')).then((f) => f !== null && f.size > 0)
      ? '這是 Anki 的牌組，請切到上面的「Anki」再選一次'
      : '讀不懂這個檔案。從 Excel、Numbers 或 Google 試算表匯出成 .xlsx 或 CSV，再選一次')
  }
  if (sheets.length === 0) throw new Error('這個 Excel 檔裡沒有資料')
  return sheets
}

/** 一打開先看哪一張:第一張認得出表頭的(前面常有「說明」之類的);都認不出來就第一張有兩欄以上的 */
export function firstSheet(sheets: Sheet[]): number {
  const named = sheets.findIndex(({ rows }) => autoMapHeaders(skipTitles(rows)[0]) !== null)
  return named !== -1 ? named : Math.max(0, sheets.findIndex(({ rows }) => rows[0].length > 1))
}

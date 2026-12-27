/**
 * 標在漢字上面的假名,寫法和 Anki 一樣:`毎日[まいにち] 食べ物[たべもの]を 買[か]います。`
 * 直接寫在例句那段文字裡,不另外存一欄:同步、分享、備份、匯出都不必改,也能直接在編輯面板裡打。
 */
export interface RubyPart { text: string; ruby?: string }

const READING = /\[([\u3041-\u3096\u30a1-\u30fa\u30fc\u30fb]+)\]/gu
const KANJI = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{323af}々〆ヶヵ]/u
/** 一個讀音最多標幾個字。不必拿整行去比:CSV 少一個引號時,一格可能有兩萬字 */
const MAX_BASE = 20
/** 前面可能是這個讀音的字:到空格、標點或上一個 ] 為止 */
const WORD = new RegExp(`[\\p{L}\\p{N}]{1,${MAX_BASE}}$`, 'u')
const NOT_KANA = /[^\u3041-\u3096\u30fc]+/gu
const toHiragana = (s: string) => s.replace(/[\u30a1-\u30f6]/gu, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))

/**
 * 這段字唸得成這個讀音嗎:假名要照順序都在讀音裡,每一串漢字至少唸一個假名(食べ物 ＝ ？べ？)。
 * 從頭往後找一遍就好 —— 中間的假名越早對上,留給後面的越多。不用正規表示式:差一點才對上時它會每一種切法都試過,
 * 別人分享的牌組裡放一個很長的讀音,打開的人就整個卡死
 */
function fits(word: string, reading: string): boolean {
  const spoken = toHiragana(reading)
  // ヶ、ヵ 唸 か、が、こ(三ヶ月),當成漢字
  const [first, ...middle] = toHiragana(word.replace(/[ヶヵ]/gu, '々')).split(NOT_KANA)
  const last = middle.pop()
  if (last === undefined) return spoken === first
  if (!spoken.startsWith(first)) return false
  let end = first.length
  for (const kana of middle) {
    const i = spoken.indexOf(kana, end + 1)
    if (i === -1) return false
    end = i + kana.length
  }
  return spoken.endsWith(last) && spoken.length - last.length > end
}

/** [讀音] 標的是前面哪幾個字;看不出來回空字串(原樣留著,可能只是一般的括號) */
function baseOf(before: string, reading: string): string {
  const word = WORD.exec(before)?.[0] ?? ''
  if (word === '') return ''
  // 有空格隔開的(Anki 的寫法)、或整段連假名都對得上的(食べ物[たべもの]):整段都是
  const spaced = /\s$/u.test(before.slice(0, before.length - word.length))
  if ((spaced || toHiragana(word).replace(NOT_KANA, '') !== '') && fits(word, reading)) return word
  // 沒隔開(日本語を勉強[べんきょう]):從每一串漢字的開頭往後試,第一個唸得通的
  const chars = Array.from(word)
  for (let i = 0; i < chars.length; i++) {
    if (!KANJI.test(chars[i]) || (i > 0 && KANJI.test(chars[i - 1]))) continue
    const rest = chars.slice(i).join('')
    if (fits(rest, reading)) return rest
  }
  return ''
}

/** 一行拆成一段一段,有標讀音的那幾段帶著 ruby。標記和用來隔開的空格都拿掉 */
export function parseRuby(line: string): RubyPart[] {
  const parts: RubyPart[] = []
  const plain = (text: string) => { if (text !== '') parts.push({ text }) }
  let from = 0
  for (const m of line.matchAll(READING)) {
    const base = baseOf(line.slice(Math.max(from, m.index - MAX_BASE - 1), m.index), m[1])
    if (base === '') continue
    plain(line.slice(from, m.index - base.length).replace(/\s$/u, ''))
    parts.push({ text: base, ruby: m[1] })
    from = m.index + m[0].length
  }
  plain(line.slice(from))
  return parts
}

/** 拿掉標的讀音,只留原本的字 */
export const stripRuby = (text: string): string =>
  text.includes('[') ? text.split('\n').map((l) => parseRuby(l).map((p) => p.text).join('')).join('\n') : text

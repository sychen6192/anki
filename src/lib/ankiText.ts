// Anki 欄位內容是 HTML,還可能夾帶 [sound:] 標籤、cloze 標記與 furigana 語法。
// 這裡的規則對照 anki 本身的 rslib/src/text.rs、template_filters.rs、cloze.rs。

const CLOZE = /\{\{c[\d,]+::(.*?)\}\}/gs
const SOUND_TAG = /\[sound:[^\]]+\]/g
// 區塊標籤先換成空白,否則表格/列表的相鄰內容會黏在一起
const BLOCK_TAGS = /<\/?(?:br|p|div|li|ul|ol|tr|td|th|table|tbody|thead|h[1-6]|blockquote|section|article|hr)\b[^>]*>/gis
const HTML = /<!--.*?-->|<style\b[^>]*>.*?<\/style>|<script\b[^>]*>.*?<\/script>|<[^>]*>/gis
const KANA_READING = /^[\u3041-\u3096\u30a1-\u30fa\u30fc\u30fb]+$/u

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

const clean = (field: string, blockBreak: string): string => decodeEntities(
  field
    .replace(CLOZE, (_, body: string) => body.split('::')[0]) // {{c1::答案::提示}}
    .replace(SOUND_TAG, ' ')
    // <ruby>勉強<rt>べんきょう</rt></ruby> → 勉強[べんきょう]:只去標籤的話,讀音會黏在漢字後面
    .replace(/<rp\b[^>]*>.*?<\/rp>/gis, '').replace(/<rt\b[^>]*>(.*?)<\/rt>/gis, '[$1]').replace(/<ruby\b[^>]*>/gi, ' ')
    .replace(BLOCK_TAGS, blockBreak)
    .replace(HTML, ''),
)

/**
 * 把每一個「字[讀音]」換成 to(整段, 字, 讀音)。字是空白或 > 後面、[ 前面的那一串;再前面的一個空白是 Anki 的分隔記號,一併算進整段。
 * 一個一個往後找括號,不用 / ?([^ >]+?)\[(.+?)\]/g:一長串沒有空白、括號又對不上的,它每個字都要往後找好幾遍,兩萬字就卡住了
 */
function replaceFurigana(text: string, to: (whole: string, base: string, reading: string) => string): string {
  let out = '', from = 0
  for (let open = text.indexOf('['); open !== -1; open = text.indexOf('[', Math.max(from, open + 1))) {
    const close = text.indexOf(']', open + 2) // 讀音至少一個字
    if (close === -1) break
    let start = open
    while (start > from && text[start - 1] !== ' ' && text[start - 1] !== '>') start--
    if (start === open) continue // 前面沒有字
    const lead = start > from && text[start - 1] === ' ' ? start - 1 : start
    out += text.slice(from, lead) + to(text.slice(lead, close + 1), text.slice(start, open), text.slice(open + 1, close))
    from = close + 1
  }
  return out + text.slice(from)
}

/**
 * 把 Anki 的欄位 HTML 清成純文字:去標籤/註解、解 entity、拿掉 [sound:] 與 cloze 標記。
 * 最後的空白壓縮同時把 NBSP(\s 涵蓋)正規化成一般空白。
 */
export function stripAnkiHtml(field: string): string {
  return clean(field, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * 同上,但保留分行(<br>、<div> 各成一行):給例句用 ——
 * 日文和翻譯常放在同一欄、中間一個 <br>,併成一行就分不出哪邊是翻譯。
 * 標在漢字後面的假名留著(`私[わたし]`,複習時標在字上面,見 ruby.ts);不是假名的(羅馬字、註解)拿掉。
 */
export function ankiLines(field: string): string {
  return clean(field.replace(/\r?\n/g, ' '), '\n').split('\n')
    .map((l) => replaceFurigana(l.replace(/\s+/g, ' ').trim(), (whole, base, reading) => (KANA_READING.test(reading) ? whole : base)))
    .filter((l) => l !== '').join('\n')
}

/**
 * 拆解 Anki 的 furigana 語法(`私[わたし]は 学生[がくせい]`)。
 * 沒有任何 furigana 時 reading 回空字串。`word[sound:x.mp3]` 不算 furigana。
 */
export function splitFurigana(text: string): { base: string; reading: string } {
  let found = false
  const only = (part: 'base' | 'reading') => replaceFurigana(text, (whole, base, reading) => {
    if (reading.startsWith('sound:')) return whole
    found = true
    return part === 'base' ? base : reading
  }).trim()
  const base = only('base')
  return { base, reading: found ? only('reading') : '' }
}

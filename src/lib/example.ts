import { parseRuby, type RubyPart } from './ruby'
import { readLocal, writeLocal } from './localStore'

/**
 * 例句欄是一段可以多行的文字:日文一行、翻譯一行(也可以好幾組、可以沒有翻譯)。
 * 不拆成「例句」「翻譯」兩欄:從別處貼來的例句常常不只一句,拆欄反而要人自己搬。
 * 漢字的讀音直接寫在後面:「毎日[まいにち]」(見 ruby.ts)。
 */

/** 例句輸入框的範例(牌組頁與複習中的編輯面板共用) */
export const EXAMPLE_PLACEHOLDER = '例如 毎日日本語を勉強します。\n每天讀日文。'

// 不含「・」「ー」:中文的外國人名也會用間隔號
const KANA = /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9d]/gu
const KANJI = /[\u3400-\u4dbf\u4e00-\u9fff々]/gu
const isKanji = (ch: string | undefined) => ch !== undefined && /[\u3400-\u4dbf\u4e00-\u9fff々]/u.test(ch)

/**
 * 這一行是不是日文。中文翻譯裡不會有假名;提到文法的中文說明會夾一兩個(「は」是主題助詞),
 * 所以看比例。日文句子的假名通常佔一半以上,最少的(整串漢語名詞)也有兩成。
 */
export function isJapaneseLine(line: string): boolean {
  const kana = line.match(KANA)?.length ?? 0
  const kanji = line.match(KANJI)?.length ?? 0
  return kana > 0 && kana / (kana + kanji) >= 0.2
}

export interface ExampleLine {
  /** 不含標的讀音 */
  text: string
  ja: boolean
  /** 同一行拆成一段一段,有標讀音的帶著 ruby */
  parts: RubyPart[]
}

/** 拆成一行一行,去掉空白行;每行標好是不是日文(字形、要不要給發音鈕) */
export function exampleLines(example: string | undefined): ExampleLine[] {
  return (example ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '')
    .map((line) => {
      const parts = parseRuby(line)
      // 標了讀音的漢字當成假名看:「営業中[えいぎょうちゅう]」整行漢字也是日文
      return { text: parts.map((p) => p.text).join(''), ja: isJapaneseLine(parts.map((p) => p.ruby ?? p.text).join('')), parts }
    })
}

/**
 * 把一行切成要畫的一段一段:讀音不變,[起, 迄) 那段(這個字)標 mark。
 * 有標讀音的一段不從中間切開(讀音分不出哪幾個假名是哪個字的):碰到就整段標
 */
export function markParts(parts: readonly RubyPart[], hit: readonly [number, number] | null): (RubyPart & { mark: boolean })[] {
  const [from, to] = hit ?? [0, 0]
  const out: (RubyPart & { mark: boolean })[] = []
  let at = 0
  for (const p of parts) {
    const end = at + p.text.length
    if (p.ruby !== undefined) out.push({ ...p, mark: at < to && end > from })
    else {
      // 沒標讀音的:在這個字的頭尾切開
      const cuts = [at, ...[from, to].filter((x) => x > at && x < end), end]
      for (let i = 1; i < cuts.length; i++) {
        const text = p.text.slice(cuts[i - 1] - at, cuts[i] - at)
        if (text !== '') out.push({ text, mark: cuts[i - 1] >= from && cuts[i] <= to })
      }
    }
    at = end
  }
  return out
}

// 「例句標上假名」開關:設定頁與複習畫面共用,預設開。存在這台裝置(不同步),和「翻面自動唸讀音」一樣
const RUBY_KEY = 'example-ruby'

export const readShowRuby = (): boolean => readLocal(RUBY_KEY) !== '0'
export const writeShowRuby = (on: boolean): void => writeLocal(RUBY_KEY, on ? '1' : '0')

// 活用後的字尾:「行く」在句子裡是「行きます」「行って」。只收常見的,對不上就不標 ——
// 標錯地方比不標更讓人分心
const TAILS = [
  /^[いきぎしちにびみりえけげせてねべめれ]?(?:ませんでした|ましょう|ました|ません|ます|たくない|たかった|たい|ながら)/u,
  /^[いっんし]?(?:たり|だり|たら|だら|て|で|た|だ)/u,
  /^[わかがさたなばまらこし]?(?:なければ|なかった|なくて|ない)/u,
  /^[わかがさたなばまら]?(?:られ|れ|させ|せ)(?:ませんでした|ました|ません|ます|なかった|ない|て|た|る)/u,
  /^[えけげせてねべめれ](?:ば|る)/u,
  /^[おこごそとのぼもろよ]う/u,
  /^(?:くなかった|くない|くて|かった|ければ|く|な)/u,
]
const tailLength = (rest: string) => Math.max(0, ...TAILS.map((re) => re.exec(rest)?.[0].length ?? 0))

/** 「～さん」「いい、よい」「今日（きょう）」這類寫法,拿來找的字:去掉符號與括號,幾種寫法各自找 */
function variants(word: string): string[] {
  return word.replace(/[（(［[].*?[）)］\]]/g, '').split(/[、,，・/／;；]/)
    .map((v) => v.replace(/[～〜~\s]/g, '')).filter((v) => v !== '')
}

function* occurrences(sentence: string, part: string): Generator<number> {
  for (let i = sentence.indexOf(part); i !== -1; i = sentence.indexOf(part, i + 1)) yield i
}

function findWord(sentence: string, word: string): [number, number] | null {
  const chars = Array.from(word)
  // 整個字原封不動:先挑前後不接漢字的(「日」不要標到「日曜日」裡的),都接著才拿第一個
  const whole = [...occurrences(sentence, word)]
  const free = whole.find((i) => !isKanji(word[0]) || (!isKanji(sentence[i - 1]) && !isKanji(sentence[i + word.length])))
  if (free !== undefined) return [free, free + word.length]
  // 「静かな」「勉強する」:去掉「な」「する」剩下的本來就是一個字(静かです、勉強をする)
  const last = chars[chars.length - 1]
  const base = word.endsWith('する') ? word.slice(0, -2) : last === 'な' ? word.slice(0, -1) : ''
  // 動詞、形容詞變化過:詞幹 + 看得懂的字尾。詞幹只有一個假名(いる → い)太容易對錯,不找
  const stem = word.endsWith('する') ? base : 'うくぐすつぬぶむるい'.includes(last) ? word.slice(0, -1) : ''
  if (Array.from(stem).length >= 2 || isKanji(stem)) {
    for (const i of occurrences(sentence, stem)) {
      const tail = tailLength(sentence.slice(i + stem.length))
      if (tail > 0) return [i, i + stem.length + tail]
    }
  }
  if (base !== '') {
    const i = sentence.indexOf(base)
    if (i !== -1) return [i, i + base.length]
  }
  return whole.length > 0 ? [whole[0], whole[0] + word.length] : null
}

/**
 * 這個字在例句裡的位置 [起, 迄),找不到回 null。先找漢字的寫法,再找讀音(例句常用假名寫「ある」「わたし」)。
 */
export function markWord(sentence: string, expression: string, reading = ''): [number, number] | null {
  for (const v of variants(expression)) {
    const hit = findWord(sentence, v)
    if (hit !== null) return hit
  }
  for (const v of variants(reading)) {
    if (Array.from(v).length < 2) continue // 一個假名(手 → て)會標到助詞
    const hit = findWord(sentence, v)
    if (hit !== null) return hit
  }
  return null
}

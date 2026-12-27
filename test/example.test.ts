import { describe, it, expect } from 'vitest'
import { exampleLines, isJapaneseLine, markParts, markWord } from '../src/lib/example'

const marked = (sentence: string, expression: string, reading = '') => {
  const hit = markWord(sentence, expression, reading)
  return hit === null ? null : sentence.slice(hit[0], hit[1])
}

describe('例句分行', () => {
  it('日文一行、翻譯一行;空白行與前後空白去掉', () => {
    expect(exampleLines('毎朝パンを食べます。\r\n\n  每天早上吃麵包。 \n')).toEqual([
      { text: '毎朝パンを食べます。', ja: true, parts: [{ text: '毎朝パンを食べます。' }] },
      { text: '每天早上吃麵包。', ja: false, parts: [{ text: '每天早上吃麵包。' }] },
    ])
    expect(exampleLines('')).toEqual([])
    expect(exampleLines(undefined)).toEqual([])
  })

  it('夾一兩個假名的中文說明不算日文;漢字很多的日文句子算', () => {
    expect(isJapaneseLine('「は」是提示主題的助詞')).toBe(false)
    expect(isJapaneseLine('今年大学卒業後、東京で就職する。')).toBe(true)
    expect(isJapaneseLine('テレビ')).toBe(true)
    expect(isJapaneseLine('強尼・戴普')).toBe(false)
  })

  it('標在漢字後面的讀音拆出來,文字裡沒有;整行都是漢字、但標了讀音的也算日文', () => {
    expect(exampleLines('本[ほん]を 読[よ]む。\n看書。\n営業中[えいぎょうちゅう]')).toEqual([
      { text: '本を読む。', ja: true, parts: [{ text: '本', ruby: 'ほん' }, { text: 'を' }, { text: '読', ruby: 'よ' }, { text: 'む。' }] },
      { text: '看書。', ja: false, parts: [{ text: '看書。' }] },
      { text: '営業中', ja: true, parts: [{ text: '営業中', ruby: 'えいぎょうちゅう' }] },
    ])
  })
})

describe('例句裡標出這個字', () => {
  it('原封不動出現', () => {
    expect(marked('駅の前で待っています。', '駅', 'えき')).toBe('駅')
    expect(marked('本を読むのが好きです。', '読む', 'よむ')).toBe('読む')
  })

  it.each([
    ['学校へ行きます。', '行く', '行きます'],
    ['昨日、映画を見ました。', '見る', '見ました'],
    ['パンを食べて学校へ行く。', '食べる', '食べて'],
    ['薬を飲んだ。', '飲む', '飲んだ'],
    ['海で泳いで遊びました。', '泳ぐ', '泳いで'],
    ['友だちと話してから帰る。', '話す', '話して'],
    ['お金がないから買わない。', '買う', '買わない'],
    ['いっしょに帰りましょう。', '帰る', '帰りましょう'],
    ['もう一度言ってください。', '言う', '言って'],
    ['日本に来たことがあります。', '来る', '来た'],
    ['毎日日本語を勉強しています。', '勉強する', '勉強して'],
    ['日曜日は勉強をする。', '勉強する', '勉強'],
    ['この部屋は大きくて明るい。', '大きい', '大きくて'],
    ['昨日は寒かったです。', '寒い', '寒かった'],
    ['大きな犬がいます。', '大きい', '大きな'],
    ['ここは静かです。', '静かな', '静か'],
    ['友だちにプレゼントをあげました。', 'あげる', 'あげました'],
    ['この本は子どもでも読める。', '読む', '読める'],
    ['ゆっくり休みたいです。', '休む', '休みたい'],
  ])('活用過的也找得到:%s 裡的 %s → %s', (sentence, word, expected) => {
    expect(marked(sentence, word)).toBe(expected)
  })

  it('同一個漢字在別的詞裡先出現時,標對的那一個', () => {
    expect(marked('銀行へ行きます。', '行く', 'いく')).toBe('行きます')
    expect(markWord('銀行へ行きます。', '行く', 'いく')).toEqual([3, 7])
    expect(markWord('日曜日はいい日です。', '日', 'ひ')).toEqual([6, 7])
  })

  it('用假名寫的例句照讀音找;一個假名的讀音不找(會標到助詞)', () => {
    expect(marked('机の上に本がある。', '有る', 'ある')).toBe('ある')
    expect(marked('わたしは学生です。', '私', 'わたし')).toBe('わたし')
    expect(marked('テストをして帰る。', '手', 'て')).toBeNull()
  })

  it('單字欄的各種寫法:～、括號、兩種寫法並列', () => {
    expect(marked('田中さんは先生です。', '～さん', 'さん')).toBe('さん')
    expect(marked('今日は暑い。', '今日（きょう）')).toBe('今日')
    expect(marked('天気がよいです。', 'いい、よい')).toBe('よい')
  })

  it('找不到就不標;不會因為一個假名的詞幹亂標', () => {
    expect(marked('雨が降っています。', '猫', 'ねこ')).toBeNull()
    expect(marked('パンを買います。', 'いる', 'いる')).toBeNull()
    expect(markWord('', '猫')).toBeNull()
    expect(markWord('猫がいる。', '')).toBeNull()
  })
})

describe('標了假名的句子裡標出這個字', () => {
  // 標出來的寫成 *…*,假名寫成 {字|讀音}
  const show = (line: string, expression: string, reading = '') => {
    const { text, parts } = exampleLines(line)[0]
    return markParts(parts, markWord(text, expression, reading))
      .map((p) => { const s = p.ruby === undefined ? p.text : `{${p.text}|${p.ruby}}`; return p.mark ? `*${s}*` : s }).join('').replace(/\*\*/g, '')
  }

  it('假名和標記各標各的', () => {
    expect(show('毎朝[まいあさ]パンを 食[た]べます。', '食べる', 'たべる')).toBe('{毎朝|まいあさ}パンを*{食|た}べます*。')
    expect(show('食べ物[たべもの]を 買[か]います。', '食べ物', 'たべもの')).toBe('*{食べ物|たべもの}*を{買|か}います。')
    expect(show('わたしは 学生[がくせい]です。', '私', 'わたし')).toBe('*わたし*は{学生|がくせい}です。')
  })

  it('這個字只是標音那一段的一部分:整段標,不把讀音切開', () => {
    expect(show('日本語[にほんご]を 話[はな]す。', '日本', 'にほん')).toBe('*{日本語|にほんご}*を{話|はな}す。')
  })

  it('找不到這個字:不標,假名照樣有', () => {
    expect(show('雨[あめ]が 降[ふ]る。', '猫', 'ねこ')).toBe('{雨|あめ}が{降|ふ}る。')
  })
})

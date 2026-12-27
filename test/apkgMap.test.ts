import { describe, it, expect } from 'vitest'
import { autoMapFields, decksIn, inDeck, mapApkgNotes, notetypesIn } from '../src/lib/apkgMap'
import type { ApkgNote } from '../src/lib/apkg'

const note = (...fields: string[]): ApkgNote => ({ notetypeId: '1', fields, deck: '', progress: null })
const NO_EXAMPLE = { example: null, exampleTranslation: null }

describe('autoMapFields', () => {
  it('對應常見英文欄位名', () => {
    expect(autoMapFields(['Expression', 'Reading', 'Meaning']))
      .toEqual({ expression: 0, reading: 1, meaning: 2, accent: null, ...NO_EXAMPLE })
  })

  it('對應日文欄位名', () => {
    expect(autoMapFields(['意味', '単語', '読み']))
      .toEqual({ expression: 1, reading: 2, meaning: 0, accent: null, ...NO_EXAMPLE })
  })

  it('忽略大小寫、空白與底線', () => {
    expect(autoMapFields(['WORD', 'pitch_accent', 'English']))
      .toEqual({ expression: 0, reading: null, meaning: 2, accent: 1, ...NO_EXAMPLE })
  })

  it('台灣常見的欄位名;「日文例句」不會被當成單字', () => {
    expect(autoMapFields(['日文例句', '日文', '讀法', '中文解釋']))
      .toEqual({ expression: 1, reading: 2, meaning: 3, accent: null, example: 0, exampleTranslation: null })
  })

  it('複合欄位名以部分比對命中', () => {
    expect(autoMapFields(['Vocabulary-Kanji', 'Vocabulary-Furigana', 'Meaning (Chinese)']))
      .toEqual({ expression: 0, reading: 1, meaning: 2, accent: null, ...NO_EXAMPLE })
  })

  it('猜不到時退回位置對應:三欄以上', () => {
    expect(autoMapFields(['A', 'B', 'C']))
      .toEqual({ expression: 0, reading: 1, meaning: 2, accent: null, ...NO_EXAMPLE })
  })

  it('猜不到時退回位置對應:兩欄', () => {
    expect(autoMapFields(['A', 'B']))
      .toEqual({ expression: 0, reading: null, meaning: 1, accent: null, ...NO_EXAMPLE })
  })

  it('例句與它的翻譯:各種常見的欄位名;音檔、例句的讀音不算', () => {
    expect(autoMapFields(['単語', '読み', '意味', '例文', '例文の訳']))
      .toEqual({ expression: 0, reading: 1, meaning: 2, accent: null, example: 3, exampleTranslation: 4 })
    expect(autoMapFields(['Sentence-Audio', 'Word', 'Reading', 'Sentence-Kana', 'Sentence', 'Sentence-English', 'Word-English']))
      .toEqual({ expression: 1, reading: 2, meaning: 6, accent: null, example: 4, exampleTranslation: 5 })
    expect(autoMapFields(['Front', 'Back', 'Example'])).toEqual({ expression: 0, reading: null, meaning: 1, accent: null, example: 2, exampleTranslation: null })
  })

  it('單字另有一欄、Expression 放的是整句(Core 2000 這類牌組):單字不會變成一整句', () => {
    expect(autoMapFields([
      'Optimized-Voc-Index', 'Vocabulary-Kanji', 'Vocabulary-Furigana', 'Vocabulary-Kana', 'Vocabulary-English', 'Vocabulary-Audio',
      'Expression', 'Reading', 'Sentence-Kana', 'Sentence-English', 'Sentence-Clozed', 'Sentence-Audio',
    ])).toEqual({ expression: 1, reading: 2, meaning: 4, accent: null, example: 6, exampleTranslation: 9 })
  })

  it('只猜到單字時不硬塞讀音欄', () => {
    expect(autoMapFields(['Front', 'X', 'Y']))
      .toEqual({ expression: 0, reading: null, meaning: 2, accent: null, ...NO_EXAMPLE })
  })
})

describe('mapApkgNotes', () => {
  const mapping = { expression: 0, reading: 1, meaning: 2, accent: null, ...NO_EXAMPLE }

  it('清掉欄位裡的 HTML 與 sound 標籤', () => {
    expect(mapApkgNotes([note('<b>食べる</b>[sound:a.mp3]', 'たべる', '吃<br>食用')], mapping))
      .toEqual([{ expression: '食べる', reading: 'たべる', meaning: '吃 食用', accent: '', example: '' }])
  })

  it('沒有讀音欄時從單字欄的 furigana 拆出讀音', () => {
    const rows = mapApkgNotes([note('食[た]べる', '吃')], { expression: 0, reading: null, meaning: 1, accent: null, ...NO_EXAMPLE })
    expect(rows).toEqual([{ expression: '食べる', reading: 'たべる', meaning: '吃', accent: '', example: '' }])
  })

  it('讀音欄存在但該筆為空時,一樣用 furigana 補', () => {
    expect(mapApkgNotes([note('飲[の]む', '', '喝')], mapping))
      .toEqual([{ expression: '飲む', reading: 'のむ', meaning: '喝', accent: '', example: '' }])
  })

  it('讀音欄寫成「食[た]べる」的,只留讀音', () => {
    expect(mapApkgNotes([note('食べる', '食[た]べる', '吃')], mapping)[0].reading).toBe('たべる')
  })

  it('例句保留分行和標在漢字後面的假名,去掉標籤,翻譯接在下一行', () => {
    const m = { ...mapping, example: 3, exampleTranslation: 4 }
    expect(mapApkgNotes([
      note('学生', 'がくせい', '學生', '<div>私[わたし]は <b>学生[がくせい]</b>です。</div>[sound:a.mp3]', '我是學生。'),
      note('本', 'ほん', '書', '本を読む。<br>讀書。\n', ''),
    ], m).map((r) => r.example)).toEqual(['私[わたし]は 学生[がくせい]です。\n我是學生。', '本を読む。\n讀書。'])
  })

  it('用 <ruby> 標的讀音轉成同一種寫法;括號裡不是假名的拿掉', () => {
    const m = { ...mapping, example: 3 }
    const [a, b] = mapApkgNotes([
      note('<ruby>勉強<rp>(</rp><rt>べんきょう</rt><rp>)</rp></ruby>', '', '讀書',
        '毎日<ruby>日本語<rt>にほんご</rt></ruby>を<ruby>勉強<rt>べんきょう</rt></ruby>します。'),
      note('本[ほん]', 'ほん', '書', '本[hon]を 読[よ]む。'),
    ], m)
    expect(a).toMatchObject({ expression: '勉強', reading: 'べんきょう', example: '毎日 日本語[にほんご]を 勉強[べんきょう]します。' })
    expect(b).toMatchObject({ expression: '本', reading: 'ほん', example: '本を 読[よ]む。' })
  })

  it('單字欄沒有 furigana 時原樣保留', () => {
    expect(mapApkgNotes([note('ひらがな', '', '平假名')], mapping))
      .toEqual([{ expression: 'ひらがな', reading: '', meaning: '平假名', accent: '', example: '' }])
  })

  it('只收合法的重音值', () => {
    const m = { expression: 0, reading: 1, meaning: 2, accent: 3, ...NO_EXAMPLE }
    expect(mapApkgNotes([note('端', 'はし', '邊緣', '0'), note('橋', 'はし', '橋', 'high')], m)
      .map((r) => r.accent)).toEqual(['0', ''])
  })

  it('缺少的欄位索引不會爆,視為空字串', () => {
    expect(mapApkgNotes([note('単語')], mapping)).toEqual([])
  })

  it('單字或意思為空的列會被濾掉', () => {
    expect(mapApkgNotes([note('', 'よみ', '意思'), note('単語', 'よみ', ''), note('本', 'ほん', '書')], mapping))
      .toHaveLength(1)
  })
})

describe('檔案裡的牌組', () => {
  const inDecks = (...decks: string[]) => decks.map((deck) => ({ ...note('字'), deck }))
  const names = (...decks: string[]) => decksIn(inDecks(...decks)).map((d) => `${d.name} ${d.noteCount}`)

  it('上一層連底下的一起算;照名稱排,數字照大小', () => {
    expect(names('日文::N10', '日文::N5', '日文::N5', '日文', '英文')).toEqual(['日文 4', '日文::N5 2', '日文::N10 1', '英文 1'])
  })

  it('上一層底下只有一副、自己又沒有字:只列有字的那副', () => {
    expect(names('語言::日文::N5', '語言::日文::N5')).toEqual(['語言::日文::N5 2'])
    expect(names('語言::日文::N5', '語言::日文::N4')).toEqual(['語言::日文 2', '語言::日文::N4 1', '語言::日文::N5 1'])
    // 自己也有字的不算「選哪個都一樣」
    expect(names('日文', '日文::N5')).toEqual(['日文 2', '日文::N5 1'])
  })

  it('看不出牌組的檔案:沒有得選,選「全部」', () => {
    const notes = inDecks('', '')
    expect(decksIn(notes)).toEqual([])
    expect(notes.every((n) => inDeck(n, ''))).toBe(true)
  })

  it('選一副:底下的算,名字開頭剛好一樣的不算;看不出在哪一副的不能默默不見', () => {
    const notes = inDecks('日文', '日文::N5', '日文檢定', '英文', '')
    expect(notes.filter((n) => inDeck(n, '日文')).map((n) => n.deck)).toEqual(['日文', '日文::N5', ''])
  })

  it('層數亂寫的檔案不會卡住', () => {
    const deck = Array.from({ length: 50_000 }, (_, i) => i).join('::')
    const started = performance.now()
    expect(decksIn(inDecks(deck, deck))).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('筆記類型照這副牌組重新數,多的在前,沒用到的不列', () => {
    const types = ['a', 'b', 'c'].map((id) => ({ id, name: id, fieldNames: [] }))
    const notes = ['a', 'b', 'b'].map((notetypeId) => ({ ...note('字'), notetypeId }))
    expect(notetypesIn(types, notes).map((t) => [t.id, t.noteCount])).toEqual([['b', 2], ['a', 1]])
  })
})

describe('帶著進度', () => {
  it('有進度的跟著那一列走;沒有的不多一個欄位', () => {
    const progress = { forward: null, reverse: null, suspended: 1 as const }
    const rows = mapApkgNotes([{ ...note('犬', '狗'), progress }, note('猫', '貓')], autoMapFields(['Front', 'Back']))
    expect(rows[0].progress).toBe(progress)
    expect('progress' in rows[1]).toBe(false)
  })
})

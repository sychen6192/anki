import { describe, expect, it } from 'vitest'
import { foldText, inWord, matches, searchEntry, searchNotes } from '../src/lib/search'
import type { NoteRecord } from '../shared/types'

let id = 0
const note = (expression: string, reading = '', meaning = '', example = ''): NoteRecord => ({
  id: `n${id++}`, deck_id: 'd1', expression, reading, meaning, accent: '', example, reversed: 0, updated_at: 0, deleted: 0,
})
const find = (notes: NoteRecord[], text: string, limit = 100) => {
  const { notes: hits, total } = searchNotes(notes.map(searchEntry), foldText(text), limit)
  return { words: hits.map((n) => n.expression), total }
}

describe('foldText:找字時當成一樣的寫法', () => {
  it.each([
    ['ラーメン', 'らーめん'],
    ['ﾗｰﾒﾝ', 'らーめん'],       // 半形片假名
    ['ﾊﾞｽ', 'ばす'],            // 半形的濁點是另外一個字元
    ['か\u3099っこう', 'がっこう'], // 拆開來存的濁點(Mac 的檔名、有些匯出檔)
    ['ＪＲ', 'jr'],
    ['Ｎ５', 'n5'],
    ['〜さん', '～さん'],
  ])('%s = %s', (a, b) => {
    expect(foldText(a)).toBe(foldText(b))
  })

  it('長音、小字、濁點不同就是不同的字', () => {
    const forms = ['おばさん', 'おばーさん', 'おばあさん', 'きゃく', 'きやく', 'はし', 'ばし', 'ぱし']
    expect(new Set(forms.map(foldText)).size).toBe(forms.length)
  })

  it('漢字不動', () => {
    expect(foldText('勉強する、學習')).toBe('勉強する、學習')
  })
})

describe('在所有牌組裡找', () => {
  it('單字、讀音、意思、例句都找', () => {
    const notes = [
      note('会社', 'かいしゃ', '公司', '会社に行きます。\n去公司。'),
      note('電車', 'でんしゃ', '電車', '電車で会社に行きます。\n搭電車去公司。'),
      note('りんご', 'りんご', '蘋果'),
    ]
    expect(find(notes, 'かいしゃ').words).toEqual(['会社'])
    expect(find(notes, 'カイシャ').words).toEqual(['会社'])
    expect(find(notes, '公司').words).toEqual(['会社', '電車'])
    expect(find(notes, 'リンゴ').words).toEqual(['りんご'])
    expect(find(notes, '搭電車').words).toEqual(['電車'])
    expect(find(notes, '不存在')).toEqual({ words: [], total: 0 })
  })

  it('最像的在前:一樣的字 → 開頭 → 意思就是它 → 中間有 → 意思裡提到 → 例句裡有', () => {
    const notes = [
      note('朝', 'あさ', '早上', '朝、水を飲みます。'),
      note('水筒', 'すいとう', '裝水的瓶子'),
      note('香水', 'こうすい', '香水'),
      note('冷や', 'ひや', '水、冷酒'),
      note('傘', 'かさ', '防水的傘'),
      note('水', 'みず', '水'),
    ]
    expect(find(notes, '水').words).toEqual(['水', '水筒', '冷や', '香水', '傘', '朝'])
  })

  it('一格裡寫好幾個寫法的,其中一個一樣就算一樣', () => {
    const notes = [
      note('よい子', 'よいこ', '乖孩子'), note('いい、よい', '', '好'), note('今日（きょう）', '', '今天'),
      note('～さん', '', '先生、小姐'), note('さんぽ', '', '散步'),
    ]
    expect(find(notes, 'よい').words).toEqual(['いい、よい', 'よい子'])
    expect(find(notes, 'きょう').words).toEqual(['今日（きょう）'])
    expect(find(notes, 'さん').words).toEqual(['～さん', 'さんぽ'])
    expect(find(notes, '〜さん').words).toEqual(['～さん'])
    expect(find(notes, 'いい、よい').words).toEqual(['いい、よい'])
  })

  it('一樣像的照五十音', () => {
    const notes = [note('買う', 'かう', '買'), note('会う', 'あう', '見面'), note('追う', 'おう', '追')]
    expect(find(notes, 'う').words).toEqual(['会う', '追う', '買う'])
  })

  it('太多時只列前面幾個,但說得出總共幾個', () => {
    const notes = [...Array.from({ length: 50 }, (_, i) => note(`一${i}`, '', '')), note('一', 'いち', '一')]
    const { words, total } = find(notes, '一', 10)
    expect(words).toHaveLength(10)
    expect(words[0]).toBe('一')
    expect(total).toBe(51)
  })

  it('兩萬個字也是一下子(打字時每按一下都要找)', () => {
    const entries = Array.from({ length: 20_000 }, (_, i) =>
      searchEntry(note(`単語${i}`, `たんご${i}`, `意思 ${i}`, `これは単語${i}です。\n這是單字 ${i}。`)))
    const start = performance.now()
    expect(searchNotes(entries, foldText('單字 1999'), 100).total).toBe(11)
    expect(performance.now() - start).toBeLessThan(500)
  })
})

describe('牌組裡的搜尋用同一套', () => {
  it('只有例句裡有的,列表要另外列出那一句', () => {
    const e = searchEntry(note('会社', 'かいしゃ', '公司', '会社でコーヒーを飲みます。\n在公司喝咖啡。'))
    const q = foldText('こーひー')
    expect(matches(e, q)).toBe(true)
    expect(inWord(e, q)).toBe(false)
    expect(inWord(e, foldText('カイシャ'))).toBe(true)
  })

  it('標在漢字後面的讀音不會把句子切斷', () => {
    const e = searchEntry(note('勉強', 'べんきょう', '讀書', '毎日[まいにち] 日本語[にほんご]を 勉強[べんきょう]します。\n每天讀日文。'))
    expect(matches(e, foldText('毎日日本語を'))).toBe(true)
    expect(matches(e, foldText('每天讀'))).toBe(true)
    expect(matches(e, foldText('まいにち'))).toBe(false)
  })

  it('舊資料沒有例句欄也找得動', () => {
    const { example: _, ...old } = note('会社', 'かいしゃ', '公司')
    expect(matches(searchEntry(old), 'x')).toBe(false)
  })
})

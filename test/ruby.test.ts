import { describe, expect, it } from 'vitest'
import { parseRuby, stripRuby } from '../src/lib/ruby'

/** 寫成一行好比對:有標的寫成 {字|讀音} */
const show = (line: string) => parseRuby(line).map((p) => (p.ruby === undefined ? p.text : `{${p.text}|${p.ruby}}`)).join('')

describe('例句的漢字標假名', () => {
  it('Anki 的寫法:空格隔開,顯示時空格拿掉', () => {
    expect(show('毎日[まいにち]、 日本語[にほんご]を 勉強[べんきょう]します。')).toBe('{毎日|まいにち}、{日本語|にほんご}を{勉強|べんきょう}します。')
    expect(show(' 私[わたし]は 学生[がくせい]です')).toBe('{私|わたし}は{学生|がくせい}です')
    expect(show('大[おお]きい 食べ物[たべもの]')).toBe('{大|おお}きい{食べ物|たべもの}')
    expect(show('これは 3月[さんがつ]の 話[はなし]')).toBe('これは{3月|さんがつ}の{話|はなし}')
  })

  it('沒有空格也看得出來:緊接在前面的漢字', () => {
    expect(show('毎日日本語を勉強[べんきょう]します。')).toBe('毎日日本語を{勉強|べんきょう}します。')
    expect(show('私は学生[がくせい]です')).toBe('私は{学生|がくせい}です')
    expect(show('目の前[まえ]')).toBe('目の{前|まえ}')
  })

  it('連著假名一起標的也對得上', () => {
    expect(show('食べ物[たべもの]')).toBe('{食べ物|たべもの}')
    expect(show('何か食べ物[たべもの]をください')).toBe('何か{食べ物|たべもの}をください')
    expect(show('お金[おかね]がない')).toBe('{お金|おかね}がない')
    expect(show('お金[かね]がない')).toBe('お{金|かね}がない')
    expect(show('目の前[めのまえ]')).toBe('{目の前|めのまえ}')
    expect(show('三ヶ月[さんかげつ]')).toBe('{三ヶ月|さんかげつ}')
    expect(show('時々[ときどき]')).toBe('{時々|ときどき}')
    expect(show('父に𠮟[しか]られた')).toBe('父に{𠮟|しか}られた')
    expect(show('珈琲[コーヒー]を飲む')).toBe('{珈琲|コーヒー}を飲む')
  })

  it('不是讀音的括號原樣留著', () => {
    for (const s of ['[笑]', 'これ[1]', '沒有標的一行', '本[]', 'こんにちは[どうも]', '[かな]', 'A[B]', '', '[', '本[ほん', '本 ほん]']) {
      expect(show(s)).toBe(s)
    }
    // 前面的括號不是讀音,後面的照樣認得
    expect(show('[注] 本[ほん]')).toBe('[注]{本|ほん}')
  })

  it('空格只拿掉緊接在前面的那一個', () => {
    expect(show('わたしは にほんごの 本[ほん]を よみます')).toBe('わたしは にほんごの{本|ほん}を よみます')
    expect(show('Tom は 学生[がくせい]')).toBe('Tom は{学生|がくせい}')
  })

  it('stripRuby:每行各自處理,沒有括號的不動', () => {
    expect(stripRuby('本[ほん]を 読[よ]む。\n讀書。')).toBe('本を読む。\n讀書。')
    expect(stripRuby('本を 読む')).toBe('本を 読む')
  })

  it('很長的一行也不會卡住(匯入時少一個引號,整份檔案變成一格)', () => {
    const long = '漢'.repeat(20_000)
    const start = performance.now()
    expect(stripRuby(`${long}[かん]`)).toBe(long)
    expect(stripRuby('食べ物[たべもの]'.repeat(2500))).toBe('食べ物'.repeat(2500))
    expect(stripRuby(`${'漢か'.repeat(10_000)}[の]`)).toContain('[の]')
    // 差一個字就對上:用正規表示式比的話,要試過每一種切法才知道不行 —— 分享的牌組裡放一個這種字,打開的人就卡死了
    const almost = `${'漢か'.repeat(10)}[${'か'.repeat(20_000)}き]`
    expect(stripRuby(almost)).toBe(almost)
    expect(performance.now() - start).toBeLessThan(1500)
  })
})

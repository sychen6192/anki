import { describe, it, expect } from 'vitest'
import { DECK_TEMPLATES, TEMPLATE_GROUPS, templateDeck, templateRows } from '../src/data/templates'
import { autoMapHeaders, noteKey, parseCsv } from '../src/lib/csv'
import { isValidAccent } from '../src/lib/accent'
import { exampleLines, markParts, markWord } from '../src/lib/example'
import { pitchPattern, splitMorae } from '../src/lib/pitch'

// 範本是要「一鍵匯入」給新手的,資料品質直接砸在第一印象上:
// 筆數對、表頭認得、讀音沒殘留漢字、沒有重複、每筆都有意思和例句。
//
// csv 是動態 import 進來的,先在收集階段全部載完再展開 describe。
const loaded = await Promise.all(
  DECK_TEMPLATES.map(async (t) => ({ t, table: parseCsv(await t.loadCsv()), rows: await templateRows(t) })),
)

// 讀音容許平假名/片假名與「ー」,但不能有漢字 —— 查不到重音也唸不出來
const KANA_ONLY = /^[\u3041-\u3096\u30a1-\u30fa\u30fc]+$/u
// 中文裡的半形標點(數字、英文字母本身不管)
const HALF_WIDTH = /[,;:?!()]/
// 五十音那兩副:一張一個音,「意思」是羅馬字、「例句」是一個字;最後幾張單字卡(促音、長音)和別副一樣
const isKanaDeck = (id: string) => id === 'hiragana' || id === 'katakana'
const isKanaCard = (id: string, r: { accent: string }) => isKanaDeck(id) && r.accent === ''

describe('五十音', () => {
  // 一行一行照五十音圖排;拗音三個一組(きゃ きゅ きょ)
  const ROWS: readonly (readonly [string, string])[] = [
    ['あいうえお', 'a i u e o'], ['かきくけこ', 'ka ki ku ke ko'], ['さしすせそ', 'sa shi su se so'],
    ['たちつてと', 'ta chi tsu te to'], ['なにぬねの', 'na ni nu ne no'], ['はひふへほ', 'ha hi fu he ho'],
    ['まみむめも', 'ma mi mu me mo'], ['やゆよ', 'ya yu yo'], ['らりるれろ', 'ra ri ru re ro'], ['わをん', 'wa o n'],
    ['がぎぐげご', 'ga gi gu ge go'], ['ざじずぜぞ', 'za ji zu ze zo'], ['だぢづでど', 'da ji zu de do'],
    ['ばびぶべぼ', 'ba bi bu be bo'], ['ぱぴぷぺぽ', 'pa pi pu pe po'],
  ]
  const YOON: readonly (readonly [string, string])[] = [
    ['き', 'ky'], ['し', 'sh'], ['ち', 'ch'], ['に', 'ny'], ['ひ', 'hy'], ['み', 'my'], ['り', 'ry'],
    ['ぎ', 'gy'], ['じ', 'j'], ['び', 'by'], ['ぴ', 'py'],
  ]
  const CHART = [
    ...ROWS.flatMap(([kana, romaji]) => romaji.split(' ').map((r, i) => [kana[i], r])),
    ...YOON.flatMap(([k, r]) => [[`${k}ゃ`, `${r}a`], [`${k}ゅ`, `${r}u`], [`${k}ょ`, `${r}o`]]),
  ]
  const toKatakana = (s: string) => s.replace(/[\u3041-\u3096]/gu, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
  // 羅馬字後面可以有「（…）」的說明
  const cards = (id: string) => loaded.find(({ t }) => t.id === id)!.rows
    .filter((r) => r.accent === '').map((r) => [r.expression, r.meaning.replace(/（.*$/u, '')])

  it('平假名:清音、濁音、半濁音、拗音一個不少,照五十音圖的順序,羅馬字對得上', () => {
    expect(CHART).toHaveLength(104)
    expect(cards('hiragana')).toEqual(CHART)
  })

  it('片假名:同一套音、同樣的順序,後面接外來語才有的音', () => {
    const all = cards('katakana')
    expect(all.slice(0, 104)).toEqual(CHART.map(([k, r]) => [toKatakana(k), r]))
    expect(all.slice(104).map(([k, r]) => `${k} ${r}`)).toEqual([
      'ファ fa', 'フィ fi', 'フェ fe', 'フォ fo', 'ティ ti', 'ディ di',
      'ウィ wi', 'ウェ we', 'ウォ wo', 'シェ she', 'ジェ je', 'チェ che',
    ])
  })

  it('例字真的用到那個音,也不是同一個字用兩次', () => {
    for (const id of ['hiragana', 'katakana']) {
      const rows = loaded.find(({ t }) => t.id === id)!.rows.filter((r) => r.accent === '')
      const words = rows.map((r) => exampleLines(r.example)[0].text)
      // 整個音要在:「きや」不算「きゃ」,「きゃ」裡的「き」也不算「き」
      rows.forEach((r, i) => expect(splitMorae(words[i]), `${r.expression}:${words[i]}`).toContain(r.expression))
      expect(new Set(words).size).toBe(words.length)
    }
  })
})

describe('內建範本牌組', () => {
  it('id 與名稱(包括以前的名稱)都不重複', () => {
    expect(DECK_TEMPLATES.length).toBeGreaterThanOrEqual(10)
    expect(new Set(DECK_TEMPLATES.map((t) => t.id)).size).toBe(DECK_TEMPLATES.length)
    const names = DECK_TEMPLATES.flatMap((t) => [t.name, ...(t.formerNames ?? [])])
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(TEMPLATE_GROUPS.map((g) => g.title)).size).toBe(TEMPLATE_GROUPS.length)
  })

  // 加了好幾副的人不會同一個字背兩遍
  it('「單字+讀音」在所有範本裡都只出現一次', () => {
    const seen = new Map<string, string>()
    for (const { t, rows } of loaded) {
      for (const r of rows) {
        const k = noteKey(r.expression, r.reading)
        expect(seen.get(k), `${r.expression}(${r.reading})在「${seen.get(k)}」和「${t.name}」都有`).toBeUndefined()
        seen.set(k, t.name)
      }
    }
  })

  it('改名前加進去的牌組也認得出來;兩副都在時以現在的名稱為準', () => {
    const verbs = DECK_TEMPLATES.find((t) => t.id === 'n5-verbs')!
    const old = { id: 'old', name: 'N5 動詞 50' }, now = { id: 'now', name: 'N5 動詞' }
    expect(templateDeck(verbs, [{ id: 'x', name: '我的單字' }])).toBeUndefined()
    expect(templateDeck(verbs, [old])).toBe(old)
    expect(templateDeck(verbs, [old, now])).toBe(now)
  })

  it('檔案抓不到(離線又沒快取)時,錯誤是看得懂的中文', async () => {
    const t = { ...DECK_TEMPLATES[0], loadCsv: () => Promise.reject(new TypeError('Failed to fetch dynamically imported module')) }
    await expect(templateRows(t)).rejects.toThrow('範本資料載入失敗')
  })

  for (const { t, table, rows } of loaded) {
    describe(t.name, () => {
      it('表頭六欄都認得', () => {
        expect(autoMapHeaders(table[0])).toEqual({
          expression: 0, reading: 1, meaning: 2, accent: 3, example: 4, exampleTranslation: 5,
        })
      })

      it(`筆數與宣告一致(${t.count} 筆)`, () => {
        expect(rows.length).toBe(t.count)
      })

      // 沒引號的 csv 只要有半形逗號就會多切一欄,整列往後錯位
      it('每列剛好六欄,重音之外每格都有字,前後沒有空白', () => {
        for (const [i, row] of table.entries()) {
          expect(row, `第 ${i + 1} 列:${row.join('|')}`).toHaveLength(6)
          for (const cell of row) expect(cell, `第 ${i + 1} 列:${row.join('|')}`).toBe(cell.trim())
          expect(row.every((c, k) => k === 3 || c !== ''), `第 ${i + 1} 列有空格:${row.join('|')}`).toBe(true)
        }
      })

      it('重音畫得出來(不超過拍數);只有招呼語和五十音可以空著', () => {
        for (const r of rows) {
          if (isKanaCard(t.id, r)) { expect(splitMorae(r.reading), `${r.expression} 沒有重音`).toHaveLength(1); continue }
          if (r.accent === '') { expect(t.id, `${r.expression} 沒有重音`).toBe('greetings'); continue }
          expect(isValidAccent(r.accent), `${r.expression} ${r.accent}`).toBe(true)
          for (const n of r.accent.split(',')) {
            expect(pitchPattern(splitMorae(r.reading).length, Number(n)), `${r.expression} ${r.accent}`).not.toBeNull()
          }
        }
      })

      it('讀音是假名,沒有殘留漢字', () => {
        for (const r of rows) expect(r.reading, `${r.expression} 的讀音`).toMatch(KANA_ONLY)
      })

      it('例句一行日文、一行翻譯,句尾有標點,中文不用半形標點', () => {
        for (const r of rows) {
          const lines = exampleLines(r.example)
          expect(lines.map((l) => l.ja), r.example).toEqual([true, false])
          expect(HALF_WIDTH.test(r.meaning + r.example), `${r.meaning} ${r.example}`).toBe(false)
          if (isKanaCard(t.id, r)) { expect(lines[0].text, `${r.expression} 的例字`).toMatch(KANA_ONLY); continue }
          expect(lines[0].text, r.example).toMatch(/[。」]$/u)
          expect(lines[1].text, r.example).toMatch(/[。？」]$/u)
        }
      })

      // 翻面時要能標出這個字:標不出來多半是例句寫錯字、或根本沒用到這個字
      it('每個例句都標得出那個字', () => {
        for (const r of rows) {
          const ja = exampleLines(r.example)[0].text
          const hit = markWord(ja, r.expression, r.reading)
          expect(hit, `「${ja}」裡找不到「${r.expression}」`).not.toBeNull()
          // 標到的一定從這個字的字首開始(變化過的動詞只有字尾不同)
          expect(r.expression.startsWith(ja.slice(hit![0], hit![0] + 1)), `「${ja}」標成「${ja.slice(...hit!)}」`).toBe(true)
        }
      })

      it('例句的漢字每一個都標了讀音,標記都看得懂', () => {
        for (const r of rows) {
          const { text, parts } = exampleLines(r.example)[0]
          expect(text, r.example).not.toMatch(/[[\]\s]/u)
          expect(parts.filter((p) => p.ruby === undefined && /\p{sc=Han}/u.test(p.text)).map((p) => p.text), r.example).toEqual([])
        }
      })

      // 卡片教 四(よん),例句就不能是「四時(よじ)」:同一個字兩種唸法,學的人會搞混
      it('例句裡那個字的唸法和卡片的讀音一樣', () => {
        for (const r of rows) {
          const { text, parts } = exampleLines(r.example)[0]
          const hit = markWord(text, r.expression, r.reading)!
          const said = markParts(parts, hit).filter((p) => p.mark).map((p) => p.ruby ?? p.text).join('')
          // 變化過的(食べる → 食べます)只比不變的前半段;来る 三種唸法都算
          const same = text.slice(...hit) === r.expression ? said === r.reading || r.reading === r.expression
            : r.expression === '来る' ? /^[くきこ]/.test(said) : said.startsWith(r.reading.slice(0, -1))
          expect(same, `${r.expression}(${r.reading}):例句唸 ${said}`).toBe(true)
        }
      })

      // preview 手寫在 metadata 裡(才不用為了畫一列就把單字表拉下來),容易跟資料走鐘
      it('preview 與 csv 前三筆一致', () => {
        expect(t.preview).toBe(rows.slice(0, 3).map((r) => r.expression).join('、') + '…')
      })
    })
  }
})

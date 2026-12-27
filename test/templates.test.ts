import { describe, it, expect } from 'vitest'
import { DECK_TEMPLATES, TEMPLATE_GROUPS, templateDeck, templateRows } from '../src/data/templates'
import { autoMapHeaders, noteKey, parseCsv } from '../src/lib/csv'
import { isValidAccent } from '../src/lib/accent'
import { exampleLines, markWord } from '../src/lib/example'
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

      it('重音畫得出來(不超過拍數);只有招呼語可以空著', () => {
        for (const r of rows) {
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
          expect(lines[0].text, r.example).toMatch(/[。」]$/u)
          expect(lines[1].text, r.example).toMatch(/[。？」]$/u)
          expect(HALF_WIDTH.test(r.meaning + r.example), `${r.meaning} ${r.example}`).toBe(false)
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

      // preview 手寫在 metadata 裡(才不用為了畫一列就把單字表拉下來),容易跟資料走鐘
      it('preview 與 csv 前三筆一致', () => {
        expect(t.preview).toBe(rows.slice(0, 3).map((r) => r.expression).join('、') + '…')
      })
    })
  }
})

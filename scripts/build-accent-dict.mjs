// 用法:
//   1) curl -sL -o scripts/accents.txt \
//        https://raw.githubusercontent.com/mifunetoshiro/kanjium/master/data/source_files/raw/accents.txt
//   2) node scripts/build-accent-dict.mjs
//   產出 scripts/accent-dict.sql(gitignore)。
// 資料來源:kanjium(mifunetoshiro/kanjium,作者 Uros O.),授權是 CC BY-SA 4.0
// (https://creativecommons.org/licenses/by-sa/4.0/):商用也可以,但要標示出處,改作後的資料也要用同樣的授權提供。
// 這支腳本做的轉換(讀音轉平假名、去掉重複、拿掉詞性註記、補上 accent-supplement.tsv)算改作,出處與授權寫在 App 的「授權與資料來源」頁
// (src/pages/LicensesPage.tsx);轉換方式改了要一併更新那裡的說明。
import fs from 'node:fs'

const SRC = 'scripts/accents.txt'
const SUPPLEMENT = 'scripts/accent-supplement.tsv'
const OUT = 'scripts/accent-dict.sql'
const ROWS_PER_INSERT = 500 // 每個 INSERT 的 VALUES 列數,避免單一 statement 過大

const kataToHira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
const validPitch = (s) => /^\d+(,\d+)*$/.test(s)
// 有的列帶詞性:「(名;形動)0,(副)1」。詞性用不到,把數字照順序留下來就好 —— 以前整列丟掉,
// 查的時候退回用讀音找,「多分」就拿到同音的「他聞」的重音
const cleanPitch = (s) => [...new Set(s.replace(/\([^)]*\)/g, '').split(',').map((x) => x.trim()).filter((x) => x !== ''))].join(',')
const esc = (s) => s.replace(/'/g, "''")

const seen = new Set()
const rows = []
// 補充表放前面:同一個字先到先贏
const lines = [SUPPLEMENT, SRC].flatMap((f) => fs.readFileSync(f, 'utf8').split('\n')).filter((l) => !l.startsWith('#'))
for (const line of lines) {
  const [expression, reading, pitch] = line.split('\t')
  if (!expression || !pitch) continue
  const hira = kataToHira((reading || expression).trim())
  const p = cleanPitch(pitch)
  if (!validPitch(p)) continue
  const key = expression + ' ' + hira
  if (seen.has(key)) continue // 同 (expression, reading) 取第一筆
  seen.add(key)
  rows.push([expression, hira, p])
}

const parts = ['DELETE FROM accent_dict;']
for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
  const values = rows.slice(i, i + ROWS_PER_INSERT)
    .map(([e, r, p]) => `('${esc(e)}','${esc(r)}','${esc(p)}')`).join(',')
  parts.push(`INSERT INTO accent_dict (expression, reading, pitch) VALUES ${values};`)
}
fs.writeFileSync(OUT, parts.join('\n') + '\n')
console.log(`wrote ${rows.length} rows to ${OUT}`)

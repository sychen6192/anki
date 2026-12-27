// 把錯誤回報裡的位置對回原始碼:上線的程式是壓縮過的,紀錄裡只有「index-DKFQpLI9.js:9:12345」。
// 對照表在那一版上線的 GitHub Actions 頁面,Artifacts 裡的 sourcemaps(留 90 天),下載解壓縮後:
//   node scripts/trace.mjs <解壓縮的資料夾> index-DKFQpLI9.js:9:12345 DeckDetail-C90jsJOC.js:1:2345
import { existsSync, readFileSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { join } from 'node:path'

const [dir, ...frames] = process.argv.slice(2)
if (dir === undefined || frames.length === 0) {
  console.error('用法:node scripts/trace.mjs <放 .map 的資料夾> <檔名.js:行:欄> …')
  process.exit(1)
}

let missing = false
for (const frame of frames) {
  const [, file, line, column] = /([\w.-]+\.js):(\d+):(\d+)/.exec(frame) ?? []
  if (file === undefined) { console.log(`${frame}  看不懂,應該像 index-DKFQpLI9.js:9:12345`); continue }
  const path = join(dir, `${file}.map`)
  if (!existsSync(path)) { missing = true; console.log(`${frame}  沒有 ${file}.map`); continue }
  const at = new SourceMap(JSON.parse(readFileSync(path, 'utf8'))).findOrigin(Number(line), Number(column))
  // 對照表裡的路徑從打包後的 assets/ 算起
  console.log(at.fileName === undefined ? `${frame}  對不到` : `${at.fileName.replace(/^(?:\.\.\/)+/, '')}:${at.lineNumber}:${at.columnNumber}${at.name ? `  (${at.name})` : ''}`)
}
if (missing) {
  console.error('\n檔名每一版都不一樣:要拿出錯的那一版的對照表(回報裡的 version 有 commit 的短碼)')
  process.exit(1)
}

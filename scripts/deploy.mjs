// 手動部署:打包之後依序 列出待套 migration → 套用 → 部署,和 CI 同一個順序,任何一步失敗就停。
// - 列出那一步保持互動:沒登入或有多個帳號時,wrangler 會在這裡登入 / 選帳號並記住
// - 套用那一步關掉 stdin:wrangler 視為非互動,「繼續嗎?」自動回答 yes(和 CI 一樣)。
//   互動模式下回答 no 時 wrangler 仍回傳 0,接著就會部署出用到新欄位、資料庫卻還沒有的程式
import { DB, wrangler } from './wrangler.mjs'

const steps = [
  { args: ['d1', 'migrations', 'list', DB, '--remote'], stdin: 'inherit' },
  { args: ['d1', 'migrations', 'apply', DB, '--remote'], stdin: 'ignore' },
  { args: ['deploy'], stdin: 'inherit' },
]

for (const { args, stdin } of steps) {
  const r = wrangler(args, [stdin, 'inherit', 'inherit'])
  if (r.status !== 0) {
    console.error(`\n✗ wrangler ${args.join(' ')} 失敗,停止部署`)
    process.exit(r.status ?? 1)
  }
}

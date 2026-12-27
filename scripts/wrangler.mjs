// 呼叫專案裝的那一版 wrangler(deploy.mjs、restore-db.mjs 共用)。
// 用 Node 呼叫而不是在 package.json 寫 `< /dev/null`,Windows 的 cmd.exe 也能跑。
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export const DB = 'anki-pwa'

function wranglerBin() {
  // 測試時可以換成假的 wrangler;平常用專案裝的那一版
  if (process.env.WRANGLER_BIN) return process.env.WRANGLER_BIN
  const require = createRequire(import.meta.url)
  const pkgPath = require.resolve('wrangler/package.json')
  const bin = require(pkgPath).bin
  return join(dirname(pkgPath), typeof bin === 'string' ? bin : bin.wrangler)
}

/** stdio:'inherit' 讓它直接問人、印在畫面上;要拿輸出就把第二個設成 'pipe' */
export const wrangler = (args, stdio, env = {}) =>
  spawnSync(process.execPath, [wranglerBin(), ...args], { stdio, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, env: { ...process.env, ...env } })

// 資料庫出事時(誤刪、錯的 migration),還原到之前的某個時間(D1 Time Travel,最多 30 天內):
//   npm run db:restore -- 2026-12-01T11:00:00+08:00
// 直接用 wrangler 還原的話,有幾件事不會自己好,所以一律走這裡:
// - 裝置以為伺服器還留著它們推過的東西:記下還原的時間,裝置看到就從頭核對、把缺的補上來(src/lib/sync.ts 的 noteRestore)
// - 還原點之後「刪除雲端資料」的人,資料會跑回來;收回的分享又打得開:先記下來,還原後再刪一次
// - 資料庫的結構也會退回去:重新套 migration。要還原的原因就是它寫錯了的話不能照套,所以先說會套哪幾個
// 做到一半停掉(斷線、關掉視窗)的話,不帶時間再跑一次就接著做:進度記在 .restore-db.json,做完會刪掉。
// 分享連結是被誤刪的(不是使用者收回的)話,加 --keep-shares:照備份的留著,不再刪一次。
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { DB, wrangler as run } from './wrangler.mjs'

const STATE = '.restore-db.json'
/** 同步空間的資料表(worker/index.ts 的 SPACE_TABLES) */
const SPACE_TABLES = ['decks', 'notes', 'cards', 'review_logs', 'settings']
/** 一長串的分批:Windows 一行指令最長 32,767 個字,一句 SQL 最長 100 KB */
const BATCH = 200

/** 查出來的東西裡有每個人的同步金鑰:不讓 wrangler 另外存一份在家目錄的 logs 裡(留 30 天,失敗時還會叫人附上那個檔案) */
const wrangler = (args, stdio) => run(args, stdio, { WRANGLER_WRITE_LOGS: 'false' })

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

/** 跑一個 wrangler 指令、拿它的 JSON 輸出;失敗就停。okIf:這種失敗算「沒有」,回 null */
function json(args, okIf) {
  const r = wrangler([...args, '--json'], ['ignore', 'pipe', 'inherit'])
  if (r.status === 0) return JSON.parse(r.stdout.slice(r.stdout.search(/[[{]/)))
  if (okIf?.test(r.stdout)) return null
  return fail(`wrangler ${args.slice(0, 3).join(' ')} 失敗:\n${r.error?.message ?? r.stdout}`)
}

const execute = (sql, okIf) => json(['d1', 'execute', DB, '--remote', '--command', sql], okIf)?.flatMap((r) => r.results) ?? null
/** 要還原的原因可能就是整張表不見了:讀不到的回 null */
const readTable = (sql) => execute(sql, /no such table/)
const quote = (s) => `'${s.replaceAll("'", "''")}'`
const batches = (list) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH))
const save = (state) => writeFileSync(STATE, JSON.stringify(state), { mode: 0o600 })
const listed = (names) => names.map((n) => `\n    ${n}`).join('')

let input
/** 問一句。一行一行照順序讀,一次貼上好幾行也不會漏 */
async function ask(question) {
  input ??= createInterface({ input: process.stdin })
  input.lines ??= input[Symbol.asyncIterator]()
  process.stdout.write(question)
  const { value, done } = await input.lines.next()
  if (done) fail('沒有回答,先停在這裡')
  return value.trim()
}
async function yes(question) {
  for (;;) {
    const answer = (await ask(`${question}(y/n):`)).toLowerCase()
    if (answer === 'y' || answer === 'n') return answer === 'y'
  }
}

const args = process.argv.slice(2)
const point = args.find((a) => !a.startsWith('--'))
// PowerShell 會吃掉「npm run db:restore -- …」的「--」,npm 就把後面的選項當成自己的,放在環境變數裡
const keepShares = args.includes('--keep-shares') || process.env.npm_config_keep_shares === 'true'
const undo = (state) => `npm run db:restore -- ${state.undo} --keep-shares`
let state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : null
if (state !== null && point !== undefined) {
  fail(`上次還原到「${state.label}」還沒做完。
  接著做:npm run db:restore(不帶時間)
  不做了、要回到還原之前:刪掉 ${STATE},再跑 ${undo(state)}`)
}
if (state === null && point === undefined) fail('要還原到什麼時候?例如:npm run db:restore -- 2026-12-01T11:00:00+08:00')

// 沒登入或有多個帳號時,wrangler 會在這裡登入 / 選帳號並記住
console.log('連線到資料庫(先列出現在還沒套的 migration):')
if (wrangler(['d1', 'migrations', 'list', DB, '--remote'], 'inherit').status !== 0) fail('連不上資料庫')

/** 還原點的時間;用書籤指定的話不知道 */
let at = null
if (state === null) {
  let label = `書籤 ${point}`
  let bookmark = point
  if (!/^[0-9a-f]+(-[0-9a-f]+){3}$/.test(point)) {
    at = new Date(/^\d+$/.test(point) ? Number(point) * 1000 : point)
    if (Number.isNaN(at.getTime())) fail(`看不懂這個時間:${point}(例如 2026-12-01T11:00:00+08:00)`)
    label = `${at.toLocaleString('zh-TW', { hourCycle: 'h23' })}(${Intl.DateTimeFormat().resolvedOptions().timeZone})`
    bookmark = json(['d1', 'time-travel', 'info', DB, `--timestamp=${at.toISOString()}`]).bookmark
  }
  state = { label, bookmark, deleted: [], shares: null, migrations: [], restored: false }
}
if (keepShares) state.keepShares = true

const migrationFiles = () => readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()

if (!state.restored) {
  const files = new Set(migrationFiles())
  const applied = readTable('SELECT name, applied_at FROM d1_migrations ORDER BY id') ?? []
  // applied_at 是 UTC,寫成「2026-12-01 03:00:00」
  const later = at === null ? [] : applied.filter((m) => Date.parse(`${m.applied_at.replace(' ', 'T')}Z`) > at.getTime()).map((m) => m.name)
  const again = later.filter((name) => files.has(name))
  const missing = applied.map((m) => m.name).filter((name) => !files.has(name))

  console.log(`\n要把 ${DB} 還原到 ${state.label}。`)
  console.log('這之後寫進資料庫的都會蓋掉;裝置上還有的,下次同步會自己補回來。')
  if (again.length > 0) {
    console.log(`\n還原點之後才套的 migration,還原完會再套一次:${listed(again)}
  要是還原就是因為其中一個寫錯了,先取消,把那個檔案修好或刪掉再來,不然會再錯一次。`)
  }
  if (missing.length > 0) {
    console.log(`\n資料庫套過、這個資料夾裡卻沒有的 migration,還原完不會再套:${listed(missing)}
  不是你刻意刪掉的話,先取消,git pull 之後再來。`)
  }
  if (await ask(`\n確定的話,輸入資料庫的名稱(${DB}):`) !== DB) fail('取消了,什麼都沒改')

  // 上次停在還原的當下的話,可能其實已經還原了(只是沒收到回應),現在讀到的是還原後的:兩次看到的合起來才不會漏
  const deleted = readTable('SELECT space_hash, deleted_at FROM deleted_spaces')
  const shares = readTable('SELECT code FROM shares')?.map((r) => r.code) ?? null
  if (deleted === null) console.warn('! 讀不到 deleted_spaces:還原點之後刪除雲端資料的人,資料會跑回來')
  state.deleted = [...new Map([...state.deleted, ...(deleted ?? []).map((r) => [r.space_hash, r.deleted_at])])]
  state.shares = state.shares?.filter((code) => shares?.includes(code) ?? true) ?? shares
  state.migrations = [...new Set([...state.migrations, ...again])]
  state.restoredAt = execute('SELECT unixepoch() * 1000 AS now')[0].now
  // 想反悔時要回去的地方。同樣要記第一次的:還原過了再問,問到的是還原後的
  const first = state.undo === undefined
  state.undo ??= json(['d1', 'time-travel', 'info', DB]).bookmark
  save(state)
  const { previous_bookmark: before } = json(['d1', 'time-travel', 'restore', DB, `--bookmark=${state.bookmark}`])
  if (first) state.undo = before
  state.restored = true
  save(state)
  console.log('✓ 還原了,接著收拾')
}

// 網站一直開著:裝置越早知道還原過越好,所以這一步最先做。
// 計數器往前跳一大段(一次還原最多跨 30 天,寫不了這麼多列):還沒更新的舊版 App 只看計數器,不會漏掉之後的變更
if (!state.marked) {
  execute(`UPDATE meta SET value = value + 1000000000 WHERE key = 'seq';
    INSERT INTO meta (key, value) VALUES ('restored_at', unixepoch()) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
  state.marked = true
  save(state)
}

for (const rows of batches(state.deleted)) {
  execute(`INSERT OR IGNORE INTO deleted_spaces (space_hash, deleted_at) VALUES ${
    rows.map(([hash, when]) => `(${quote(hash)}, ${Number(when)})`).join(', ')}`)
}
// 資料庫只記得刪除過的金鑰的雜湊:把現有的空間算成雜湊來比。金鑰不印出來
const deleted = new Set(state.deleted.map(([hash]) => hash))
const spaces = [...new Set(execute(SPACE_TABLES.map((t) => `SELECT DISTINCT namespace AS space FROM ${t}`).join('; ')).map((r) => r.space))]
  .filter((space) => deleted.has(createHash('sha256').update(space).digest('hex')))
for (const space of spaces) execute(SPACE_TABLES.map((t) => `DELETE FROM ${t} WHERE namespace = ${quote(space)}`).join('; '))
console.log(`✓ 刪除過的雲端資料:再刪一次(${spaces.length} 個空間)`)

if (!state.sharesDone) {
  const kept = new Set(state.shares)
  // 還原之後才建立的不算:網站一直開著,這幾分鐘也有人在分享
  const revoked = execute(`SELECT code FROM shares WHERE created_at <= ${Number(state.restoredAt)}`).map((r) => r.code).filter((code) => !kept.has(code))
  const keep = state.keepShares || revoked.length === 0
    || state.shares === null // 整張表不見了,不會是使用者一份一份收回的
    || (kept.size === 0 && await yes(`\n還原之前一份分享都沒有,備份裡有 ${revoked.length} 份。
  是被誤刪的嗎?y 留著;n 是使用者自己收回的,再刪一次`))
  if (!keep) for (const codes of batches(revoked)) execute(`DELETE FROM shares WHERE code IN (${codes.map(quote).join(', ')})`)
  console.log(keep ? '✓ 分享:照備份的留著' : `✓ 還原前已經收回或過期的分享:再刪一次(${revoked.length} 份)`)
  state.sharesDone = true
  save(state)
} else if (keepShares) console.warn('! 收回的分享上次已經再刪過一次了,這時候加 --keep-shares 沒有用')

const have = new Set((readTable('SELECT name FROM d1_migrations') ?? []).map((r) => r.name))
const pending = migrationFiles().filter((name) => !have.has(name))
if (pending.some((name) => !state.migrations.includes(name)) && !await yes(`\n還原點之後才有的 migration,接著要套:${listed(pending)}
  要是還原就是因為其中一個寫錯了,先不要套。現在套嗎?`)) {
  fail('資料庫已經還原,還沒套 migration(現在的 App 可能會同步失敗)。\n  把寫錯的檔案修好或刪掉,再跑一次 npm run db:restore 接著做')
}
if (wrangler(['d1', 'migrations', 'apply', DB, '--remote'], ['ignore', 'inherit', 'inherit']).status !== 0) {
  fail('套用 migration 失敗。資料庫已經還原,修好之後再跑一次 npm run db:restore 接著做')
}

rmSync(STATE)
console.log(`
✓ 還原好了。裝置下次同步會從頭核對,把還原點之後的補上來;沒有任何一台還留著的才真的不見。
  還原點之後建立的分享連結失效了,要重新分享。
  修好或刪掉了寫錯的 migration 的話,記得推到 main:不然下次部署會照舊的再套一次。
  想反悔、回到還原之前:${undo(state)}`)
input?.close()

// 假的 wrangler:只認得 scripts/restore-db.mjs 用到的指令,資料庫是 FAKE_D1 那個 SQLite 檔。
// 還原到以前的書籤就是換成 FAKE_D1.then 那一份;被換掉的照書籤的名字留著,還原到那個書籤就換回來。
// 每個指令記一行到 FAKE_D1.log;FAKE_FAIL 是要失敗的那一步('migrations'、'restore':還原了但沒收到回應)
import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const file = process.env.FAKE_D1
const args = process.argv.slice(2)
const command = args.slice(0, 3).join(' ').replace('d1 ', '').replace(' anki-pwa', '')
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const failing = process.env.FAKE_FAIL
const print = (value) => {
  const text = `\n${JSON.stringify(value, null, 2)}`
  console.log(text)
  // 真的 wrangler 會把印出來的東西另外存一份在家目錄的 logs 裡,留 30 天
  if (process.env.WRANGLER_WRITE_LOGS !== 'false') appendFileSync(`${file}.debug.log`, text)
}
const refuse = (text) => { print({ error: { text } }); process.exit(1) }

appendFileSync(`${file}.log`, `${command} ${option('bookmark') ?? option('timestamp') ?? ''}`.trim() + '\n')
// Windows 一行指令最長這麼多,超過就跑不起來
if (process.argv.join(' ').length > 32_767) refuse('spawnSync node ENAMETOOLONG')

const CURRENT = `${file}.current`
const current = existsSync(CURRENT) ? readFileSync(CURRENT, 'utf8') : '00000009-00000002-00000003-bbbb'
const past = '00000001-00000002-00000003-aaaa'

if (command === 'time-travel info') print({ bookmark: option('timestamp') === undefined ? current : past })
else if (command === 'time-travel restore') {
  copyFileSync(file, `${file}.${current}`)
  copyFileSync(option('bookmark') === past ? `${file}.then` : `${file}.${option('bookmark')}`, file)
  writeFileSync(CURRENT, current.replace(/^[0-9a-f]+/, (n) => (parseInt(n, 16) + 1).toString(16).padStart(8, '0')))
  if (failing === 'restore') refuse('fetch failed')
  print({ bookmark: option('bookmark'), previous_bookmark: current, message: 'ok' })
} else {
  const db = new DatabaseSync(file)
  if (command === 'migrations apply') {
    if (failing === 'migrations') process.exit(1)
    migrate(db)
  } else if (command === 'execute') {
    // 引號裡的分號不是一句的結尾
    const statements = args[args.indexOf('--command') + 1].match(/(?:'[^']*'|[^;'])+/g).filter((s) => s.trim() !== '')
    try {
      print(statements.map((sql) => ({ results: db.prepare(sql).all(), success: true })))
    } catch (e) {
      refuse(`${e.message}: SQLITE_ERROR`)
    }
  }
  db.close()
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)')
  const done = new Set(db.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name))
  for (const name of readdirSync('migrations').sort()) {
    if (done.has(name)) continue
    db.exec(readFileSync(join('migrations', name), 'utf8'))
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name)
  }
}

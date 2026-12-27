// 假的 wrangler:只認得 scripts/restore-db.mjs 用到的指令,資料庫是 FAKE_D1 那個 SQLite 檔,「還原」就是換成 FAKE_D1.then 那一份。
// 每個指令記一行到 FAKE_D1.log;FAKE_FAIL 是要失敗的那一步('migrations'、'restore':還原了但沒收到回應)
import { appendFileSync, copyFileSync, readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const file = process.env.FAKE_D1
const args = process.argv.slice(2)
const command = args.slice(0, 3).join(' ').replace('d1 ', '').replace(' anki-pwa', '')
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const print = (value) => console.log(`\n${JSON.stringify(value, null, 2)}`)
const refuse = (text) => { print({ error: { text } }); process.exit(1) }
const failing = process.env.FAKE_FAIL

appendFileSync(`${file}.log`, `${command} ${option('bookmark') ?? option('timestamp') ?? ''}`.trim() + '\n')

if (command === 'time-travel info') print({ bookmark: '00000001-00000002-00000003-aaaa' })
else if (command === 'time-travel restore') {
  copyFileSync(`${file}.then`, file)
  if (failing === 'restore') refuse('fetch failed')
  print({ bookmark: option('bookmark'), previous_bookmark: '00000009-00000002-00000003-bbbb', message: 'ok' })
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
  db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT UNIQUE)')
  const done = new Set(db.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name))
  const dir = new URL('../migrations/', import.meta.url)
  for (const name of readdirSync(dir).sort()) {
    if (done.has(name)) continue
    db.exec(readFileSync(new URL(name, dir), 'utf8'))
    db.prepare('INSERT INTO d1_migrations VALUES (?)').run(name)
  }
}

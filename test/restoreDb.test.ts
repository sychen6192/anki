import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const MINE = 'aaaa-bbbb-cccc'
/** 舊版自訂的金鑰什麼字都可能有 */
const GONE = "it's; mine"
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const POINT = '2026-12-01T11:00:00+08:00'
/** 假的 wrangler 裡,備份那時候的書籤 */
const BOOKMARK = '00000001-00000002-00000003-aaaa'

let dir: string
let file: string
const open = (path = file) => new DatabaseSync(path)
const run = (sql: string, path?: string) => { const db = open(path); try { db.exec(sql) } finally { db.close() } }
const column = (sql: string, path?: string) => {
  const db = open(path)
  try { return db.prepare(sql).all().map((r) => Object.values(r)[0]) } finally { db.close() }
}

const migrate = () => spawnSync(process.execPath, [join(__dirname, 'fakeWrangler.mjs'), 'd1', 'migrations', 'apply', 'anki-pwa'], {
  cwd: dir, encoding: 'utf8', env: { ...process.env, FAKE_D1: file, WRANGLER_WRITE_LOGS: 'false' },
})
/** answers:畫面上每問一句回答一行 */
function restore(args: string[], answers = ['anki-pwa'], env = {}) {
  writeFileSync(`${file}.log`, '')
  const r = spawnSync(process.execPath, [join(root, 'scripts/restore-db.mjs'), ...args], {
    cwd: dir, encoding: 'utf8', input: answers.map((a) => `${a}\n`).join(''),
    env: { ...process.env, WRANGLER_BIN: join(__dirname, 'fakeWrangler.mjs'), FAKE_D1: file, ...env },
  })
  return { ...r, output: r.stdout + r.stderr, log: readFileSync(`${file}.log`, 'utf8').trim().split('\n') }
}
/** 最後印的「想反悔」那個指令的參數 */
const undoArgs = (output: string) => /db:restore -- (\S+ --keep-shares)/.exec(output)![1].split(' ')

/** 備份那時候:兩個空間、兩份分享,還沒套 0012。之後:一個空間刪除雲端資料、一份分享收回、另外新增了東西 */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'restore-'))
  file = join(dir, 'd1.sqlite')
  cpSync(join(root, 'migrations'), join(dir, 'migrations'), { recursive: true })
  migrate()
  run("UPDATE d1_migrations SET applied_at = iif(name LIKE '0012%', '2026-12-10 00:00:00', '2026-06-01 00:00:00')")
  const db = open()
  const deck = db.prepare('INSERT INTO decks (id, name, new_per_day, updated_at, deleted, server_seq, namespace) VALUES (?, ?, 20, 1, 0, ?, ?)')
  const share = db.prepare("INSERT INTO shares (code, name, payload, created_at) VALUES (?, 'x', '[]', 1)")
  deck.run('d1', '我的', 1, MINE); deck.run('d2', '別人的', 2, GONE)
  db.prepare("INSERT INTO settings (id, value, updated_at, deleted, server_seq, namespace) VALUES ('x:fsrs', '{}', 1, 0, 3, ?)").run(GONE)
  share.run('kept'); share.run('revoked')
  db.exec("UPDATE meta SET value = 3 WHERE key = 'seq'")
  db.close()
  copyFileSync(file, `${file}.then`)
  run("DROP TABLE reminders; DROP TABLE push_keys; DELETE FROM d1_migrations WHERE name LIKE '0012%'", `${file}.then`)

  const now = open()
  now.prepare('DELETE FROM decks WHERE namespace = ?').run(GONE)
  now.prepare('DELETE FROM settings WHERE namespace = ?').run(GONE)
  now.prepare('INSERT INTO deleted_spaces VALUES (?, 5)').run(hash(GONE))
  now.exec("DELETE FROM shares WHERE code = 'revoked'; INSERT INTO shares (code, name, payload, created_at) VALUES ('new', 'x', '[]', 2)")
  now.exec("UPDATE decks SET name = '壞掉了'; UPDATE meta SET value = 9 WHERE key = 'seq'")
  now.close()
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** 還原好了:資料是備份的,刪除過、收回過的沒有跟著回來,裝置看得出來還原過 */
function expectRestored(shares = ['kept']) {
  expect(column('SELECT name FROM decks')).toEqual(['我的'])
  expect(column('SELECT id FROM settings')).toEqual([])
  expect(column('SELECT space_hash FROM deleted_spaces')).toEqual([hash(GONE)])
  expect(column('SELECT code FROM shares').sort()).toEqual(shares)
  expect(column("SELECT value FROM meta WHERE key = 'seq'")).toEqual([1_000_000_003])
  expect(Number(column("SELECT value FROM meta WHERE key = 'restored_at'")[0])).toBeGreaterThan(Date.now() / 1000 - 60)
  expect(column('SELECT COUNT(*) FROM reminders')).toEqual([0]) // 結構也補回最新的
  expect(existsSync(join(dir, '.restore-db.json'))).toBe(false)
}

describe('還原資料庫(scripts/restore-db.mjs)', { timeout: 30_000 }, () => {
  it('還原到指定的時間:結構補到最新,之後刪除的雲端資料、收回的分享不會跟著回來', () => {
    const r = restore([POINT])
    expect(r.output).toContain('還原好了')
    expect(r.status).toBe(0)
    expect(r.log).toContain('time-travel info 2026-12-01T03:00:00.000Z')
    expect(r.log).toContain(`time-travel restore ${BOOKMARK}`)
    expectRestored()
  })

  it('金鑰不印出來,也不留在 wrangler 的紀錄檔裡', () => {
    const r = restore([POINT])
    expect(r.output).not.toContain(GONE)
    expect(r.output).not.toContain(MINE)
    expect(existsSync(`${file}.debug.log`)).toBe(false)
  })

  it('沒有確認、時間看不懂:什麼都不改', () => {
    expect(restore([POINT], ['y'])).toMatchObject({ status: 1, log: expect.not.arrayContaining([expect.stringContaining('restore')]) })
    expect(restore([POINT], [])).toMatchObject({ status: 1, log: expect.not.arrayContaining([expect.stringContaining('restore')]) })
    expect(restore(['昨天'])).toMatchObject({ status: 1, output: expect.stringContaining('看不懂這個時間') })
    expect(column('SELECT name FROM decks')).toEqual(['壞掉了'])
    expect(existsSync(join(dir, '.restore-db.json'))).toBe(false)
  })

  it.each(['migrations', 'restore'])('做到一半停掉(%s),再跑一次就接著做完,刪除過的一樣不會回來', (step) => {
    expect(restore([POINT], undefined, { FAKE_FAIL: step }).status).toBe(1)
    expect(column("SELECT name FROM decks WHERE id = 'd1'")).toEqual(['我的'])
    expect(restore(['2026-11-01'])).toMatchObject({ status: 1, output: expect.stringContaining('還沒做完') })
    const second = restore([])
    expect(second.output).toContain('還原好了')
    expect(second.log.some((l) => l.startsWith('time-travel restore'))).toBe(step === 'restore')
    expectRestored()
  })

  it('想反悔:印出來的指令回到還原之前,還原之前有的分享都在', () => {
    // 還原了、但沒收到回應:再跑一次會再還原一次,要回到的還是第一次之前
    restore([POINT], undefined, { FAKE_FAIL: 'restore' })
    expect(restore(undoArgs(restore([]).output)).output).toContain('還原好了')
    expect(column('SELECT name FROM decks')).toEqual(['壞掉了'])
    expect(column('SELECT code FROM shares').sort()).toEqual(['kept', 'new'])
  })

  it('做到一半不想做了:照訊息說的做,也回得到還原之前', () => {
    restore([POINT], undefined, { FAKE_FAIL: 'migrations' })
    const { output } = restore([POINT])
    rmSync(join(dir, '.restore-db.json'))
    expect(restore(undoArgs(output)).output).toContain('還原好了')
    expect(column('SELECT name FROM decks')).toEqual(['壞掉了'])
    expect(column('SELECT code FROM shares').sort()).toEqual(['kept', 'new'])
  })

  it('刪除過雲端資料的人很多:一行指令不會長到 Windows 跑不動', () => {
    const now = open()
    const add = now.prepare('INSERT INTO deleted_spaces VALUES (?, 5)')
    now.exec('BEGIN')
    for (let i = 0; i < 1000; i++) add.run(hash(`k${i}`))
    now.exec('COMMIT')
    now.close()
    expect(restore([POINT]).output).toContain('還原好了')
    expect(column('SELECT COUNT(*) FROM deleted_spaces')).toEqual([1001])
  })
})

describe('還原是因為 migration 寫錯了', { timeout: 30_000 }, () => {
  const bad = () => join(dir, 'migrations', '0099_bad.sql')
  beforeEach(() => {
    writeFileSync(bad(), "UPDATE decks SET name = '';")
    migrate()
    expect(column('SELECT name FROM decks')).toEqual([''])
  })

  it('還原之前就說會再套一次哪幾個;取消就什麼都沒改', () => {
    const r = restore([POINT], ['n'])
    expect(r.output).toContain('0099_bad.sql')
    expect(r.output).toContain('0012_reminders.sql')
    expect(r.output).not.toContain('0011')
    expect(column('SELECT name FROM decks')).toEqual([''])
    // 拿掉寫錯的那個再還原
    rmSync(bad())
    expect(restore([POINT]).output).toContain('還原好了')
    expectRestored()
  })

  it('用書籤還原、事先不知道會套哪幾個:套之前先問,不套就停下來,修好再接著做', () => {
    const r = restore([BOOKMARK], ['anki-pwa', 'n'])
    expect(r.status).toBe(1)
    expect(r.output).toContain('0099_bad.sql')
    // 其他的都做完了,只差 migration
    expect(column('SELECT name FROM decks')).toEqual(['我的'])
    expect(column('SELECT code FROM shares')).toEqual(['kept'])
    writeFileSync(bad(), 'UPDATE decks SET new_per_day = 15;')
    expect(restore([], ['y']).output).toContain('還原好了')
    expectRestored()
    expect(column('SELECT new_per_day FROM decks')).toEqual([15])
  })
})

describe('分享連結:收回的再刪一次,誤刪的留著', { timeout: 30_000 }, () => {
  it.each([
    ['整張表不見了', 'DROP TABLE shares', [], []],
    ['少了一部分,加上 --keep-shares', '', ['--keep-shares'], []],
    ['一份都沒有,回答是誤刪的', 'DELETE FROM shares', [], ['y']],
  ])('留著:%s', (_, sql, flags, answers) => {
    run(sql)
    expect(restore([BOOKMARK, ...flags], ['anki-pwa', ...answers, 'y']).output).toContain('還原好了')
    expectRestored(['kept', 'revoked'])
  })

  // PowerShell 會吃掉「--」,npm 就把 --keep-shares 當成自己的設定,放在環境變數裡
  it('留著:--keep-shares 被 npm 拿走了', () => {
    expect(restore([BOOKMARK], ['anki-pwa', 'y'], { npm_config_keep_shares: 'true' }).output).toContain('還原好了')
    expectRestored(['kept', 'revoked'])
  })

  it('一份都沒有,回答是收回的:備份裡的再刪一次', () => {
    run('DELETE FROM shares')
    expect(restore([POINT], ['anki-pwa', 'n']).output).toContain('還原好了')
    expectRestored([])
  })

  it('還原之後才建立的不會一起刪掉', () => {
    restore([POINT], undefined, { FAKE_FAIL: 'migrations' })
    run(`INSERT INTO shares (code, name, payload, created_at) VALUES ('fresh', 'x', '[]', ${Date.now() + 60_000})`)
    expect(restore([]).output).toContain('還原好了')
    expectRestored(['fresh', 'kept'])
  })
})

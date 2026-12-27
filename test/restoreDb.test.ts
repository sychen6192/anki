import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const MINE = 'aaaa-bbbb-cccc'
/** 舊版自訂的金鑰什麼字都可能有 */
const GONE = "it's; mine"
const hash = (s: string) => createHash('sha256').update(s).digest('hex')

let dir: string
let file: string
const open = (path = file) => new DatabaseSync(path)
const column = (sql: string, path?: string) => {
  const db = open(path)
  try { return db.prepare(sql).all().map((r) => Object.values(r)[0]) } finally { db.close() }
}

const fake = (args: string[], env = {}) => spawnSync(process.execPath, [join(__dirname, 'fakeWrangler.mjs'), ...args], {
  cwd: dir, encoding: 'utf8', env: { ...process.env, FAKE_D1: file, ...env },
})
function restore(args: string[], answer = 'anki-pwa', env = {}) {
  writeFileSync(`${file}.log`, '')
  const r = spawnSync(process.execPath, [join(root, 'scripts/restore-db.mjs'), ...args], {
    cwd: dir, encoding: 'utf8', input: `${answer}\n`,
    env: { ...process.env, WRANGLER_BIN: join(__dirname, 'fakeWrangler.mjs'), FAKE_D1: file, ...env },
  })
  return { ...r, output: r.stdout + r.stderr, log: readFileSync(`${file}.log`, 'utf8').trim().split('\n') }
}

/** 備份那時候:兩個空間、兩份分享,還沒套最後一個 migration。之後:一個空間刪除雲端資料、一份分享收回、另外新增了東西 */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'restore-'))
  file = join(dir, 'd1.sqlite')
  fake(['d1', 'migrations', 'apply', 'anki-pwa'])
  const db = open()
  const deck = db.prepare('INSERT INTO decks (id, name, new_per_day, updated_at, deleted, server_seq, namespace) VALUES (?, ?, 20, 1, 0, ?, ?)')
  const share = db.prepare("INSERT INTO shares (code, name, payload, created_at) VALUES (?, 'x', '[]', 1)")
  deck.run('d1', '我的', 1, MINE); deck.run('d2', '別人的', 2, GONE)
  db.prepare("INSERT INTO settings (id, value, updated_at, deleted, server_seq, namespace) VALUES ('x:fsrs', '{}', 1, 0, 3, ?)").run(GONE)
  share.run('kept'); share.run('revoked')
  db.exec("UPDATE meta SET value = 3 WHERE key = 'seq'")
  db.close()
  copyFileSync(file, `${file}.then`)
  const then = open(`${file}.then`)
  then.exec("DROP TABLE reminders; DROP TABLE push_keys; DELETE FROM d1_migrations WHERE name LIKE '0012%'")
  then.close()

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
function expectRestored() {
  expect(column('SELECT name FROM decks')).toEqual(['我的'])
  expect(column('SELECT id FROM settings')).toEqual([])
  expect(column('SELECT space_hash FROM deleted_spaces')).toEqual([hash(GONE)])
  expect(column('SELECT code FROM shares')).toEqual(['kept'])
  expect(column("SELECT value FROM meta WHERE key = 'seq'")).toEqual([1_000_000_003])
  expect(Number(column("SELECT value FROM meta WHERE key = 'restored_at'")[0])).toBeGreaterThan(Date.now() / 1000 - 60)
  expect(column('SELECT COUNT(*) FROM reminders')).toEqual([0]) // 結構也補回最新的
  expect(existsSync(join(dir, '.restore-db.json'))).toBe(false)
}

describe('還原資料庫(scripts/restore-db.mjs)', { timeout: 30_000 }, () => {
  it('還原到指定的時間:結構補到最新,之後刪除的雲端資料、收回的分享不會跟著回來,金鑰不印出來', () => {
    const r = restore(['2026-12-01T11:00:00+08:00'])
    expect(r.output).toContain('還原好了')
    expect(r.status).toBe(0)
    expect(r.log).toContain('time-travel info 2026-12-01T03:00:00.000Z')
    expect(r.log).toContain('time-travel restore 00000001-00000002-00000003-aaaa')
    expectRestored()
    expect(r.output).not.toContain(GONE)
    expect(r.output).not.toContain(MINE)
    expect(r.output).toContain('npm run db:restore -- 00000009-00000002-00000003-bbbb') // 想反悔的指令
  })

  it('沒有確認、時間看不懂:什麼都不改', () => {
    expect(restore(['2026-12-01T11:00:00+08:00'], 'y')).toMatchObject({ status: 1, log: expect.not.arrayContaining([expect.stringContaining('restore')]) })
    expect(restore(['昨天'])).toMatchObject({ status: 1, output: expect.stringContaining('看不懂這個時間') })
    expect(column('SELECT name FROM decks')).toEqual(['壞掉了'])
    expect(existsSync(join(dir, '.restore-db.json'))).toBe(false)
  })

  it.each(['migrations', 'restore'])('做到一半停掉(%s),再跑一次就接著做完,刪除過的一樣不會回來', (step) => {
    const first = restore(['2026-12-01T11:00:00+08:00'], 'anki-pwa', { FAKE_FAIL: step })
    expect(first.status).toBe(1)
    expect(column('SELECT name FROM decks').sort()).toEqual(['別人的', '我的'])
    expect(restore(['2026-11-01'])).toMatchObject({ status: 1, output: expect.stringContaining('還沒做完') })
    const second = restore([])
    expect(second.output).toContain('還原好了')
    expect(second.log.some((l) => l.startsWith('time-travel restore'))).toBe(step === 'restore')
    expectRestored()
  })

  it.each([
    ['整張表空了', 'DELETE FROM shares', []],
    ['整張表不見了', 'DROP TABLE shares', []],
    ['少了一部分,加上 --keep-shares', '', ['--keep-shares']],
  ])('分享是被誤刪的(%s):照備份的留著', (_, sql, flags) => {
    const now = open()
    now.exec(sql)
    now.close()
    expect(restore(['00000001-00000002-00000003-aaaa', ...flags]).output).toContain('還原好了')
    expect(column('SELECT code FROM shares').sort()).toEqual(['kept', 'revoked'])
  })
})

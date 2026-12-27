import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import app from './index'
import { cleanup } from './cleanup'

const SPACE = 'aaaa-bbbb-cccc'
const DAY = 86400_000
const now = Date.now()

const deck = (id: string, over: object = {}) => ({ id, name: `牌組${id}`, new_per_day: 20, updated_at: now, deleted: 0, ...over })
const note = (id: string, over: object = {}) => ({
  id, deck_id: 'live', expression: '猫', reading: 'ねこ', meaning: '貓', accent: '1', example: '猫がいる。', reversed: 0, updated_at: now, deleted: 0, ...over,
})
const push = (body: object) => app.request('/api/sync', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-space': SPACE }, body: JSON.stringify(body),
}, env)
const pull = async () => (await app.request('/api/sync?since=0', { headers: { 'x-sync-space': SPACE } }, env))
  .json<{ decks: Record<string, unknown>[]; notes: Record<string, unknown>[] }>()

beforeEach(async () => {
  for (const t of ['decks', 'notes', 'shares']) await env.DB.prepare(`DELETE FROM ${t}`).run()
})

describe('每天的清理', () => {
  it('刪除超過 30 天的牌組與字清掉文字內容,刪除標記和時間照舊;其他的不動', async () => {
    const old = { deleted: 1, updated_at: now - 31 * DAY }
    const recent = { deleted: 1, updated_at: now - 29 * DAY }
    const whole = { deleted: 2, updated_at: now - 31 * DAY } // 整副刪掉的牌組,和跟著它刪的字
    await push({
      decks: [deck('live', { updated_at: now - 90 * DAY }), deck('old', old), deck('recent', recent), deck('whole', whole)],
      notes: [note('alive', { updated_at: now - 90 * DAY }), note('n-old', old), note('n-recent', recent), note('n-whole', whole)],
    })
    const before = await pull()
    await cleanup(env.DB, now)
    const after = await pull()
    const byId = (rows: Record<string, unknown>[], id: string) => rows.find((r) => r.id === id)!
    for (const id of ['old', 'whole']) expect(byId(after.decks, id)).toEqual({ ...byId(before.decks, id), name: '' })
    for (const id of ['n-old', 'n-whole']) {
      expect(byId(after.notes, id)).toEqual({
        ...byId(before.notes, id), expression: '', reading: '', meaning: '', accent: '', example: '',
      })
    }
    for (const id of ['live', 'recent']) expect(byId(after.decks, id)).toEqual(byId(before.decks, id))
    for (const id of ['alive', 'n-recent']) expect(byId(after.notes, id)).toEqual(byId(before.notes, id))
  })

  it('清掉之後,別台帶著比較新的時間復原,內容照樣回得來', async () => {
    await push({ decks: [deck('live')], notes: [note('n', { deleted: 1, updated_at: now - 31 * DAY })] })
    await cleanup(env.DB, now)
    await push({ notes: [note('n', { updated_at: now })] })
    expect((await pull()).notes[0]).toMatchObject({ deleted: 0, expression: '猫' })
  })

  it('牌組、字、分享都用索引找,不掃整張表', async () => {
    // 記下真的跑的那幾句:條件和索引的對不上,資料庫就不會用
    const ran: string[] = []
    const db = { prepare: (sql: string) => { ran.push(sql); return env.DB.prepare(sql) }, batch: env.DB.batch.bind(env.DB) }
    await cleanup(db as unknown as D1Database, now)
    for (const [table, index] of [['decks', 'idx_decks_trash'], ['notes', 'idx_notes_trash'], ['shares', 'idx_shares_created']]) {
      const sql = ran.find((s) => new RegExp(`^(UPDATE|DELETE FROM) ${table} `).test(s))!
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(now).all<{ detail: string }>()
      expect(plan.results.map((r) => r.detail).join('\n'), sql).toContain(index)
    }
  })

  it('排程觸發時會跑:過期的分享刪掉', async () => {
    await env.DB.prepare('INSERT INTO shares (code, name, payload, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
      .bind('gone', 'n', '[]', now - 181 * DAY, 'kept', 'n', '[]', now - 179 * DAY).run()
    const ctx = createExecutionContext()
    await app.scheduled(createScheduledController({ cron: '41 18 * * *' }), env, ctx)
    await waitOnExecutionContext(ctx)
    const left = await env.DB.prepare('SELECT code FROM shares').all<{ code: string }>()
    expect(left.results).toEqual([{ code: 'kept' }])
  })
})

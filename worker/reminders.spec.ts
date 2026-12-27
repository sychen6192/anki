import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import app from './index'
import { cleanup } from './cleanup'
import { nextReminder, sendReminders } from './reminders'

const DAY = 86400_000
const TPE = 'Asia/Taipei'
const at = (iso: string) => new Date(iso).getTime()
/** 台灣時間 2026-07-20 20:00 */
const EIGHT_PM = at('2026-07-20T12:00:00Z')
const google = (id: string) => `https://fcm.googleapis.com/fcm/send/${id}`

const call = (method: string, body?: unknown, headers: Record<string, string> = {}) => app.request('https://cards.example/api/reminder', {
  method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}, env)
const rows = async () => (await env.DB.prepare('SELECT endpoint, time, tz, next_at, updated_at FROM reminders ORDER BY endpoint')
  .all<{ endpoint: string; time: string; tz: string; next_at: number; updated_at: number }>()).results
const add = (endpoint: string, next_at: number, time = '20:00', updated_at = next_at) =>
  env.DB.prepare('INSERT INTO reminders (endpoint, time, tz, next_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(endpoint, time, TPE, next_at, updated_at).run()

interface Sent { url: string; init: RequestInit }
/** 假的推播服務:照位址的結尾決定回什麼 */
function pushService() {
  const sent: Sent[] = []
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({ url, init })
    if (url.endsWith('offline')) throw new TypeError('fetch failed')
    const status = Number(/-(\d{3})$/.exec(url)?.[1] ?? 201)
    return new Response(status === 201 ? null : '{"reason":"test"}', { status })
  }) as unknown as typeof fetch
  return { sent, fetchFn }
}

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('DELETE FROM reminders'), env.DB.prepare('DELETE FROM push_keys')])
})
afterEach(() => { vi.restoreAllMocks() })

describe('下一次提醒的時間', () => {
  it('今天還沒到就是今天,到了就是明天', () => {
    expect(nextReminder('20:00', TPE, EIGHT_PM - 1)).toBe(EIGHT_PM)
    expect(nextReminder('20:00', TPE, EIGHT_PM)).toBe(EIGHT_PM + DAY)
    // 台灣的清晨,UTC 還是前一天
    expect(nextReminder('07:30', TPE, at('2026-07-19T23:00:00Z'))).toBe(at('2026-07-19T23:30:00Z'))
    expect(nextReminder('00:05', TPE, at('2026-07-20T15:59:00Z'))).toBe(at('2026-07-20T16:05:00Z'))
  })

  it('換日光節約時間前後都是當地的同一個時間', () => {
    const NY = 'America/New_York'
    // 2026-03-08 開始(EST → EDT)、2026-11-01 結束
    expect(nextReminder('20:00', NY, at('2026-03-07T12:00:00Z'))).toBe(at('2026-03-08T01:00:00Z'))
    expect(nextReminder('20:00', NY, at('2026-03-08T01:00:00Z'))).toBe(at('2026-03-09T00:00:00Z'))
    expect(nextReminder('20:00', NY, at('2026-11-01T00:00:00Z'))).toBe(at('2026-11-02T01:00:00Z'))
    // 那天沒有 02:30:往後找也找得到一個時間,而且一天只有一次
    const gap = nextReminder('02:30', NY, at('2026-03-08T05:00:00Z'))
    expect(Math.abs(gap - at('2026-03-08T07:00:00Z'))).toBeLessThanOrEqual(3600_000)
    expect(nextReminder('02:30', NY, gap)).toBe(at('2026-03-09T06:30:00Z'))
  })
})

describe('設定提醒', () => {
  it('存下時間、時區和下一次;再送一次是更新,關掉就刪除', async () => {
    const key = (await (await call('GET')).json<{ key: string }>()).key
    expect(key).toMatch(/^[\w-]{87}$/)
    const before = Date.now()
    const res = await call('PUT', { endpoint: google('a'), time: '20:00', tz: TPE })
    expect(await res.json()).toEqual({ ok: true, key })
    const [r] = await rows()
    expect(r).toMatchObject({ endpoint: google('a'), time: '20:00', tz: TPE, next_at: nextReminder('20:00', TPE, before) })
    await call('PUT', { endpoint: google('a'), time: '07:15', tz: 'Asia/Tokyo' })
    expect(await rows()).toMatchObject([{ time: '07:15', tz: 'Asia/Tokyo' }])
    expect((await call('DELETE', { endpoint: google('a') })).status).toBe(200)
    expect(await rows()).toEqual([])
  })

  it('今天的背完了(after):跳過今天,從那之後算;離譜的時間最多跳三天', async () => {
    const now = Date.now()
    await call('PUT', { endpoint: google('a'), time: '20:00', tz: TPE, after: now + DAY })
    expect((await rows())[0].next_at).toBe(nextReminder('20:00', TPE, now + DAY))
    await call('PUT', { endpoint: google('a'), time: '20:00', tz: TPE, after: now + 900 * DAY })
    expect((await rows())[0].next_at).toBeLessThanOrEqual(Date.now() + 4 * DAY)
    // 過去的時間等於沒給
    await call('PUT', { endpoint: google('a'), time: '20:00', tz: TPE, after: 5 })
    expect((await rows())[0].next_at).toBeGreaterThan(now)
  })

  it('各家瀏覽器的推播位址都收', async () => {
    const urls = [
      google('x'), 'https://web.push.apple.com/QKxAbc', 'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
      'https://wns2-by3p.notify.windows.com/w/?token=BQYAAA%3d',
    ]
    for (const endpoint of urls) expect((await call('PUT', { endpoint, time: '20:00', tz: TPE })).status, endpoint).toBe(200)
  })

  it('別的網址、格式不對的一律不收:不能拿這個 Worker 去定時打別人的網站', async () => {
    const good = { endpoint: google('a'), time: '20:00', tz: TPE }
    const bad = [
      null, [], 'x', {}, { ...good, endpoint: 'https://example.com/push' }, { ...good, endpoint: 'http://fcm.googleapis.com/fcm/send/a' },
      { ...good, endpoint: 'https://fcm.googleapis.com.example.com/a' }, { ...good, endpoint: 'https://evilpush.apple.com.example.com/' },
      { ...good, endpoint: 'https://example.com/?push.apple.com' }, { ...good, endpoint: 'https://user:pw@fcm.googleapis.com/a' },
      { ...good, endpoint: 'https://notpush.apple.com@example.com/' }, { ...good, endpoint: 'https://fcm.googleapis.com:8443/a' },
      { ...good, endpoint: 'https://xpush.apple.com/' }, { ...good, endpoint: google('a'.repeat(2001)) },
      { ...good, time: '24:00' }, { ...good, time: '8:00' }, { ...good, time: 2000 }, { ...good, tz: 'Mars/Olympus' }, { ...good, tz: 8 },
      { ...good, after: 'x' }, { ...good, after: null },
    ]
    for (const b of bad) expect((await call('PUT', b)).status, JSON.stringify(b)?.slice(0, 120)).toBe(400)
    expect((await app.request('/api/reminder', { method: 'PUT', body: '{' }, env)).status).toBe(400)
    expect((await call('DELETE', {})).status).toBe(400)
    expect(await rows()).toEqual([])
  })

  it('金鑰只產生一次:同時第一次用到也拿到同一組', async () => {
    const keys = await Promise.all([1, 2, 3, 4].map(async () => (await (await call('GET')).json<{ key: string }>()).key))
    expect(new Set(keys).size).toBe(1)
    const saved = await env.DB.prepare('SELECT public_key, subject FROM push_keys').all()
    expect(saved.results).toEqual([{ public_key: keys[0], subject: 'https://cards.example' }])
  })

  it('同一個來源太頻繁就擋下', async () => {
    const ip = { 'cf-connecting-ip': '203.0.113.77' }
    let last = 200
    for (let i = 0; i < 21; i++) last = (await call('GET', undefined, ip)).status
    expect(last).toBe(429)
  })
})

describe('送出提醒', () => {
  // 有人打開過提醒,就有金鑰了
  beforeEach(async () => { await call('GET') })

  /** 驗證 VAPID:用公鑰驗簽章,回傳 JWT 的內容 */
  async function verify(authorization: string): Promise<{ aud: string; exp: number; sub: string; k: string }> {
    const [, t, k] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(authorization)!
    const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
    const [head, claims, sig] = t.split('.')
    const pub = await crypto.subtle.importKey('raw', bytes(k), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, bytes(sig), new TextEncoder().encode(`${head}.${claims}`))).toBe(true)
    expect(JSON.parse(new TextDecoder().decode(bytes(head)))).toEqual({ typ: 'JWT', alg: 'ES256' })
    return { ...JSON.parse(new TextDecoder().decode(bytes(claims))), k }
  }

  it('到時間的才送,送完排到明天同一時間;內容是空的,帶簽好的授權', async () => {
    const { key } = await (await call('GET')).json<{ key: string }>()
    await add(google('a'), EIGHT_PM)
    await add('https://web.push.apple.com/b', EIGHT_PM - 60_000, '19:59')
    await add(google('later'), EIGHT_PM + 60_000, '20:01')
    const { sent, fetchFn } = pushService()
    expect(await sendReminders(env.DB, EIGHT_PM + 20_000, fetchFn)).toEqual({ sent: 2 })
    expect(sent.map((s) => s.url).sort()).toEqual([google('a'), 'https://web.push.apple.com/b'])
    for (const { url, init } of sent) {
      expect(init).toMatchObject({ method: 'POST', redirect: 'manual' })
      expect(init.body).toBeUndefined()
      const h = new Headers(init.headers)
      expect(h.get('TTL')).toBe('14400')
      const claims = await verify(h.get('Authorization')!)
      expect(claims).toMatchObject({ aud: new URL(url).origin, sub: 'https://cards.example', k: key })
      // 推播服務規定效期不能超過 24 小時
      expect(claims.exp - EIGHT_PM / 1000).toBeGreaterThan(3600)
      expect(claims.exp - EIGHT_PM / 1000).toBeLessThan(24 * 3600)
    }
    expect((await rows()).map((r) => r.next_at)).toEqual([EIGHT_PM + DAY, EIGHT_PM + 60_000, EIGHT_PM + DAY - 60_000])
    // 馬上再跑一次:沒有人重複收到
    expect(await sendReminders(env.DB, EIGHT_PM + 30_000, fetchFn)).toEqual({})
    // 下一次排程輪到 20:01 的
    expect(await sendReminders(env.DB, EIGHT_PM + 5 * 60_000, fetchFn)).toEqual({ sent: 1 })
    expect(sent.map((s) => s.url)[2]).toBe(google('later'))
  })

  it('位址失效就刪掉;忙線、連不上的下次再送;被拒絕的排到明天並記下原因', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const id of ['ok', 'x-404', 'x-410', 'x-429', 'x-503', 'offline', 'x-403']) await add(google(id), EIGHT_PM)
    const { fetchFn } = pushService()
    expect(await sendReminders(env.DB, EIGHT_PM + 1000, fetchFn)).toEqual({ sent: 1, gone: 2, retry: 3, rejected: 1 })
    const left = Object.fromEntries((await rows()).map((r) => [r.endpoint.split('/').at(-1)!, r.next_at]))
    expect(left).toEqual({ ok: EIGHT_PM + DAY, 'x-403': EIGHT_PM + DAY, 'x-429': EIGHT_PM, 'x-503': EIGHT_PM, offline: EIGHT_PM })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toContain('"status":403')
    // 位址等於那台裝置,不能進 log
    expect(log.mock.calls[0][0]).not.toContain('x-403')
    // 一直連不上:晚了一個小時就跳過這天
    expect(await sendReminders(env.DB, EIGHT_PM + 61 * 60_000, fetchFn)).toEqual({ late: 3 })
    expect((await rows()).map((r) => r.next_at)).toEqual(Array(5).fill(EIGHT_PM + DAY))
  })

  it('金鑰被刪掉(要換一把):先不送,等有人打開 App 產生新的 —— 排程不知道網站的網址,自己產生的話 Apple 會一直拒收', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await add('https://web.push.apple.com/a', EIGHT_PM)
    await env.DB.prepare('DELETE FROM push_keys').run()
    const { sent, fetchFn } = pushService()
    expect(await sendReminders(env.DB, EIGHT_PM, fetchFn)).toEqual({})
    expect(sent).toEqual([])
    expect(log).toHaveBeenCalledTimes(1)
    expect((await env.DB.prepare('SELECT * FROM push_keys').all()).results).toEqual([])
    // 有人打開 App,金鑰就帶著網址;下一次排程照常送
    await call('GET')
    expect(await sendReminders(env.DB, EIGHT_PM + 5 * 60_000, fetchFn)).toEqual({ sent: 1 })
    expect(await verify(new Headers(sent[0].init.headers).get('Authorization')!)).toMatchObject({ sub: 'https://cards.example' })
  })

  it('同一刻有很多人:一批一批送完,一次最多送 880 個,其餘下次接著送', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => google(`n${String(i).padStart(4, '0')}`))
    await env.DB.prepare(`INSERT INTO reminders (endpoint, time, tz, next_at, updated_at)
      SELECT value, '20:00', ?, ?, ? FROM json_each(?)`).bind(TPE, EIGHT_PM, EIGHT_PM, JSON.stringify(many)).run()
    const { sent, fetchFn } = pushService()
    expect(await sendReminders(env.DB, EIGHT_PM, fetchFn)).toEqual({ sent: 880 })
    expect(await sendReminders(env.DB, EIGHT_PM + 5 * 60_000, fetchFn)).toEqual({ sent: 120 })
    expect(new Set(sent.map((s) => s.url)).size).toBe(1000)
  })

  it('五分鐘一次的排程送提醒,每天那次清理:30 天沒打開的刪掉', async () => {
    const run = async (cron: string) => {
      const ctx = createExecutionContext()
      app.scheduled(createScheduledController({ cron }), env, ctx)
      await waitOnExecutionContext(ctx)
    }
    const now = Date.now()
    await add(google('late'), now - 2 * 3600_000)
    await run('41 18 * * *')
    expect((await rows())[0].next_at).toBe(now - 2 * 3600_000)
    // 晚太久的不送,只排到下一次(這裡不會真的連出去)
    await run('*/5 * * * *')
    expect((await rows())[0].next_at).toBeGreaterThan(now)

    await add(google('idle'), now + DAY, '20:00', now - 31 * DAY)
    await add(google('used'), now + DAY, '20:00', now - 29 * DAY)
    await cleanup(env.DB, now)
    expect((await rows()).map((r) => r.endpoint).sort()).toEqual([google('late'), google('used')])
  })
})

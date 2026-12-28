import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { DAILY_UPLOAD_BYTES, secondsToNextDay, spendUpload } from './budget'
import { cleanup } from './cleanup'
import app from './index'

const K = 'kkkk-kkkk-kkkk'
const IP = '203.0.113.50'
const DAY = 86400_000
const NOW = Date.UTC(2026, 11, 27, 12)

const call = (method: string, path: string, body?: unknown, ip: string | null = IP, bindings: object = env) => app.request(path, {
  method, body: body === undefined ? undefined : JSON.stringify(body),
  headers: { 'content-type': 'application/json', 'x-sync-space': K, ...(ip !== null ? { 'cf-connecting-ip': ip } : {}) },
}, bindings)
const decks = (n: number, name = 'A') => ({
  decks: Array.from({ length: n }, (_, i) => ({ id: `d${i}`, name, new_per_day: 20, updated_at: 1000, deleted: 0 })), notes: [], cards: [], review_logs: [],
})
const share = { name: '分享', rows: [{ expression: '犬', reading: 'いぬ', meaning: '狗' }] }
const usage = async () => (await env.DB.prepare('SELECT who, bytes FROM upload_usage ORDER BY who').all<{ who: string; bytes: number }>()).results
const stored = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM decks').first<{ n: number }>())!.n
const used = (who: string, bytes: number) => env.DB.prepare('INSERT INTO upload_usage (who, day, bytes) VALUES (?, ?, ?)')
  .bind(who, Math.floor(Date.now() / DAY), bytes).run()

describe('一天的上傳額度', () => {
  it('推送、分享都照來源加起來;很小的列一列至少算 500 bytes,大的照實際大小', async () => {
    expect((await call('POST', '/api/sync', decks(3))).status).toBe(200)
    expect(await usage()).toEqual([{ who: IP, bytes: 1500 }])
    const big = decks(1, '長'.repeat(1000))
    expect((await call('POST', '/api/sync', big)).status).toBe(200)
    const size = new TextEncoder().encode(JSON.stringify(big)).length
    expect(size).toBeGreaterThan(3000)
    // 測試環境的請求沒有 Content-Length(分塊傳送的也沒有):照讀到的算
    expect((await usage())[0].bytes).toBe(1500 + size)
    expect((await call('POST', '/api/share', share)).status).toBe(200)
    expect((await usage())[0].bytes).toBe(2000 + size)
    // IPv6 整段 /64 算同一個;本機、拿不到 IP 的不算
    await call('POST', '/api/sync', decks(1), '2001:db8:1:2::9')
    await call('POST', '/api/sync', decks(1), '127.0.0.1')
    await call('POST', '/api/sync', decks(1), null)
    expect(await usage()).toEqual([{ who: '2001:db8:1:2::/64', bytes: 500 }, { who: IP, bytes: 2000 + size }])
  })

  it('用完了:推送、分享回 429、什麼都沒寫,說明天再來;別的來源不受影響,自己還是拉得到、刪得掉', async () => {
    await used(IP, DAILY_UPLOAD_BYTES)
    for (const res of [await call('POST', '/api/sync', decks(2)), await call('POST', '/api/share', share)]) {
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({ error: 'daily limit' })
      const wait = Number(res.headers.get('retry-after'))
      expect(wait).toBeGreaterThan(0)
      expect(wait).toBeLessThanOrEqual(86400)
    }
    expect(await stored()).toBe(0)
    expect(await usage()).toEqual([{ who: IP, bytes: DAILY_UPLOAD_BYTES }]) // 擋下來的不再寫
    expect((await call('POST', '/api/sync', decks(2), '203.0.113.51')).status).toBe(200)
    expect((await call('GET', '/api/sync?since=0')).status).toBe(200)
    expect((await call('DELETE', '/api/sync')).status).toBe(200)
  })

  it('隔天重新算;每天的清理只留今天的', async () => {
    const all = DAILY_UPLOAD_BYTES
    expect(await spendUpload(env.DB, IP, all - 1, 1, NOW)).toBe(true)
    expect(await spendUpload(env.DB, IP, 4_000_000, 1, NOW)).toBe(true) // 還沒用完,最後一次可以超過
    expect(await spendUpload(env.DB, IP, 1, 1, NOW)).toBe(false)
    expect(await spendUpload(env.DB, IP, 1, 1, NOW + DAY)).toBe(true)
    await cleanup(env.DB, NOW + DAY)
    expect(await usage()).toEqual([{ who: IP, bytes: 500 }])
    expect(secondsToNextDay(NOW)).toBe(12 * 3600)
    expect(secondsToNextDay(NOW + DAY / 2 - 1)).toBe(1)
  })

  it('記不了的話(例如那張表還沒建):放行,不能連同步一起擋掉', async () => {
    await env.DB.exec('DROP TABLE upload_usage')
    expect((await call('POST', '/api/sync', decks(1))).status).toBe(200)
    expect(await stored()).toBe(1)
  })
})

describe('GET /api/health', () => {
  it('資料庫連得上才是正常', async () => {
    const health = (bindings: object) => call('GET', '/api/health', undefined, IP, bindings)
    const ok = await health(env)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true })
    const down = { prepare: () => { throw new Error('D1 is overloaded') } }
    expect((await health({ ...env, DB: down })).status).toBe(500)
    // 誰都能打:一樣要限流,擋下來的不去問資料庫
    expect((await health({ ...env, DB: down, SYNC_LIMITER: { limit: async () => ({ success: false }) } })).status).toBe(429)
  })
})

describe('請求的內容太大', () => {
  const MB = 1_000_000
  const send = (path: string, body: BodyInit, headers = {}, method = 'POST') => app.request(path, {
    method, body, headers: { 'content-type': 'application/json', 'x-sync-space': K, 'cf-connecting-ip': IP, ...headers },
  }, env)

  it('讀到上限就停,不靠 Content-Length:每個收內容的端點都一樣', async () => {
    const huge = JSON.stringify({ name: 'A', items: [], pad: '長'.repeat(1.5 * MB) }) // 字數沒超過,bytes 超過
    for (const [method, path] of [['POST', '/api/sync'], ['POST', '/api/share'], ['POST', '/api/accent/lookup'], ['PUT', '/api/reminder'], ['DELETE', '/api/reminder']]) {
      const res = await send(path, huge, {}, method)
      expect([path, res.status, await res.json()]).toEqual([path, 413, { error: 'payload too large' }])
    }
    expect(await usage()).toEqual([])
  })

  it('壓縮過的照解開之後算:幾十 KB 可以解成幾十 MB', async () => {
    const zeros = new Blob(Array.from({ length: 40 }, () => new Uint8Array(MB)))
    const bomb = await new Response(zeros.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
    expect(bomb.byteLength).toBeLessThan(MB / 10)
    expect((await send('/api/share', bomb, { 'x-body-gzip': '1' })).status).toBe(413)
  })
})

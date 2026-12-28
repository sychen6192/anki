import { env } from 'cloudflare:test'
import { describe, it, expect } from 'vitest'
import app from './index'

const rows = [
  { expression: '勉強', reading: 'べんきょう', meaning: '讀書', accent: '0' },
  { expression: '猫', reading: 'ねこ', meaning: '貓', accent: '' },
]

async function create(body: unknown): Promise<Response> {
  return app.request('/api/share', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  }, env)
}

describe('/api/share', () => {
  it('建立分享 → 用 code 取回同樣的內容', async () => {
    const res = await create({ name: '日檢單字', rows })
    expect(res.status).toBe(200)
    const { code } = await res.json<{ code: string }>()
    expect(code).toMatch(/^[a-z2-9]{8}$/)

    const got = await app.request(`/api/share/${code}`, {}, env)
    expect(got.status).toBe(200)
    expect(await got.json()).toEqual({ name: '日檢單字', rows })
  })

  it('例句跟著分享出去;沒有例句(或不是文字)的列不多一個空欄位', async () => {
    const withExample = [{ ...rows[0], example: '毎日勉強します。\n每天讀書。' }, { ...rows[1], example: '' }, { ...rows[1], expression: '犬', example: 5 }]
    const { code } = await (await create({ name: '例句', rows: withExample })).json<{ code: string }>()
    const got = await (await app.request(`/api/share/${code}`, {}, env)).json<{ rows: unknown[] }>()
    expect(got.rows).toEqual([withExample[0], rows[1], { ...rows[1], expression: '犬' }])
  })

  it('五千個字、每個都有例句的牌組分享得出去', async () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({
      expression: `単語${i}`, reading: 'たんご', meaning: '單字、詞彙', accent: '0', example: '毎日新しい単語を覚えます。\n每天背新的單字。',
    }))
    expect((await create({ name: '大', rows: big })).status).toBe(200)
  })

  it('收回:只有建立的人拿著的憑證收得回來,收回後連結就打不開', async () => {
    const { code, token } = await (await create({ name: '收回', rows })).json<{ code: string; token: string }>()
    expect(token).toMatch(/^[0-9a-f]{32}$/)
    // 資料庫裡只有雜湊
    const stored = await env.DB.prepare('SELECT owner_hash FROM shares WHERE code = ?').bind(code).first<{ owner_hash: string }>()
    expect(stored!.owner_hash).not.toContain(token)
    const revoke = (headers: Record<string, string>) => app.request(`/api/share/${code}`, { method: 'DELETE', headers }, env)
    expect((await revoke({})).status).toBe(403)
    expect((await revoke({ 'x-share-token': 'f'.repeat(32) })).status).toBe(403)
    expect((await app.request(`/api/share/${code}`, {}, env)).status).toBe(200)
    expect((await revoke({ 'x-share-token': token })).status).toBe(200)
    expect((await app.request(`/api/share/${code}`, {}, env)).status).toBe(404)
    // 重送(回應在路上掉了)照樣成功
    expect((await revoke({ 'x-share-token': token })).status).toBe(200)
  })

  it('以前的分享沒有憑證:誰都收不回來(包括空的憑證),照舊到期清掉', async () => {
    await env.DB.prepare('INSERT INTO shares (code, name, payload, created_at) VALUES (?, ?, ?, ?)')
      .bind('oldshare', '舊', JSON.stringify(rows), Date.now()).run()
    const res = await app.request('/api/share/oldshare', { method: 'DELETE', headers: { 'x-share-token': 'null' } }, env)
    expect(res.status).toBe(403)
    expect((await app.request('/api/share/oldshare', {}, env)).status).toBe(200)
  })

  it('過了 180 天就失效;下次有人建立分享時清掉', async () => {
    const day = 86400_000
    const insert = (code: string, age: number) => env.DB.prepare('INSERT INTO shares (code, name, payload, created_at) VALUES (?, ?, ?, ?)')
      .bind(code, 'n', JSON.stringify(rows), Date.now() - age).run()
    await insert('expired1', 180 * day + 1000)
    await insert('almost01', 180 * day - 60_000)
    expect((await app.request('/api/share/expired1', {}, env)).status).toBe(404)
    expect((await app.request('/api/share/almost01', {}, env)).status).toBe(200)
    await create({ name: 'n', rows })
    const left = await env.DB.prepare("SELECT code FROM shares WHERE code IN ('expired1', 'almost01')").all<{ code: string }>()
    expect(left.results.map((r) => r.code)).toEqual(['almost01'])
  })

  it('不存在的 code 回 404', async () => {
    const got = await app.request('/api/share/nosuchcode', {}, env)
    expect(got.status).toBe(404)
  })

  it('名稱超過 200 字、內容超過 600 KB:400(分享不是免費的檔案空間)', async () => {
    const long = await create({ name: 'x'.repeat(201), rows })
    expect(long.status).toBe(400)
    expect(await long.json()).toEqual({ error: 'name too long' })
    const big = await create({ name: '大', rows: Array.from({ length: 3000 }, (_, i) => ({ expression: `語${i}`, reading: '', meaning: 'm'.repeat(200) })) })
    expect(big.status).toBe(400)
    expect(await big.json()).toEqual({ error: 'payload too large' })
  })

  it('缺 name、rows 為空、或列缺單字/意思 → 400', async () => {
    expect((await create({ rows })).status).toBe(400)
    expect((await create({ name: 'x', rows: [] })).status).toBe(400)
    expect((await create({ name: 'x', rows: [{ expression: '', meaning: 'y' }] })).status).toBe(400)
    expect((await create({ name: 'x', rows: [{ expression: 'x' }] })).status).toBe(400)
  })

  it('接受 gzip 壓縮的 body(x-body-gzip: 1)', async () => {
    const json = JSON.stringify({ name: '壓縮測試', rows })
    const gz = await new Response(
      new Blob([json]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer()
    const res = await app.request('/api/share', {
      method: 'POST', body: gz,
      headers: { 'content-type': 'application/json', 'x-body-gzip': '1' },
    }, env)
    expect(res.status).toBe(200)
    const { code } = await res.json<{ code: string }>()
    const got = await (await app.request(`/api/share/${code}`, {}, env)).json()
    expect(got).toEqual({ name: '壓縮測試', rows })
  })

  it('缺 reading/accent 的列補空字串存入', async () => {
    const res = await create({ name: 'n', rows: [{ expression: '猫', meaning: '貓' }] })
    expect(res.status).toBe(200)
    const { code } = await res.json<{ code: string }>()
    const got = await (await app.request(`/api/share/${code}`, {}, env)).json()
    expect(got).toEqual({ name: 'n', rows: [{ expression: '猫', reading: '', meaning: '貓', accent: '' }] })
  })
})

import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import app from './index'

const report = {
  kind: 'crash', page: '/deck', name: 'TypeError', message: "Cannot read properties of undefined (reading 'length')",
  stack: ['DeckDetail-C90jsJOC.js:1:2345', 'index-DKFQpLI9.js:9:12345'], component: ['DeckDetail-C90jsJOC.js:1:99'], version: '2026.12.27（45977f0）', standalone: true,
}
const send = (body: unknown, ip?: string) => app.request('/api/errors', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)', ...(ip === undefined ? {} : { 'cf-connecting-ip': ip }) },
}, env)

describe('使用者裝置上的錯誤', () => {
  let printed: string[] = []
  beforeEach(() => { printed = []; vi.spyOn(console, 'error').mockImplementation((line: string) => { printed.push(line) }) })
  afterEach(() => { vi.restoreAllMocks() })

  it('印成一行 JSON,帶瀏覽器種類;不必是 application/json', async () => {
    expect((await send(report)).status).toBe(204)
    expect(printed.map((l) => JSON.parse(l) as unknown)).toEqual([
      { level: 'error', source: 'app', ...report, browser: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)' },
    ])
  })

  it('不認得的欄位不收,太長的切掉,位置不像位置的丟掉', async () => {
    expect((await send({ name: 'E'.repeat(500), message: 'm'.repeat(5000), stack: ['a.js:1:2', '<script>', 3, `${'x'.repeat(200)}.js:1:1`], words: ['食べる'], ip: '1.2.3.4' })).status).toBe(204)
    const line = JSON.parse(printed[0]) as Record<string, unknown>
    expect(Object.keys(line).sort()).toEqual(['browser', 'component', 'kind', 'level', 'message', 'name', 'page', 'source', 'stack', 'standalone', 'version'])
    expect(line).toMatchObject({ name: 'E'.repeat(60), message: 'm'.repeat(300), stack: ['a.js:1:2'], component: [], kind: '', standalone: false })
    // 換行會變成 \n:一份回報不會變成好幾行假的紀錄
    await send({ name: 'x\n{"level":"error","message":"fake"}' })
    expect(printed[1]).not.toContain('\n')
  })

  it('看不懂的、太大的不收', async () => {
    for (const bad of ['', 'null', '[]', '3', '{}', '{"name":3}', '{oops']) expect((await send(bad)).status).toBe(400)
    expect((await send({ name: 'E', message: 'x'.repeat(10_000) })).status).toBe(413)
    expect(printed).toEqual([])
  })

  it('同一個來源一分鐘最多十份', async () => {
    const statuses = []
    for (let i = 0; i < 12; i++) statuses.push((await send(report, '203.0.113.77')).status)
    expect(statuses.filter((s) => s === 204)).toHaveLength(10)
    expect(statuses.slice(10)).toEqual([429, 429])
  })
})

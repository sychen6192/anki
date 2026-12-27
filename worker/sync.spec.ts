import { env } from 'cloudflare:test'
import { describe, it, expect } from 'vitest'
import app from './index'

const empty = { decks: [], notes: [], cards: [], review_logs: [] }

/** 沒特別指定空間的測試都推進這一個(產生器格式的金鑰:伺服器只讓這種格式開新空間) */
const SPACE = 'test-test-test'
const A = 'aaaa-aaaa-aaaa'
const B = 'bbbb-bbbb-bbbb'

const deck = (over: Record<string, unknown> = {}) => ({
  id: 'd1', name: '日文', new_per_day: 20, updated_at: 1000, deleted: 0, ...over,
})

async function push(body: unknown) {
  const res = await app.request('/api/sync', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-sync-space': SPACE },
  }, env)
  expect(res.status).toBe(200)
}

async function pull(since = 0): Promise<any> {
  const res = await app.request(`/api/sync?since=${since}`, { headers: { 'x-sync-space': SPACE } }, env)
  expect(res.status).toBe(200)
  return res.json()
}

describe('/api/sync push 的輸入驗證', () => {
  const pushRaw = (body: string) => app.request('/api/sync', {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-sync-space': SPACE },
  }, env)

  it('無法 bind 的壞資料被跳過並回報,同批的好資料照常寫入', async () => {
    const res = await pushRaw(JSON.stringify({
      ...empty,
      decks: [deck({ id: 'good' }), deck({ id: 'bad', name: { nested: 'object' } })],
    }))
    expect(res.status).toBe(200)
    // 存不下、空間裡也沒有:回報 held,客戶端這次同步後面幾批的子列先留著
    expect(await res.json()).toEqual({ ok: true, skipped: ['bad'], held: ['bad'] })

    const out = await pull(0)
    expect(out.decks.map((d: { id: string }) => d.id)).toEqual(['good'])
  })

  it('缺 id 或 updated_at 不是數字的列被跳過', async () => {
    const res = await pushRaw(JSON.stringify({
      ...empty,
      decks: [deck({ id: undefined }), deck({ id: 'x', updated_at: 'not-a-number' })],
    }))
    expect(await res.json()).toEqual({ ok: true, skipped: ['', 'x'], held: ['x'] })
    expect((await pull(0)).decks).toHaveLength(0)
  })

  it('body 不是 JSON 或欄位不是陣列時回 400,而不是丟出未處理的例外', async () => {
    expect((await pushRaw('not json at all')).status).toBe(400)
    expect((await pushRaw(JSON.stringify({ ...empty, decks: 'nope' }))).status).toBe(400)
  })
})

describe('/api/sync', () => {
  it('push 後 pull 拿得到記錄與遞增 seq', async () => {
    await push({ ...empty, decks: [deck()] })
    const out = await pull(0)
    expect(out.decks).toHaveLength(1)
    expect(out.decks[0]).toMatchObject({ id: 'd1', name: '日文' })
    expect(out.decks[0].server_seq).toBeUndefined() // 內部欄位不外洩
    expect(out.seq).toBeGreaterThan(0)
  })

  it('LWW:較新的蓋過較舊,較舊/同時間戳被忽略', async () => {
    await push({ ...empty, decks: [deck({ updated_at: 1000, name: 'old' })] })
    await push({ ...empty, decks: [deck({ updated_at: 2000, name: 'new' })] })
    await push({ ...empty, decks: [deck({ updated_at: 1500, name: 'stale' })] })
    await push({ ...empty, decks: [deck({ updated_at: 2000, name: 'same-ts' })] })
    const out = await pull(0)
    expect(out.decks).toHaveLength(1)
    expect(out.decks[0].name).toBe('new')
  })

  it('pull since 只回傳之後的變更', async () => {
    await push({ ...empty, decks: [deck({ id: 'a' })] })
    const mid = (await pull(0)).seq
    await push({ ...empty, decks: [deck({ id: 'b' })] })
    const out = await pull(mid)
    expect(out.decks.map((d: { id: string }) => d.id)).toEqual(['b'])
  })

  it('review_logs 冪等:同 id 重送只留一筆', async () => {
    const log = {
      id: 'r1', card_id: 'c1', rating: 3, state: 0, due: 1, stability: 1, difficulty: 5,
      elapsed_days: 0, last_elapsed_days: 0, scheduled_days: 1, reviewed_at: 999,
    }
    await push({ ...empty, review_logs: [log] })
    await push({ ...empty, review_logs: [log] })
    const out = await pull(0)
    expect(out.review_logs).toHaveLength(1)
  })

  it('墓碑會傳播', async () => {
    await push({ ...empty, decks: [deck({ updated_at: 1000 })] })
    await push({ ...empty, decks: [deck({ updated_at: 2000, deleted: 1 })] })
    const out = await pull(0)
    expect(out.decks[0].deleted).toBe(1)
  })

  it('資料庫從備份還原過的話,每次 pull 都帶上還原的時間;沒有就不帶', async () => {
    await push({ ...empty, decks: [deck()] })
    expect(await pull()).not.toHaveProperty('restored_at')
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('restored_at', 1790000000)").run() // 見 scripts/restore-db.mjs
    const out = await pull()
    expect(out).toMatchObject({ restored_at: 1790000000, decks: [{ id: 'd1' }] })
    expect((await pull(out.seq)).restored_at).toBe(1790000000)
  })

  it('since 不是數字時回傳 400', async () => {
    const res = await app.request('/api/sync?since=abc', {}, env)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid since' })
  })

  it('單次 POST 推 120 筆混合資料表(跨多個 db.batch)→ 全部可 pull 回來', async () => {
    const decks = Array.from({ length: 60 }, (_, i) => deck({ id: `d${i}`, updated_at: 1000 + i }))
    const notes = Array.from({ length: 60 }, (_, i) => ({
      id: `n${i}`, deck_id: 'd0', expression: `e${i}`, reading: '', meaning: `m${i}`,
      reversed: 0, updated_at: 1000 + i, deleted: 0,
    }))
    await push({ ...empty, decks, notes })
    const out = await pull(0)
    expect(out.decks).toHaveLength(60)
    expect(out.notes).toHaveLength(60)
    expect(new Set(out.decks.map((d: { id: string }) => d.id)).size).toBe(60)
    expect(new Set(out.notes.map((n: { id: string }) => n.id)).size).toBe(60)
  })

  it('分好幾批寫:每一列的 server_seq 都不同、照推的順序一個一個變大,計數器停在最後一號', async () => {
    const seqs = async () => (await env.DB.prepare('SELECT id, server_seq AS seq FROM decks ORDER BY server_seq').all<{ id: string; seq: number }>()).results
    const ids = Array.from({ length: 250 }, (_, i) => `d${i}`)
    await push({ ...empty, decks: ids.map((id) => deck({ id })) })
    expect(await seqs()).toEqual(ids.map((id, i) => ({ id, seq: i + 1 })))
    // 沒寫進去的(比較舊)也佔一號,寫進去的排到最後面
    await push({ ...empty, decks: [deck({ id: 'd3', updated_at: 2000 }), deck({ id: 'd4', updated_at: 1 }), deck({ id: 'd5', updated_at: 2000 })] })
    expect((await seqs()).slice(-2)).toEqual([{ id: 'd3', seq: 251 }, { id: 'd5', seq: 253 }])
    expect((await pull(0)).seq).toBe(253)
  })

  it('寫入照列數收費(索引也算):複習一張 = 卡片改一次、紀錄加一筆,不超過 6 列', async () => {
    let written = 0
    const DB = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements: D1PreparedStatement[]) => {
        const out = await env.DB.batch(statements)
        for (const r of out) written += r.meta.rows_written ?? 0
        return out
      },
    }
    const send = async (body: object) => {
      written = 0
      const res = await app.request('/api/sync', {
        method: 'POST', body: JSON.stringify({ ...empty, ...body }), headers: { 'content-type': 'application/json', 'x-sync-space': SPACE },
      }, { ...env, DB } as unknown as typeof env)
      expect(res.status).toBe(200)
      return written
    }
    const ids = Array.from({ length: 50 }, (_, i) => i)
    const card = (i: number, t: number) => ({
      id: `c${i}`, note_id: `n${i}`, deck_id: 'd1', direction: 'forward', due: t, stability: 1, difficulty: 5, elapsed_days: 0, scheduled_days: 1,
      learning_steps: 0, reps: t, lapses: 0, state: 2, last_review: t, suspended: 0, updated_at: t, deleted: 0,
    })
    const log = (i: number) => ({
      id: `l${i}`, card_id: `c${i}`, rating: 3, state: 2, due: 1, stability: 1, difficulty: 5, elapsed_days: 0, last_elapsed_days: 0,
      scheduled_days: 0, reviewed_at: 2,
    })
    expect(await send({ cards: ids.map((i) => card(i, 1)) }) / ids.length).toBeLessThanOrEqual(3.1)
    expect(await send({ cards: ids.map((i) => card(i, 2)), review_logs: ids.map(log) }) / ids.length).toBeLessThanOrEqual(6.1)
  })

  it('字搬到別副、舊牌組刪掉,一次推很多列:別台在寫到一半時來拉,不會看到牌組刪了、字還在裡面', async () => {
    const note = (i: number, over: object = {}) => ({
      id: `n${i}`, deck_id: 'old', expression: `字${i}`, reading: '', meaning: '意思', accent: '', example: '',
      reversed: 0, updated_at: 1000, deleted: 0, ...over,
    })
    const words = Array.from({ length: 150 }, (_, i) => i)
    await push({ ...empty, decks: [deck({ id: 'old' })], notes: words.map((i) => note(i)) })
    const seen: any[] = []
    const DB = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements: D1PreparedStatement[]) => {
        const out = await env.DB.batch(statements)
        seen.push(await pull(0))
        return out
      },
    }
    await app.request('/api/sync', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-space': SPACE },
      body: JSON.stringify({
        ...empty, decks: [deck({ id: 'old', updated_at: 3000, deleted: 2 }), deck({ id: 'new', updated_at: 2000 })],
        notes: words.map((i) => note(i, { deck_id: 'new', updated_at: 2000 })),
      }),
    }, { ...env, DB } as unknown as typeof env)
    const views = seen.map((p) => ({
      gone: p.decks.find((d: { id: string }) => d.id === 'old').deleted !== 0,
      left: p.notes.filter((n: { deck_id: string }) => n.deck_id === 'old').length,
      lost: p.notes.filter((n: { deck_id: string }) => !p.decks.some((d: { id: string }) => d.id === n.deck_id)).length,
    }))
    expect(views.some((v) => v.left > 0 && v.left < 150)).toBe(true) // 真的有看到搬到一半的樣子
    expect(views.filter((v) => v.gone && v.left > 0)).toEqual([])
    expect(views.filter((v) => v.lost > 0)).toEqual([])
    expect(views.at(-1)).toEqual({ gone: true, left: 0, lost: 0 })
  })

  it('note 的 accent 會 round-trip;缺 accent 的舊 push 補成空字串', async () => {
    await push({ ...empty, notes: [
      { id: 'n1', deck_id: 'd1', expression: '食べる', reading: 'たべる', meaning: '吃', accent: '2', reversed: 0, updated_at: 1000, deleted: 0 },
      { id: 'n2', deck_id: 'd1', expression: '犬', reading: 'いぬ', meaning: '狗', reversed: 0, updated_at: 1000, deleted: 0 }, // 故意不含 accent
    ] })
    const out = await pull(0)
    const byId = Object.fromEntries(out.notes.map((n: { id: string }) => [n.id, n]))
    expect(byId.n1.accent).toBe('2')
    expect(byId.n2.accent).toBe('')
  })

  it('card 的 suspended 會 round-trip;缺 suspended 的舊 push 補成 0', async () => {
    const card = (over: Record<string, unknown>) => ({
      id: 'c', note_id: 'n1', deck_id: 'd1', direction: 'forward', due: 1, stability: 1, difficulty: 5,
      elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: null,
      updated_at: 1000, deleted: 0, ...over,
    })
    await push({ ...empty, cards: [card({ id: 'c1', suspended: 2 }), card({ id: 'c2' })] })
    const out = await pull(0)
    const byId = Object.fromEntries(out.cards.map((c: { id: string }) => [c.id, c]))
    expect(byId.c1.suspended).toBe(2)
    expect(byId.c2.suspended).toBe(0)
  })

  it('note 的 example 會 round-trip;舊 client 推的新列補空字串', async () => {
    const note = (over: Record<string, unknown>) => ({
      id: 'n', deck_id: 'd1', expression: '食べる', reading: 'たべる', meaning: '吃', accent: '2',
      reversed: 0, updated_at: 1000, deleted: 0, ...over,
    })
    await push({ ...empty, notes: [note({ id: 'n1', example: '毎朝パンを食べる。\n每天早上吃麵包。' }), note({ id: 'n2' })] })
    const byId = Object.fromEntries((await pull(0)).notes.map((n: { id: string }) => [n.id, n]))
    expect(byId.n1.example).toBe('毎朝パンを食べる。\n每天早上吃麵包。')
    expect(byId.n2.example).toBe('')
  })

  it('舊 client 改一列時不會洗掉它不認得的欄位(例句、重音、已會)', async () => {
    const note = {
      id: 'n1', deck_id: 'd1', expression: '食べる', reading: 'たべる', meaning: '吃', accent: '2', example: '毎朝パンを食べる。',
      reversed: 0, updated_at: 1000, deleted: 0,
    }
    const card = {
      id: 'c1', note_id: 'n1', deck_id: 'd1', direction: 'forward', due: 1, stability: 1, difficulty: 5,
      elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: 5,
      suspended: 2, updated_at: 1000, deleted: 0,
    }
    await push({ ...empty, notes: [note], cards: [card] })
    // 舊版 App:改了意思、評了分,送來的列沒有這幾欄
    const { accent: _a, example: _e, ...oldNote } = note
    const { suspended: _s, ...oldCard } = card
    await push({ ...empty,
      notes: [{ ...oldNote, meaning: '吃(飯)', updated_at: 2000 }],
      cards: [{ ...oldCard, reps: 1, last_review: null, updated_at: 2000 }] })
    const out = await pull(0)
    expect(out.notes[0]).toEqual({ ...note, meaning: '吃(飯)', updated_at: 2000 })
    // 有送、只是 null 的照樣寫進去
    expect(out.cards[0]).toEqual({ ...card, reps: 1, last_review: null, updated_at: 2000 })
    // 新版 App 把例句清空:有送就照送的
    await push({ ...empty, notes: [{ ...note, example: '', updated_at: 3000 }] })
    expect((await pull(0)).notes[0].example).toBe('')
  })

  describe('分頁拉取(limit)', () => {
    const log = (i: number) => ({
      id: `l${i}`, card_id: 'c1', rating: 3, state: 2, due: 1, stability: 1, difficulty: 5,
      elapsed_days: 0, last_elapsed_days: 0, scheduled_days: 0, reviewed_at: 1000 + i,
    })
    const note = (i: number) => ({
      id: `n${i}`, deck_id: 'd1', expression: `字${i}`, reading: '', meaning: '意思', accent: '', example: '',
      reversed: 0, updated_at: 1000, deleted: 0,
    })
    const page = async (since: number, limit: number | string): Promise<any> => {
      const res = await app.request(`/api/sync?since=${since}&limit=${limit}`, { headers: { 'x-sync-space': SPACE } }, env)
      expect(res.status).toBe(200)
      return res.json()
    }

    it('一頁一頁接著拉,合起來和一次拿全部一樣,不漏也不重複', async () => {
      // 三批交錯:每張表的列在共用的計數器上穿插
      for (let b = 0; b < 3; b++) {
        await push({ ...empty, decks: [deck({ id: `d${b}` })], notes: [0, 1, 2].map((i) => note(b * 3 + i)),
          review_logs: [0, 1, 2, 3, 4].map((i) => log(b * 5 + i)) })
      }
      const whole = await pull(0)
      expect(whole.more).toBeUndefined()
      for (const limit of [1, 2, 4, 7, 100]) {
        const got = { decks: [] as string[], notes: [] as string[], review_logs: [] as string[] }
        let since = 0
        let pages = 0
        for (;;) {
          const p = await page(since, limit)
          pages++
          for (const t of ['decks', 'notes', 'review_logs'] as const) {
            expect(p[t].length).toBeLessThanOrEqual(limit)
            got[t].push(...p[t].map((r: { id: string }) => r.id))
          }
          expect(p.seq).toBeGreaterThan(since)
          since = p.seq
          if (!p.more) break
        }
        for (const t of ['decks', 'notes', 'review_logs'] as const) {
          expect(got[t]).toEqual(whole[t].map((r: { id: string }) => r.id))
        }
        expect(since).toBe(whole.seq)
        if (limit === 100) expect(pages).toBe(1)
        if (limit === 1) expect(pages).toBeGreaterThan(10)
      }
    })

    it('分頁拉到一半別台又改了前面的列:之後的頁會再拿到新的那份', async () => {
      await push({ ...empty, notes: [note(0), note(1), note(2)] })
      const first = await page(0, 1)
      expect(first.notes.map((n: { id: string }) => n.id)).toEqual(['n0'])
      expect(first.more).toBe(true)
      await push({ ...empty, notes: [{ ...note(0), meaning: '改過', updated_at: 5000 }] })
      const rest = await page(first.seq, 100)
      expect(rest.more).toBeUndefined()
      expect(rest.notes.map((n: { id: string; meaning: string }) => [n.id, n.meaning])).toEqual([
        ['n1', '意思'], ['n2', '意思'], ['n0', '改過'],
      ])
    })

    // 表是一張一張讀的:讀到一半別台推了東西,前面讀過的那張沒有、後面的那張有。
    // 終點照後面的算,前面漏掉的那一列游標已經過了,再也拉不到 —— 只有還在分頁的時候看得出來,所以每一種都試
    it.each([1, 2, 3, 5, null])('讀到一半別台推了東西進來:一列都不會漏(limit %s)', async (limit) => {
      const card = (reps: number, updated_at: number) => ({
        id: 'c1', note_id: 'n0', deck_id: 'd1', direction: 'forward', due: 1, stability: 1, difficulty: 5, elapsed_days: 0,
        scheduled_days: 0, learning_steps: 0, reps, lapses: 0, state: 0, last_review: null, suspended: 0, updated_at, deleted: 0,
      })
      for (const before of ['notes', 'cards', 'review_logs', 'settings']) {
        for (const t of ['decks', 'notes', 'cards', 'review_logs']) await env.DB.prepare(`DELETE FROM ${t}`).run()
        const { seq } = await pull(0)
        await push({ ...empty, decks: [deck()], notes: [note(0)], cards: [card(1, 1000)], review_logs: [log(1), log(2)] })
        // 讀到 before 這張表的前一刻,別台複習了一張卡、改了一個字
        let raced = false
        const DB = {
          prepare: (sql: string) => {
            const statement = env.DB.prepare(sql)
            if (raced || !sql.startsWith(`SELECT * FROM ${before} `)) return statement
            return { bind: (...args: unknown[]) => ({ all: async () => {
              raced = true
              await push({ ...empty, notes: [{ ...note(0), meaning: '改過', updated_at: 5000 }], cards: [card(2, 5000)], review_logs: [log(3), log(4)] })
              return statement.bind(...args).all()
            } }) }
          },
        }
        const got = { notes: new Map<string, string>(), cards: new Map<string, number>(), logs: new Set<string>() }
        let since = seq
        for (let i = 0; i < 30; i++) {
          const res = await app.request(`/api/sync?since=${since}${limit === null ? '' : `&limit=${limit}`}`,
            { headers: { 'x-sync-space': SPACE } }, { ...env, DB } as unknown as typeof env)
          const p = await res.json<any>()
          for (const n of p.notes) got.notes.set(n.id, n.meaning)
          for (const c of p.cards) got.cards.set(c.id, c.reps)
          for (const l of p.review_logs) got.logs.add(l.id)
          if (raced && !p.more && p.seq === since) break
          since = p.seq
        }
        expect(raced, before).toBe(true)
        expect(got.notes, before).toEqual(new Map([['n0', '改過']]))
        expect(got.cards, before).toEqual(new Map([['c1', 2]]))
        expect([...got.logs].sort(), before).toEqual(['l1', 'l2', 'l3', 'l4'])
      }
    })

    it('limit 不是正整數回 400', async () => {
      for (const bad of ['0', '-1', '1.5', 'abc', '']) {
        const res = await app.request(`/api/sync?since=0&limit=${bad}`, { headers: { 'x-sync-space': SPACE } }, env)
        expect(res.status, bad).toBe(400)
      }
    })
  })

  // 帶 x-sync-space header 的 push/pull
  async function pushNs(space: string, body: unknown): Promise<any> {
    const res = await app.request('/api/sync', {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-sync-space': space },
    }, env)
    expect(res.status).toBe(200)
    return res.json()
  }
  async function pullNs(space: string, since = 0): Promise<any> {
    const res = await app.request(`/api/sync?since=${since}`, { headers: { 'x-sync-space': space } }, env)
    expect(res.status).toBe(200)
    return res.json()
  }

  it('namespace 隔離:A 空間 push 的資料,B 空間看不到;沒帶金鑰(以前的公用預設空間)一律 400', async () => {
    await pushNs(A, { ...empty, decks: [deck({ id: 'da', name: 'A的牌組' })] })
    await pushNs(B, { ...empty, decks: [deck({ id: 'db', name: 'B的牌組' })] })

    const outA = await pullNs(A)
    const outB = await pullNs(B)

    expect(outA.decks.map((d: { id: string }) => d.id)).toEqual(['da'])
    expect(outB.decks.map((d: { id: string }) => d.id)).toEqual(['db'])
    for (const res of [
      await app.request('/api/sync?since=0', {}, env),
      await app.request('/api/sync/summary', {}, env),
      await app.request('/api/sync', { method: 'POST', body: JSON.stringify(empty) }, env),
      await app.request('/api/sync', { method: 'DELETE' }, env),
    ]) {
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'missing space' })
    }
  })

  it('pull 回傳的列不含 namespace(內部欄位不外洩)', async () => {
    await pushNs(A, { ...empty, decks: [deck({ id: 'da' })] })
    const outA = await pullNs(A)
    expect(outA.decks[0].namespace).toBeUndefined()
    expect(outA.decks[0].server_seq).toBeUndefined()
  })

  it('同一 namespace 內 LWW 仍正確', async () => {
    await pushNs(A, { ...empty, decks: [deck({ id: 'da', updated_at: 1000, name: 'old' })] })
    await pushNs(A, { ...empty, decks: [deck({ id: 'da', updated_at: 2000, name: 'new' })] })
    await pushNs(A, { ...empty, decks: [deck({ id: 'da', updated_at: 1500, name: 'stale' })] })
    const outA = await pullNs(A)
    expect(outA.decks).toHaveLength(1)
    expect(outA.decks[0].name).toBe('new')
  })

  it('settings 表:LWW round-trip、namespace 隔離、舊 client 沒送 settings 也沒事', async () => {
    const setting = (over: Record<string, unknown> = {}) =>
      ({ id: 'fsrs', value: '{"w":null}', updated_at: 1000, deleted: 0, ...over })
    await pushNs(A, { ...empty, settings: [setting()] })
    await pushNs(A, { ...empty, settings: [setting({ value: '{"w":[1]}', updated_at: 2000 })] })
    await pushNs(A, { ...empty, settings: [setting({ value: 'stale', updated_at: 1500 })] })
    const outA = await pullNs(A)
    expect(outA.settings).toHaveLength(1)
    expect(outA.settings[0]).toMatchObject({ id: 'fsrs', value: '{"w":[1]}' })
    expect(outA.settings[0].namespace).toBeUndefined()
    expect((await pullNs(B)).settings).toHaveLength(0)
    await pushNs(A, empty) // 舊 client 的 body 沒有 settings 這個 key
    expect((await pullNs(A)).settings).toHaveLength(1)
  })

  it('settings:兩個空間各有自己的 fsrs 設定,不會互相搶走(設定的 id 是固定名稱,不是 UUID)', async () => {
    const setting = (value: string, updated_at: number) => ({ id: 'fsrs', value, updated_at, deleted: 0 })
    await pushNs(A, { ...empty, settings: [setting('A 的參數', 1000)] })
    await pushNs(B, { ...empty, settings: [setting('B 的參數', 2000)] }) // B 比較新
    const a = (await pullNs(A)).settings
    const b = (await pullNs(B)).settings
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ id: 'fsrs', value: 'A 的參數' })
    expect(b[0]).toMatchObject({ id: 'fsrs', value: 'B 的參數' })
    // A 之後再改:照樣存得進去(以前會因為 B 的時間比較新而被擋掉)
    await pushNs(A, { ...empty, settings: [setting('A 改過', 1500)] })
    expect((await pullNs(A)).settings[0].value).toBe('A 改過')
  })

  it('settings:以前存的沒前綴的列照樣拉得到', async () => {
    await env.DB.batch([
      env.DB.prepare("UPDATE meta SET value = value + 1 WHERE key = 'seq'"),
      env.DB.prepare(`INSERT INTO settings (id, value, updated_at, deleted, namespace, server_seq)
        VALUES ('fsrs', '舊的', 500, 0, 'legacy', (SELECT value FROM meta WHERE key = 'seq'))`),
    ])
    const out = (await pullNs('legacy')).settings
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: 'fsrs', value: '舊的' })
  })

  it('push 忽略 client 送的 namespace,一律以 header 為準', async () => {
    await pushNs('rrrr-rrrr-rrrr', { ...empty, decks: [deck({ id: 'dx', namespace: 'ssss-ssss-ssss' })] })
    expect((await pullNs('rrrr-rrrr-rrrr')).decks.map((d: { id: string }) => d.id)).toEqual(['dx'])
    expect((await pullNs('ssss-ssss-ssss')).decks).toHaveLength(0)
  })

  // id 是全表共用的主鍵。以前同一個 id 以較新時間戳推進另一個空間,會把那一列從原本的空間搬走
  // (例如在另一台還原了這個空間的備份,再用新的金鑰開始同步)。現在不搬、回報給客戶端換新 id。
  it('id 已經是別的空間的:不搬走,回報 conflicts,原本的空間原封不動', async () => {
    await pushNs(A, { ...empty, decks: [deck({ id: 'shared', updated_at: 1000, name: 'A 的' })] })
    const res = await pushNs(B, { ...empty, decks: [deck({ id: 'shared', updated_at: 2000, name: 'B 的' })] })
    expect(res).toEqual({ ok: true, skipped: ['shared'], conflicts: { decks: ['shared'] } })
    const a = (await pullNs(A)).decks
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ id: 'shared', name: 'A 的', updated_at: 1000 })
    expect((await pullNs(B)).decks).toHaveLength(0)
  })

  it('參照了別的空間的列(牌組/字/卡片)也不存,同一次推送的其他列照常寫入', async () => {
    const note = (over: Record<string, unknown>) => ({
      id: 'n', deck_id: 'd', expression: '犬', reading: 'いぬ', meaning: '狗', accent: '', reversed: 0,
      updated_at: 1000, deleted: 0, ...over,
    })
    const card = (over: Record<string, unknown>) => ({
      id: 'c', note_id: 'n', deck_id: 'd', direction: 'forward', due: 1, stability: 1, difficulty: 5,
      elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: null,
      suspended: 0, updated_at: 1000, deleted: 0, ...over,
    })
    const log = (over: Record<string, unknown>) => ({
      id: 'l', card_id: 'c', rating: 3, state: 0, due: 1, stability: 1, difficulty: 5,
      elapsed_days: 0, last_elapsed_days: 0, scheduled_days: 1, reviewed_at: 999, ...over,
    })
    await pushNs(A, {
      decks: [deck({ id: 'dA' })], notes: [note({ id: 'nA', deck_id: 'dA' })],
      cards: [card({ id: 'cA', note_id: 'nA', deck_id: 'dA' })], review_logs: [log({ id: 'lA', card_id: 'cA' })],
    })
    const res = await pushNs(B, {
      decks: [deck({ id: 'dA', updated_at: 5000 }), deck({ id: 'dB' })],
      notes: [note({ id: 'nNew', deck_id: 'dA' }), note({ id: 'nB', deck_id: 'dB' })],
      cards: [card({ id: 'cNew', note_id: 'nA', deck_id: 'dB' }), card({ id: 'cB', note_id: 'nB', deck_id: 'dB' })],
      review_logs: [log({ id: 'lNew', card_id: 'cA' }), log({ id: 'lA', card_id: 'cB' })],
    })
    // 參照到的父列(nA、cA)也回報:客戶端那邊沒改過、沒推的父列,也要換 id 再連同子列推上來
    expect(res.conflicts).toEqual({ decks: ['dA'], notes: ['nA'], cards: ['cA'], review_logs: ['lA'] })
    expect([...res.skipped].sort()).toEqual(['cNew', 'dA', 'lA', 'lNew', 'nNew'])
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort()
    const b = await pullNs(B)
    expect(ids(b.decks)).toEqual(['dB'])
    expect(ids(b.notes)).toEqual(['nB'])
    expect(ids(b.cards)).toEqual(['cB'])
    expect(b.review_logs).toHaveLength(0)
    const a = await pullNs(A)
    expect(a.decks[0]).toMatchObject({ id: 'dA', updated_at: 1000 })
    expect(ids(a.notes)).toEqual(['nA'])
    expect(ids(a.cards)).toEqual(['cA'])
    expect(a.review_logs.map((l: { id: string; card_id: string }) => [l.id, l.card_id])).toEqual([['lA', 'cA']])
  })

  it('summary:空間裡沒刪除的牌組數與認得的牌組 id,別的空間不算', async () => {
    const summary = async (space: string) =>
      (await app.request('/api/sync/summary', { headers: { 'x-sync-space': space } }, env)).json()
    expect(await summary(A)).toEqual({ decks: 0, ids: [] })
    await pushNs(A, { ...empty, decks: [deck({ id: 'a1' }), deck({ id: 'a2' }), deck({ id: 'a3', deleted: 1 })] })
    await pushNs(B, { ...empty, decks: [deck({ id: 'b1' })] })
    const a = await summary(A) as { decks: number; ids: string[] }
    expect(a.decks).toBe(2)
    expect([...a.ids].sort()).toEqual(['a1', 'a2', 'a3']) // 刪掉的也算空間認得的
    expect(await summary(B)).toEqual({ decks: 1, ids: ['b1'] })
    expect(await summary('cccc-cccc-cccc')).toEqual({ decks: 0, ids: [] })
  })

  it('同一個空間裡重推自己的列不算衝突', async () => {
    await pushNs(A, { ...empty, decks: [deck({ id: 'mine', updated_at: 1000 })] })
    const res = await pushNs(A, { ...empty, decks: [deck({ id: 'mine', updated_at: 2000, name: '改過' })] })
    expect(res).toEqual({ ok: true, skipped: [] })
    expect((await pullNs(A)).decks[0].name).toBe('改過')
  })
})

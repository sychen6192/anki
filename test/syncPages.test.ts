import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db/db'
import { createDeck, createNote, moveNote, setNoteSuspended, softDeleteDeck, softDeleteNote, updateNote } from '../src/db/repo'
import { PULL_PAGE, reconcile, syncNow, type SyncResult } from '../src/lib/sync'
import { clearLocalData, setSyncSpace } from '../src/lib/space'
import type { CardRecord, NoteRecord } from '../shared/types'

type Row = Record<string, any>
const TABLES = ['decks', 'notes', 'cards', 'review_logs', 'settings'] as const

/** 會分頁的假伺服器(規則同 worker/index.ts 的 GET /api/sync);pageSize 是它一頁給幾列 */
function makeServer(pageSize: number) {
  const tables: Record<string, Map<string, Row>> = Object.fromEntries(TABLES.map((t) => [t, new Map()]))
  let seq = 0
  let restoredAt: number | undefined
  const requests: { since: number; limit: string | null }[] = []
  /** 第幾次 GET 要斷線(從 1 算) */
  let failAt = 0
  const put = (t: string, row: Row) => { tables[t].set(row.id, { ...row, server_seq: ++seq }) }
  const fetchFn = (async (input: any, init?: any) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      for (const t of TABLES) {
        for (const row of body[t] ?? []) {
          const ex = tables[t].get(row.id)
          if (t === 'review_logs' ? !ex : !ex || row.updated_at > ex.updated_at) put(t, row)
        }
      }
      return new Response(JSON.stringify({ ok: true, skipped: [] }))
    }
    const q = new URL(String(input), 'http://x').searchParams
    const since = Number(q.get('since'))
    requests.push({ since, limit: q.get('limit') })
    if (requests.length === failAt) return new Response('boom', { status: 500 })
    const after = Object.fromEntries(TABLES.map((t) => [t, [...tables[t].values()]
      .filter((r) => r.server_seq > since).sort((a, b) => a.server_seq - b.server_seq)]))
    const full = TABLES.filter((t) => after[t].length > pageSize)
    const end = full.length === 0 ? null : Math.min(...full.map((t) => after[t][pageSize - 1].server_seq))
    const out: Row = { seq: end ?? seq, ...(end !== null ? { more: true } : {}), restored_at: restoredAt }
    for (const t of TABLES) {
      out[t] = after[t].filter((r) => end === null || r.server_seq <= end).map(({ server_seq: _s, ...rest }) => rest)
    }
    return new Response(JSON.stringify(out))
  }) as typeof fetch
  return { fetchFn, tables, requests, put, failOn(n: number) { failAt = n }, restored(at?: number) { restoredAt = at }, seq: () => seq,
    /** 沒照腳本還原:計數器退回去,沒留下還原的時間 */
    rewind(n: number) { seq = n } }
}

const note = (id: string, deck: string, over: Partial<NoteRecord> = {}): NoteRecord => ({
  id, deck_id: deck, expression: id, reading: '', meaning: 'm', accent: '', example: '', reversed: 0,
  updated_at: 1000, deleted: 0, ...over,
})
const card = (id: string, noteId: string, deck: string, over: Partial<CardRecord> = {}): CardRecord => ({
  id, note_id: noteId, deck_id: deck, direction: 'forward', due: 1, stability: 1, difficulty: 5, elapsed_days: 0,
  scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: null, suspended: 0,
  updated_at: 1000, deleted: 0, ...over,
})
const log = (id: string, cardId: string) => ({
  id, card_id: cardId, rating: 3, state: 2, due: 1, stability: 1, difficulty: 5, elapsed_days: 0,
  last_elapsed_days: 0, scheduled_days: 0, reviewed_at: 1000,
})

beforeEach(async () => {
  await db.delete()
  await db.open()
  await setSyncSpace('testkey')
})

describe('分頁下載', () => {
  it('一頁裝不下就接著拉到完;每頁都帶上次的游標與筆數上限', async () => {
    const server = makeServer(3)
    server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
    for (let i = 0; i < 10; i++) {
      server.put('notes', note(`n${i}`, 'd1'))
      server.put('cards', card(`c${i}`, `n${i}`, 'd1'))
    }
    for (let i = 0; i < 20; i++) server.put('review_logs', log(`l${i}`, `c${i % 10}`))
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    expect(server.requests.length).toBeGreaterThan(5)
    expect(server.requests.every((r) => r.limit === String(PULL_PAGE))).toBe(true)
    // 每一頁都從上一頁停下來的地方接著拉
    const cursors = server.requests.map((r) => r.since)
    expect(cursors).toEqual([...cursors].sort((a, b) => a - b))
    expect(new Set(cursors).size).toBe(cursors.length)
    expect(await db.notes.count()).toBe(10)
    expect(await db.cards.count()).toBe(10)
    expect(await db.review_logs.count()).toBe(20)
    expect((await db.meta.get('sync_cursor'))!.value).toBe(server.seq())
    expect(await db.meta.get('last_sync_at')).toBeDefined()
  })

  it('中途斷線:併進來的留著、不算同步成功;下次從斷的那一頁接著拉', async () => {
    const server = makeServer(4)
    server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
    for (let i = 0; i < 12; i++) server.put('notes', note(`n${i}`, 'd1'))
    server.failOn(2)
    const first = await syncNow(server.fetchFn)
    expect(first.ok).toBe(false)
    const got = await db.notes.count()
    expect(got).toBeGreaterThan(0)
    expect(got).toBeLessThan(12)
    expect(await db.meta.get('last_sync_at')).toBeUndefined()
    const cursor = (await db.meta.get('sync_cursor'))!.value
    const seen = server.requests.length
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    expect(server.requests[seen].since).toBe(cursor)
    expect(await db.notes.count()).toBe(12)
  })

  it('伺服器還原過:剛加入的裝置中途斷線,照樣從斷的那一頁接著拉;推過東西的核對到一半斷線,就從頭核對', async () => {
    const server = makeServer(4)
    server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
    for (let i = 0; i < 12; i++) server.put('notes', note(`n${i}`, 'd1'))
    server.restored(100)
    /** 拉到第二頁斷線、再同步一次;回傳第二次從哪裡開始 */
    const interrupted = async (at: number) => {
      server.failOn(server.requests.length + at)
      expect((await syncNow(server.fetchFn)).ok).toBe(false)
      const seen = server.requests.length
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      return server.requests[seen].since
    }
    expect(await interrupted(2)).toBeGreaterThan(0)
    expect(await db.notes.count()).toBe(12)

    server.tables.notes.delete('n3') // 又還原一次,這台有的它沒有了
    server.restored(200)
    expect(await interrupted(3)).toBe(0) // 第 1 次:發現還原過;第 2、3 次:從頭拉的前兩頁
    expect(server.tables.notes.has('n3')).toBe(true)
    // 核對完就好了,之後照常只拉新的;伺服器換回沒有這一欄的舊版也一樣
    for (const at of [200, undefined]) {
      server.restored(at)
      const seen = server.requests.length
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      expect(server.requests.slice(seen).map((r) => r.since > 0)).toEqual([true])
    }
  })

  describe('伺服器還原過,核對到一半又有別的同步開始(複習時每一兩分鐘一次)', () => {
    /** 這台有 12 個字,伺服器還原到還沒有 n3 的時候 */
    async function restoredServer() {
      const server = makeServer(4)
      server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
      for (let i = 0; i < 12; i++) server.put('notes', note(`n${i}`, 'd1'))
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      server.tables.notes.delete('n3')
      server.restored(100)
      server.requests.length = 0
      return server
    }
    afterEach(() => { vi.useRealTimers() })

    it('讓先開始的那個做完,不會每次都從頭來(全部加起來超過一分鐘也一樣)', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
      const server = await restoredServer()
      const others: SyncResult[] = []
      let nested = false
      const fetchFn = (async (input: any, init?: any) => {
        if (init?.method !== 'POST' && String(input).includes('since=') && server.requests.length > 0 && !nested) {
          vi.setSystemTime(Date.now() + 40_000) // 網路很慢,一頁要抓 40 秒
          nested = true
          others.push(await syncNow(server.fetchFn))
          nested = false
        }
        return server.fetchFn(input, init)
      }) as typeof fetch
      expect(await syncNow(fetchFn)).toEqual({ ok: true })
      expect(others.length).toBeGreaterThan(2)
      expect(others.every((r) => !r.ok && r.reason === 'busy')).toBe(true)
      // 發現還原過的那一次,接著從頭一頁一頁拉完,每一頁只抓一次
      expect(server.requests.map((r) => r.since)).toEqual([13, 0, 6, 10])
      expect(server.tables.notes.has('n3')).toBe(true)
    })

    it('先開始的那個停住了(分頁關掉、網路卡死):一分鐘沒有進度就換人從頭做', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
      const server = await restoredServer()
      const stuck = (async (input: any, init?: any) => (
        String(input).includes('since=6') ? new Promise<Response>(() => {}) : server.fetchFn(input, init)
      )) as typeof fetch
      void syncNow(stuck)
      await vi.waitFor(async () => expect((await db.meta.get('sync_cursor'))?.value).toBe(6))
      expect(await syncNow(server.fetchFn)).toMatchObject({ ok: false, reason: 'busy' })
      vi.setSystemTime(Date.now() + 61_000)
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      expect(server.tables.notes.has('n3')).toBe(true)
    })

    it('兩個同時發現還原過:只有一個從頭核對,晚收到回應的不會又把它歸零', async () => {
      const server = makeServer(4)
      server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
      for (let i = 0; i < 12; i++) server.put('notes', note(`n${i}`, 'd1'))
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      // 直接用 wrangler 還原到只有前 9 個字的時候:每次都看得出計數器比這台的小
      for (const id of ['n9', 'n10', 'n11']) server.tables.notes.delete(id)
      server.rewind(10)
      server.requests.length = 0
      let arrive = () => {}
      const late = syncNow((async (input: any, init?: any) => {
        const res = await server.fetchFn(input, init)
        if (String(input).includes('since=13')) await new Promise<void>((r) => { arrive = r })
        return res
      }) as typeof fetch)
      await vi.waitFor(() => expect(server.requests).toHaveLength(1))
      const first = syncNow((async (input: any, init?: any) => {
        if (String(input).includes('since=5')) { arrive(); await late }
        return server.fetchFn(input, init)
      }) as typeof fetch)
      expect(await first).toEqual({ ok: true })
      expect(await late).toMatchObject({ ok: false, reason: 'busy' })
      expect(server.requests.map((r) => r.since)).toEqual([13, 13, 0, 5, 9])
      expect(server.tables.notes.size).toBe(12)
    })

    it.each([
      ['清空這台重新下載', () => clearLocalData()],
      ['換金鑰', () => setSyncSpace('otherkey')],
    ])('核對到一半%s:之前那次不算數了,新的馬上開始', async (_, reset) => {
      const server = await restoredServer()
      let release = () => {}
      const slow = (async (input: any, init?: any) => {
        if (String(input).includes('since=6')) await new Promise<void>((r) => { release = r })
        return server.fetchFn(input, init)
      }) as typeof fetch
      const first = syncNow(slow)
      await vi.waitFor(async () => expect((await db.meta.get('sync_cursor'))?.value).toBe(6))
      await reset()
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      release()
      await first
      expect(await db.notes.count()).toBe(11)
      // 之後照常
      server.put('notes', note('n99', 'd1'))
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      expect(await db.notes.count()).toBe(12)
    })
  })

  it('今天的上傳額度用完了:別台的照樣拉下來,最後才說沒傳上去', async () => {
    const server = makeServer(100)
    const deck = await createDeck('A')
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    server.put('notes', note('別台加的', deck.id))
    await createNote(deck.id, { expression: '這台加的', reading: '', meaning: 'm', accent: '', reversed: false })
    const limited = (async (input: any, init?: any) => (init?.method === 'POST'
      ? new Response('{"error":"daily limit"}', { status: 429, headers: { 'retry-after': '40000' } })
      : server.fetchFn(input, init))) as typeof fetch
    expect(await syncNow(limited)).toMatchObject({ ok: false, error: expect.stringContaining('(daily limit)') })
    expect(await db.notes.get('別台加的')).toBeDefined()
    expect((await db.meta.get('sync_error'))?.value).toContain('(daily limit)')
    // 隔天額度回來了:沒傳的補上去
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    expect([...server.tables.notes.values()].map((n) => n.expression).sort()).toEqual(['別台加的', '這台加的'].sort())
    expect(await db.meta.get('sync_error')).toBeUndefined()
  })

  it('牌組的墓碑和「字已經搬到別副」落在不同頁:搬走的字不會跟著牌組一起刪掉', async () => {
    const server = makeServer(1)
    // 併牌組、或把字搬走之後刪掉舊牌組:墓碑先到,搬過去的字在後面幾頁
    server.put('decks', { id: 'old', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
    server.put('notes', note('n1', 'old'))
    server.put('cards', card('c1', 'n1', 'old'))
    await syncNow(server.fetchFn)
    server.put('decks', { id: 'old', name: 'A', new_per_day: 20, updated_at: 2000, deleted: 1 })
    server.put('decks', { id: 'new', name: 'B', new_per_day: 20, updated_at: 2000, deleted: 0 })
    server.put('notes', note('n1', 'new', { updated_at: 2000 }))
    server.put('cards', card('c1', 'n1', 'new', { updated_at: 2000 }))
    // 拉到一半斷線,下一次才拉完:中間不能先收斂
    server.failOn(server.requests.length + 2)
    expect((await syncNow(server.fetchFn)).ok).toBe(false)
    expect((await db.decks.get('old'))!.deleted).toBe(1)
    expect((await db.notes.get('n1'))!.deleted).toBe(0)
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    expect(await db.notes.get('n1')).toMatchObject({ deck_id: 'new', deleted: 0, dirty: 0 })
    expect(await db.cards.get('c1')).toMatchObject({ deck_id: 'new', deleted: 0, dirty: 0 })
  })

  it('牌組刪掉、字沒有搬走的,分很多頁拉完之後照樣一起收掉(中途斷線也不會漏)', async () => {
    const server = makeServer(1)
    server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
    server.put('notes', note('n1', 'd1'))
    server.put('cards', card('c1', 'n1', 'd1'))
    await syncNow(server.fetchFn)
    // 別台刪了牌組;另一台同時改了底下的字(比較新,贏過墓碑)
    server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 2000, deleted: 1 })
    server.put('notes', note('n1', 'd1', { updated_at: 3000, meaning: '改過' }))
    server.put('settings', { id: 'x', value: '{}', updated_at: 1, deleted: 0 })
    server.put('settings', { id: 'y', value: '{}', updated_at: 1, deleted: 0 })
    server.failOn(server.requests.length + 2)
    expect((await syncNow(server.fetchFn)).ok).toBe(false)
    expect((await db.notes.get('n1'))!.deleted).toBe(0) // 還沒拉完,先不收斂
    // 之後拉到的頁只剩設定,沒有牌組與字 —— 靠記下來的旗標知道還欠一次收斂
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    expect((await db.notes.get('n1'))!.deleted).toBe(2)
    expect((await db.cards.get('c1'))!.deleted).toBe(1)
  })

  it('舊版伺服器不分頁(沒有 more):一次拿完就好', async () => {
    const server = makeServer(1000)
    server.put('decks', { id: 'd1', name: 'A', new_per_day: 20, updated_at: 1000, deleted: 0 })
    expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
    expect(server.requests.length).toBe(1)
  })

  it('伺服器說還有下一頁、游標卻沒前進:報錯,不會一直抓同一頁', async () => {
    let n = 0
    const stuck = (async () => {
      if (++n > 5) throw new Error('抓太多次')
      return new Response(JSON.stringify({ decks: [], notes: [], cards: [], review_logs: [], settings: [], seq: 0, more: true }))
    }) as unknown as typeof fetch
    const r = await syncNow(stuck)
    expect(r.ok).toBe(false)
    expect(n).toBe(1)
  })
})

describe('整批合併', () => {
  it('還沒更新的伺服器沒有例句欄位:本機的例句不會被洗掉;新的字記成「不知道」,不是空白', async () => {
    const server = makeServer(1000)
    const deck = await createDeck('A')
    const n = await createNote(deck.id, { expression: '犬', reading: 'いぬ', meaning: '狗', reversed: false, accent: '', example: '犬がいる。' })
    await syncNow(server.fetchFn)
    const { example: _e, server_seq: _s, ...bare } = server.tables.notes.get(n.id)!
    server.put('notes', { ...bare, meaning: '小狗', updated_at: Date.now() + 60_000 })
    const { example: _e2, ...fresh } = note('other', deck.id)
    server.put('notes', fresh)
    await syncNow(server.fetchFn)
    expect(await db.notes.get(n.id)).toMatchObject({ meaning: '小狗', example: '犬がいる。', dirty: 0 })
    expect('example' in (await db.notes.get('other'))!).toBe(false)
  })

  it('本機還沒推上去的複習紀錄,別的分頁先推過了:不動它的 dirty', async () => {
    const server = makeServer(1000)
    await db.review_logs.add({ ...log('l1', 'c1'), dirty: 1 })
    server.put('review_logs', log('l1', 'c1'))
    server.put('review_logs', log('l2', 'c1'))
    const pullOnly = ((input: any, init?: any) => (init?.method === 'POST'
      ? Promise.resolve(new Response(JSON.stringify({ ok: true, skipped: ['l1'] }))) : server.fetchFn(input, init))) as typeof fetch
    await syncNow(pullOnly)
    expect((await db.review_logs.get('l1'))!.dirty).toBe(1)
    expect((await db.review_logs.get('l2'))!.dirty).toBe(0)
  })
})

describe('只查動到的字也收斂得乾淨', () => {
  // 固定種子的亂數:兩台各自亂改一通再輪流同步,每次同步完整張表再查一遍都不該還有東西要修
  it.each([1, 2, 3, 4, 5, 6])('兩台亂改之後,同步完沒有殘骸(種子 %i)', async (seed) => {
    let x = seed * 7919
    const rand = () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff }
    const pick = <T,>(xs: T[]): T | undefined => xs[Math.floor(rand() * xs.length)]
    const server = makeServer(5)
    // 一台一份本機資料:換台就把整個資料庫的內容存起來、換成另一台的
    const devices: Record<string, unknown[]>[] = [{}, {}]
    const load = async (d: number) => {
      for (const t of db.tables) { await t.clear(); await t.bulkPut((devices[d][t.name] ?? []) as never[]) }
      if (!(await db.meta.get('sync_space'))) await db.meta.put({ key: 'sync_space', value: 'testkey' })
    }
    const save = async (d: number) => { for (const t of db.tables) devices[d][t.name] = await t.toArray() }
    const mutate = async () => {
      const decks = await db.decks.filter((d) => !d.deleted).toArray()
      const notes = await db.notes.filter((n) => !n.deleted).toArray()
      const deck = pick(decks)
      const n = pick(notes)
      const r = rand()
      if (deck === undefined || r < 0.1) await createDeck(`D${Math.floor(rand() * 99)}`)
      else if (n === undefined || r < 0.4) await createNote(deck.id, { expression: 'w', reading: '', meaning: 'm', reversed: rand() < 0.3, accent: '' })
      else if (r < 0.55) await updateNote(n.id, { reversed: true })
      else if (r < 0.65) await updateNote(n.id, { reversed: false, meaning: 'x' })
      else if (r < 0.75) await moveNote(n.id, deck.id)
      else if (r < 0.85) await softDeleteNote(n.id)
      else if (r < 0.92) await setNoteSuspended(n.id, 2)
      else await softDeleteDeck(deck.id)
    }
    for (let round = 0; round < 8; round++) {
      const d = round % 2
      await load(d)
      for (let i = 0; i < 6; i++) await mutate()
      expect(await syncNow(server.fetchFn)).toEqual({ ok: true })
      const before = await db.cards.where('dirty').equals(1).count()
      // 整張表看一遍:沒有東西要修
      expect(await reconcile()).toBe(0)
      expect(await db.cards.where('dirty').equals(1).count()).toBe(before)
      await save(d)
    }
    // 兩台再各同步兩次就會一模一樣
    for (const d of [0, 1, 0, 1]) { await load(d); await syncNow(server.fetchFn); await save(d) }
    // deleted_seen_at 是每台自己記的
    const view = (rows: unknown[]) => (rows as { id: string; deleted_seen_at?: number }[])
      .map(({ deleted_seen_at: _s, ...r }) => r).sort((a, b) => (a.id < b.id ? -1 : 1))
    for (const t of ['decks', 'notes', 'cards']) expect(view(devices[0][t]), t).toEqual(view(devices[1][t]))
  })
})

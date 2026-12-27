import { afterEach, beforeEach, vi } from 'vitest'
import { TRASH_DAYS } from '../shared/limits'
import { db } from '../src/db/db'
import { syncNow, type SyncResult } from '../src/lib/sync'

/**
 * 好幾台裝置共用一個空間的模擬:一台一份本機資料,換台就把整個資料庫的內容換掉。
 * 伺服器的規則和 worker/index.ts 一樣:一列一列寫、刪掉的牌組最後;時間一樣或較舊的不收;沒帶的欄位留著原本的;依 seq 分頁。
 * 時鐘和 id 都是固定的,同一個種子每次跑都一模一樣。
 */
export type Row = Record<string, any>
const TABLES = ['decks', 'notes', 'cards', 'review_logs', 'settings'] as const
type TableName = (typeof TABLES)[number]
/** 每台自己記的、不拿來比的欄位 */
const LOCAL_ONLY = ['dirty', 'deleted_seen_at', 'server_seq']
const TEXT = ['name', 'expression', 'reading', 'meaning', 'accent', 'example']

export const MIN = 60_000
export const DAY = 24 * 60 * MIN
const START = Date.UTC(2027, 0, 5, 12)

let clock = START
let skew = 0
/** 目前這台的時鐘 */
export const now = () => clock + skew
export const wait = (ms: number) => { clock += ms }

export type Random = () => number
/** 固定種子的亂數(mulberry32) */
export function random(seed: number): Random {
  let a = Math.imul(seed, 0x9e3779b1)
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 放在 describe 裡:每個測試前把資料庫清空、換上固定的時鐘與 id */
export function useDevices(): void {
  beforeEach(async () => {
    clock = START
    skew = 0
    await db.delete()
    await db.open()
    vi.spyOn(Date, 'now').mockImplementation(now)
    seedIds(1)
  })
  afterEach(() => { vi.restoreAllMocks() })
}
export function seedIds(seed: number): void {
  const rand = random(seed)
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('')
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`)
}

export interface SpaceOptions {
  devices: number
  /** 每台的時鐘快多少 */
  skews?: number[]
  /** 給了就會分頁、斷線:請求沒送到、回應沒收到、寫到一半斷掉、過一陣子才送到 */
  random?: Random
}

export function makeSpace(opts: SpaceOptions) {
  const tables = Object.fromEntries(TABLES.map((t) => [t, new Map<string, Row>()])) as Record<TableName, Map<string, Row>>
  const pushes: Row[] = []
  const late: Row[] = []
  let seq = 0
  let restoredAt = 0
  let { random: rand } = opts

  /** part:寫到幾成就斷了 */
  const write = (body: Row, part = 1): void => {
    const all = TABLES.flatMap((t) => ((body[t] ?? []) as Row[]).map((row) => ({ t, row })))
    const dead = (x: { t: TableName; row: Row }) => x.t === 'decks' && x.row.deleted !== 0
    const rows = [...all.filter((x) => !dead(x)), ...all.filter(dead)]
    for (const { t, row } of rows.slice(0, Math.floor(rows.length * part))) {
      const old = tables[t].get(row.id)
      seq++
      if (t === 'review_logs' ? old === undefined : old === undefined || row.updated_at > old.updated_at) {
        tables[t].set(row.id, { ...(t === 'notes' ? { example: '' } : {}), ...old, ...row, server_seq: seq })
      }
    }
  }
  const read = (since: number): Row => {
    const size = rand === undefined ? 1000 : 1 + Math.floor(rand() * 8)
    const rows = (t: TableName) => [...tables[t].values()].filter((r) => r.server_seq > since)
      .sort((a, b) => a.server_seq - b.server_seq)
    const ends = TABLES.filter((t) => rows(t).length > size).map((t) => rows(t)[size - 1].server_seq as number)
    const end = ends.length > 0 ? Math.min(...ends) : null
    return {
      ...Object.fromEntries(TABLES.map((t) => [t, rows(t).filter((r) => end === null || r.server_seq <= end)
        .map(({ server_seq: _s, ...r }) => r)])),
      seq: end ?? seq, ...(end === null ? {} : { more: true }), ...(restoredAt === 0 ? {} : { restored_at: restoredAt }),
    }
  }
  const failed = () => new Response('', { status: 400 }) // 4xx:客戶端不會自己等一下重試,測試不必等
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.method === 'POST' ? JSON.parse(String(init.body)) as Row : null
    while (rand !== undefined && late.length > 0 && rand() < 0.5) write(late.shift()!)
    const r = rand?.() ?? 1
    if (r < 0.03) return failed()
    if (body === null) return new Response(JSON.stringify(read(Number(new URL(String(input), 'http://x').searchParams.get('since')))))
    if (r < 0.06) { late.push(body); return failed() }
    if (r < 0.12) { write(body, rand!()); return failed() }
    pushes.push(body)
    write(body)
    return r < 0.15 ? failed() : new Response(JSON.stringify({ ok: true, skipped: [] }))
  }) as typeof fetch

  const stored: Record<string, unknown[]>[] = Array.from({ length: opts.devices }, () => ({}))
  let current = -1
  /** 換到第幾台(從 0 起) */
  const on = async (d: number): Promise<void> => {
    if (d === current) return
    if (current >= 0) for (const t of db.tables) stored[current][t.name] = await t.toArray()
    await db.transaction('rw', db.tables, async () => {
      for (const t of db.tables) { await t.clear(); await t.bulkPut((stored[d][t.name] ?? []) as never[]) }
      if (await db.meta.get('sync_space') === undefined) await db.meta.put({ key: 'sync_space', value: 'testkey' })
    })
    current = d
    skew = opts.skews?.[d] ?? 0
  }
  /** 換到那台、同步一次 */
  const sync = async (d: number): Promise<SyncResult> => { await on(d); return syncNow(fetchFn) }
  /** 不再斷線,每台輪流同步幾輪 */
  const settle = async (rounds = 4): Promise<void> => {
    rand = undefined
    for (const body of late.splice(0)) write(body)
    for (let i = 0; i < rounds; i++) {
      for (let d = 0; d < opts.devices; d++) {
        wait(MIN)
        const r = await sync(d)
        if (!r.ok) throw new Error(JSON.stringify(r))
      }
    }
  }
  /** 每台與伺服器各自的內容,依 id 排好。只有某台才有的欄位拿掉;刪掉的列不比文字(伺服器會清掉) */
  const views = async (): Promise<Record<string, Record<string, Row[]>>> => {
    const back = current
    const out: Record<string, Record<string, Row[]>> = { 伺服器: Object.fromEntries(
      (['decks', 'notes', 'cards'] as const).map((t) => [t, shared([...tables[t].values()])])) }
    for (let d = 0; d < opts.devices; d++) {
      await on(d)
      out[`第 ${d + 1} 台`] = {
        decks: shared(await db.decks.toArray()), notes: shared(await db.notes.toArray()), cards: shared(await db.cards.toArray()),
      }
    }
    await on(back)
    return out
  }
  /** 伺服器每天的清理(worker/cleanup.ts):刪掉超過 30 天的清掉文字,時間不動 */
  const purge = (): void => {
    for (const t of ['decks', 'notes'] as const) {
      for (const r of tables[t].values()) {
        if (r.deleted !== 0 && r.updated_at < clock - TRASH_DAYS * DAY) for (const k of TEXT) if (k in r) r[k] = ''
      }
    }
  }
  /**
   * 記下伺服器現在的樣子,之後可以還原到這裡(D1 的 Time Travel)。還原時照 scripts/restore-db.mjs 記下時間、
   * 計數器不退回去;byScript = false 是直接還原、什麼都沒做的
   */
  const backup = (): ((byScript?: boolean) => void) => {
    const then = structuredClone(tables)
    const at = seq
    return (byScript = true) => {
      for (const t of TABLES) {
        tables[t].clear()
        for (const [id, row] of then[t]) tables[t].set(id, { ...row })
      }
      if (byScript) restoredAt = Math.max(restoredAt + 1, Math.floor(clock / 1000))
      else seq = at
    }
  }
  return { on, sync, settle, views, purge, backup, fetchFn, tables, pushes }
}

const shared = (rows: Row[]): Row[] => rows
  .map((r) => Object.fromEntries(Object.entries({ ...r, ...('expression' in r ? { example: r.example ?? '' } : {}) })
    .filter(([k]) => !LOCAL_ONLY.includes(k) && !(r.deleted && TEXT.includes(k))).sort()))
  .sort((a, b) => (a.id < b.id ? -1 : 1))

/**
 * 目前這台的資料有沒有對不上的地方。done:全部同步完了(還沒完的話,別台可能只推了一半 —— 字先到、卡片還沒)
 */
export async function problems(done = false): Promise<string[]> {
  const out = new Set<string>()
  const decks = new Map((await db.decks.toArray()).map((d) => [d.id, d]))
  const cards = await db.cards.toArray()
  const notes = new Map((await db.notes.toArray()).map((n) => [n.id, n]))
  for (const c of cards) {
    const n = notes.get(c.note_id)
    if (n === undefined) { out.add('卡片沒有字'); continue }
    if (c.deck_id !== n.deck_id) out.add('卡片和字在不同的牌組')
    if (n.deleted && !c.deleted) out.add('字刪了,卡片還在')
  }
  for (const n of notes.values()) {
    const deck = decks.get(n.deck_id)
    if (!n.deleted && deck?.deleted) out.add('牌組刪了,字還在')
    if (n.deleted === 2 && n.expression !== '' && deck !== undefined && !deck.deleted) out.add('牌組還在,跟著它刪的字沒有回來')
    if (n.deleted) continue
    if (n.expression === '') out.add('還在的字沒有內容')
    for (const direction of ['forward', 'reverse'] as const) {
      const mine = cards.filter((c) => c.note_id === n.id && c.direction === direction)
      const live = mine.filter((c) => !c.deleted).length
      if (live > 1) out.add('同一個方向有兩張卡')
      const wanted = direction === 'forward' || n.reversed === 1
      if (!wanted && live > 0) out.add('反向卡關掉了還在')
      if (wanted && live === 0 && (done || mine.length > 0)) out.add('字還在,卡片不見了')
    }
  }
  return [...out]
}

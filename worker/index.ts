import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type {
  CardRecord, ConflictTable, DeckRecord, NoteRecord, ReviewLogRecord, SettingRecord, SyncPush, SyncPullResponse,
  SyncPushResponse,
} from '../shared/types'
import { isStandardSyncKey } from '../shared/syncKey'
import { MAX_FIELD_CHARS, SHARE_DAYS } from '../shared/limits'
import { derivedId } from '../shared/derivedId'
import { secondsToNextDay, spendUpload } from './budget'
import { cleanup } from './cleanup'
import { parseReminder, pushPublicKey, removeReminder, saveReminder, sendReminders } from './reminders'

/** 限流器(wrangler.jsonc 的 ratelimits)。每一種的次數與時間窗不同,所以各自一個綁定 */
type LimiterName =
  | 'SYNC_LIMITER' | 'SUMMARY_LIMITER' | 'LEGACY_KEY_LIMITER' | 'SHARE_CREATE_LIMITER' | 'SHARE_READ_LIMITER' | 'ACCENT_LIMITER'
  | 'REMINDER_LIMITER' | 'ERROR_LIMITER'

export type Env = {
  DB: D1Database
  ASSETS: Fetcher
} & Partial<Record<LimiterName, RateLimit>>

type AppContext = Context<{ Bindings: Env }>

const app = new Hono<{ Bindings: Env }>()

// 不明錯誤回結構化 JSON,別讓 Hono 吐 HTML 500(客戶端要能 parse)
app.onError((err, c) => {
  console.error(JSON.stringify({ level: 'error', path: c.req.path, message: err.message }))
  return c.json({ error: 'internal error' }, 500)
})

// 之後要上鎖:`wrangler secret put SYNC_TOKEN` 並取消下段註解(Env 加 SYNC_TOKEN: string)。
// 注意用 timingSafeEqual 而非 !==,避免逐字比對的時間差洩漏。
// app.use('/api/*', async (c, next) => {
//   const enc = new TextEncoder()
//   const got = enc.encode(c.req.header('x-sync-token') ?? '')
//   const want = enc.encode(c.env.SYNC_TOKEN)
//   const ok = got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want)
//   if (!ok) return c.text('unauthorized', 401)
//   await next()
// })

// API 的回應一律不快取:同一個網址(/api/sync/summary、/api/sync?since=0)依 x-sync-space 是不同空間的資料,
// 而 410 這類狀態碼瀏覽器預設可以快取 —— 實測 Chrome 會拿刪過的金鑰收到的 410 去回答下一組金鑰的請求
app.use('/api/*', async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
  // 回應裡有使用者輸入的文字(分享的牌組):直接在瀏覽器打開也只當資料看。頁面的標頭在 public/_headers
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
})

/**
 * 一個請求的內容最大多少。最大的是推送:客戶端每批最多 200 列、約 1 MB(見 src/lib/sync.ts 的 PUSH_CHUNK_*),留好幾倍的餘裕。
 * 讀到上限就停,沒帶 Content-Length(分塊傳送)的也擋得住 —— 不然一個請求可以有 100 MB,把 Worker 的記憶體用光
 */
const MAX_BODY_BYTES = 4_000_000
const tooLarge = (c: Context): Response => c.json({ error: 'payload too large' }, 413)
app.use('/api/*', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }))

// ---------- 限流 ----------
// API 不用登入,誰都能打:沒有限流的話,一支腳本就能猜金鑰、把 D1 灌爆(帳單)、拿分享當免費的檔案空間。
// 依來源 IP 計數(Cloudflare 的 Rate Limiting binding,計數在各機房、最終一致:是煞車不是精確的配額)。
// 各端點的量見 wrangler.jsonc;正常使用碰不到 —— 用戶端遇到 429 會照 Retry-After 等一下再送(見 src/lib/sync.ts)。

/**
 * 計數用的 key:IPv4 用整個位址;IPv6 只取前 64 位元 —— 一般一戶分到一整段 /64,
 * 用完整位址的話換個尾碼就是新的一份額度。
 */
export function rateLimitKey(ip: string): string {
  if (!ip.includes(':')) return ip
  // 寫成 IPv6 的 IPv4(::ffff:1.2.3.4):照 IPv4 算,不然全部擠進同一個 0:0:0:0 的額度
  if (ip.includes('.')) return ip.slice(ip.lastIndexOf(':') + 1)
  const [head, tail = ''] = ip.toLowerCase().split('::')
  const left = head === '' ? [] : head.split(':')
  const right = ip.includes('::') && tail !== '' ? tail.split(':') : []
  const groups = ip.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64'
}

/**
 * 這個請求算在哪個來源的額度裡。拿不到來源 IP(worker 測試)或來源是本機時回 null,不限:
 * 線上一定有 cf-connecting-ip,也不會是 127.0.0.1;wrangler dev 會模擬限流器、把所有本機請求都算成 127.0.0.1,
 * 不跳過的話,本機測試一分鐘輸入金鑰超過 20 次就被擋。
 */
function sourceOf(c: AppContext): string | null {
  const ip = c.req.header('cf-connecting-ip')
  return ip === undefined || ip === '' || ip === '127.0.0.1' || ip === '::1' ? null : rateLimitKey(ip)
}

/** 這個請求超過額度了嗎。限流器自己出錯就放行:它壞掉不該連同步一起擋掉 */
async function overLimit(c: AppContext, name: LimiterName): Promise<boolean> {
  const limiter = c.env[name]
  const who = sourceOf(c)
  if (limiter === undefined || who === null) return false
  try {
    return !(await limiter.limit({ key: who })).success
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', path: c.req.path, message: `rate limiter: ${String(err)}` }))
    return false
  }
}

/** 超過額度回 429,帶 Retry-After(秒,與該限流器的時間窗一致) */
const limit = (name: LimiterName, retryAfterSec: number): MiddlewareHandler<{ Bindings: Env }> => async (c, next) => {
  if (await overLimit(c, name)) {
    c.header('Retry-After', String(retryAfterSec))
    return c.json({ error: 'too many requests' }, 429)
  }
  await next()
}

/**
 * 會寫進資料庫的內容先扣每天的上傳額度(見 worker/budget.ts),用完回 429 的 Response,還有回 null。
 * 只管上傳:額度用完的人照樣拉得到資料、刪得掉雲端的東西。記不了的話放行,同限流器
 */
async function overDailyUpload(c: AppContext, bytes: number, rows: number): Promise<Response | null> {
  const who = sourceOf(c)
  if (who === null) return null
  try {
    if (await spendUpload(c.env.DB, who, bytes, rows)) return null
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', path: c.req.path, message: `upload budget: ${String(err)}` }))
    return null
  }
  // 有人在灌資料的話,在 Cloudflare 的紀錄裡看得到是哪個 IP
  console.warn(JSON.stringify({ level: 'warn', path: c.req.path, message: 'daily upload limit', who }))
  c.header('Retry-After', String(secondsToNextDay()))
  return c.json({ error: 'daily limit' }, 429)
}

// 監看服務用這個看網站還活著嗎:順便問資料庫一句,資料庫連不上時回 500,不是一切正常
app.get('/api/health', limit('SYNC_LIMITER', 10), async (c) => {
  await c.env.DB.prepare("SELECT value FROM meta WHERE key = 'seq'").first()
  return c.json({ ok: true })
})

// ---------- 使用者裝置上的錯誤 ----------

/** 一份回報最多多大:正常不到 2 KB */
const MAX_REPORT_BYTES = 8_000
const textOf = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')

/**
 * App 在使用者的裝置上出錯時送來(src/lib/errorReport.ts;整個 App 沒跑起來時是 public/boot.js)。
 * 只印成一行,和伺服器自己的錯誤在同一個地方看;不存進資料庫,也不和同步的資料連在一起。
 * 誰都能送,所以只收認得的欄位、限制長度
 */
app.post('/api/errors', limit('ERROR_LIMITER', 60), bodyLimit({ maxSize: MAX_REPORT_BYTES, onError: tooLarge }), async (c) => {
  const r = await c.req.json().catch(() => null) as Record<string, unknown> | null
  if (r === null || typeof r !== 'object' || textOf(r.name, 1) === '') return c.json({ error: 'invalid report' }, 400)
  const placesOf = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, 12) : []).filter((f) => typeof f === 'string' && f.length < 120 && /^[\w.-]+:\d+:\d+$/.test(f))
  console.error(JSON.stringify({
    level: 'error', source: 'app',
    kind: textOf(r.kind, 20), page: textOf(r.page, 40), name: textOf(r.name, 60), message: textOf(r.message, 300),
    stack: placesOf(r.stack), component: placesOf(r.component),
    version: textOf(r.version, 40), standalone: r.standalone === true, browser: textOf(c.req.header('user-agent'), 300),
  }))
  return c.body(null, 204)
})

const TABLE_COLS = {
  decks: ['id', 'name', 'new_per_day', 'updated_at', 'deleted', 'namespace'],
  notes: ['id', 'deck_id', 'expression', 'reading', 'meaning', 'accent', 'example', 'reversed', 'updated_at', 'deleted',
    'namespace'],
  cards: ['id', 'note_id', 'deck_id', 'direction', 'due', 'stability', 'difficulty',
    'elapsed_days', 'scheduled_days', 'learning_steps', 'reps', 'lapses', 'state',
    'last_review', 'suspended', 'updated_at', 'deleted', 'namespace'],
  review_logs: ['id', 'card_id', 'rating', 'state', 'due', 'stability', 'difficulty',
    'elapsed_days', 'last_elapsed_days', 'scheduled_days', 'reviewed_at', 'namespace'],
  settings: ['id', 'value', 'updated_at', 'deleted', 'namespace'],
} as const

// 後來才加的欄位:舊 client 推上來的列沒有。新的一列補預設值(這幾欄都是 NOT NULL);
// 已經有的那一列則留著原本的值不動(見 writeRow)—— 手機還沒更新的人改了一個字,
// 不該把電腦上寫好的例句洗掉、把標成「已經會了」的卡放回佇列。
// 其餘欄位缺值仍走 null(例如 cards.last_review 本來就可 null)。
const COL_DEFAULTS: Partial<Record<TableName, Record<string, unknown>>> = {
  notes: { accent: '', example: '' },
  cards: { suspended: 0 },
}

type TableName = keyof typeof TABLE_COLS

// 每一列的 server_seq 都不同、一直變大,拉資料的游標靠它。一批(db.batch() = 一個交易,照順序跑)先把計數器
// 往前推「這批有幾列」,再一列一列寫,各自往回數:計數器只更新一次,不是每列一次 —— D1 的寫入照列數收費。
// 比較舊而沒寫進去的列也佔一號,留下空號沒關係:游標只要求變大,不要求連續。
const BUMP_SEQ_SQL = "UPDATE meta SET value = value + ? WHERE key = 'seq'"
const SEQ_EXPR = "(SELECT value FROM meta WHERE key = 'seq') - ?"

/** 寫一列。back:這一列後面同一批還有幾列(號碼從計數器往回數) */
// 注意:namespace 不在 upsert 的 conflict target —— conflict 仍以 id(全表唯一 PK)為準。
// 同一個 id 已經在別的空間時,push 先查出來、不寫、回報給客戶端換新 id(見 findTaken);
// upsert 的 WHERE 再擋一次,就算查完到寫入之間有別的空間寫進同一個 id,也不會把那一列搬走。
// 這是刻意的輕量設計(非安全邊界);見 spec 2026-07-16-sync-namespace-design.md「安全」。
function writeRow(db: D1Database, table: TableName, row: Record<string, unknown>, back: number): D1PreparedStatement {
  const cols = TABLE_COLS[table]
  const allCols = [...cols, 'server_seq']
  const colPlaceholders = cols.map(() => '?').join(', ')
  const values = cols.map((c) => {
    const v = row[c]
    if (v !== undefined) return v
    const def = COL_DEFAULTS[table]?.[c]
    return def !== undefined ? def : null
  })

  if (table === 'review_logs') {
    // review_logs are immutable events keyed by id: atomic no-op on duplicate id.
    return db.prepare(
      `INSERT OR IGNORE INTO review_logs (${allCols.join(', ')}) VALUES (${colPlaceholders}, ${SEQ_EXPR})`,
    ).bind(...values, back)
  }

  // Atomic LWW upsert: a single statement replaces the previous SELECT-then-INSERT
  // OR REPLACE, so two near-simultaneous pushes to the same row can no longer
  // interleave a stale write over a newer one — the "is this row newer?" check and
  // the write happen as one statement, not as separate round trips a race could
  // land between. New id -> inserted. Existing id with strictly newer updated_at ->
  // updated. Existing id with older/equal updated_at -> WHERE clause false, DO
  // UPDATE is skipped, row is left untouched (LWW: 較舊或同時間戳忽略).
  // 別的空間的同 id 列也不動(不搬走)。
  // 推上來的列沒有的欄位(舊 client 不認得的)不更新:留著空間裡原本的值
  const updateSet = cols.filter((c) => row[c] !== undefined || COL_DEFAULTS[table]?.[c] === undefined)
    .map((c) => `${c} = excluded.${c}`).concat('server_seq = excluded.server_seq').join(', ')
  return db.prepare(`
    INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${colPlaceholders}, ${SEQ_EXPR})
    ON CONFLICT(id) DO UPDATE SET ${updateSet}
    WHERE excluded.updated_at > ${table}.updated_at AND ${table}.namespace = excluded.namespace
  `).bind(...values, back)
}

// 一次 db.batch() 最多幾句(推送是幾列)。一批只算一次對 D1 的請求 —— Worker 一次執行能發的有限;
// 又不能太長,一批是一個交易,寫的時候別人都在等
const STATEMENTS_PER_BATCH = 100

// 一個欄位最長 MAX_FIELD_CHARS 字(shared/limits.ts):不讓一個請求塞進幾 MB(灌爆 D1)。
// 超過的那一列跳過(回報給客戶端,客戶端留著 dirty),同一次推送的其他列照常存,不會整台卡住
/** 一次推送最多幾列:客戶端每批最多 200 列 */
const MAX_PUSH_ROWS = 1_000

/**
 * 只放行能安全 bind 進 D1 的資料:每個欄位必須是字串/數字/null。
 * 一筆壞掉的資料(欄位是物件或陣列)會讓 .bind() 當場拋錯,整個 push 失敗;
 * 而客戶端的 push 迴圈一失敗就不會走到 pull,那台裝置的同步會**永久卡住**,
 * 每次重試都在同一筆壞資料上死。所以壞的那筆在這裡跳過,不連累其他列。
 */
function isStorableRow(table: TableName, row: Record<string, unknown>): boolean {
  if (typeof row.id !== 'string' || row.id === '') return false
  const stamp = table === 'review_logs' ? row.reviewed_at : row.updated_at
  if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return false
  return TABLE_COLS[table].every((col) => {
    const v = row[col]
    return v === undefined || v === null || (typeof v === 'string' && v.length <= MAX_FIELD_CHARS)
      || (typeof v === 'number' && Number.isFinite(v))
  })
}

/**
 * 設定列的 id 是固定的名稱(例如 'fsrs'),不像其他表是全域唯一的 UUID;而資料表以 id 當全表共用的主鍵
 * —— 兩個空間都存 'fsrs' 就會搶同一列(較新的那個空間把它搬走,另一個空間從此拉不到自己的設定)。
 * 所以存進資料庫時在 id 前面加上空間、讀出來再拿掉;以前存的(沒有前綴)照樣讀得到。
 * 不改 schema,舊版 worker 與新版 schema 並存時也不會出錯。
 */
const settingStorageId = (space: string, id: string): string => `${space}:${id}`
const settingClientId = (space: string, id: string): string =>
  id.startsWith(`${space}:`) ? id.slice(space.length + 1) : id

const CONFLICT_TABLES = ['decks', 'notes', 'cards', 'review_logs'] as const satisfies readonly ConflictTable[]

/** 子列參照父列的欄位:父列是別的空間的,子列就算自己的 id 沒問題也不存(存了就指向這個空間沒有的列) */
const PARENT_REFS: Partial<Record<ConflictTable, readonly (readonly [string, ConflictTable])[]>> = {
  notes: [['deck_id', 'decks']],
  cards: [['note_id', 'notes'], ['deck_id', 'decks']],
  review_logs: [['card_id', 'cards']],
}

type IdSets = Record<ConflictTable, Set<string>>
const emptyIdSets = (): IdSets => ({ decks: new Set(), notes: new Set(), cards: new Set(), review_logs: new Set() })

/**
 * 這次推送的 id(以及它們參照的父列 id)裡,要客戶端換 id 再推的那些:
 * - 已經屬於別的空間:資料表以 id 當全部空間共用的主鍵,同一個 id 推進另一個空間,以前會把那一列從原本的空間
 *   「搬走」—— 例如在另一台還原了某個空間的備份、再用新的金鑰開始同步,原本那個空間的牌組就整批不見。
 * - 這個空間裡已經有換過 id 的那一筆(derivedId(空間, id)):別台帶著同一份資料進來時換過 id 了
 *   (例如舊空間還在時就離開,見 src/lib/space.ts 的 rekeyLocalRows、rekeyConflicts)。照原 id 寫進去就變成兩份、
 *   複習紀錄算兩次;客戶端換成同一個 derivedId 再推,就照 updated_at 跟那一筆合併。
 * 這些都不寫、回報給客戶端,由客戶端換 id 再推(原本的空間原封不動)。
 */
async function findTaken(db: D1Database, space: string, want: IdSets): Promise<IdSets> {
  const [out, here] = await Promise.all([findIds(db, space, want, '!='), findIds(db, space, want, '=')])
  const twins = emptyIdSets()
  const original = new Map<string, string>()
  for (const t of CONFLICT_TABLES) {
    for (const id of want[t]) {
      // 自己已經在這個空間:照自己的 id 寫(兩份都在的話,各自還是改得動、刪得掉);在別的空間的上面已經回報了
      if (here[t].has(id) || out[t].has(id)) continue
      const twin = derivedId(space, id)
      twins[t].add(twin)
      original.set(`${t}\u0000${twin}`, id)
    }
  }
  const present = await findIds(db, space, twins, '=')
  for (const t of CONFLICT_TABLES) for (const twin of present[t]) out[t].add(original.get(`${t}\u0000${twin}`)!)
  return out
}

/** want 裡哪些 id 在別的空間(!=)或這個空間(=)已經有了 */
async function findIds(db: D1Database, space: string, want: IdSets, op: '=' | '!='): Promise<IdSets> {
  const out = emptyIdSets()
  const tables = CONFLICT_TABLES.filter((t) => want[t].size > 0)
  if (tables.length === 0) return out
  // 一個參數帶整串 id(json_each),不受 D1 每句 100 個綁定參數的限制
  const results = await db.batch<{ id: string }>(tables.map((t) => db.prepare(
    `SELECT id FROM ${t} WHERE id IN (SELECT value FROM json_each(?)) AND namespace ${op} ?`,
  ).bind(JSON.stringify([...want[t]]), space)))
  tables.forEach((t, i) => { for (const r of results[i].results) out[t].add(r.id) })
  return out
}

// ---------- 同步空間的檢查與刪除 ----------

const SPACE_TABLES = ['decks', 'notes', 'cards', 'review_logs', 'settings'] as const

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const sha256 = async (text: string): Promise<string> =>
  toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))

/** 刪除過的空間只記金鑰的雜湊:資料庫外洩也拿不到金鑰本身 */
const spaceHash = sha256

/** 這個空間在伺服器上有沒有任何一列(舊版自訂的金鑰只能繼續用已經有資料的空間) */
async function spaceHasRows(db: D1Database, space: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT ${SPACE_TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE namespace = ?1)`).join(' OR ')} AS found`,
  ).bind(space).first<{ found: number }>()
  return row !== null && row.found !== 0
}

const purgeSpace = (db: D1Database, space: string): D1PreparedStatement[] =>
  SPACE_TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE namespace = ?`).bind(space))

const isDeleted = async (db: D1Database, space: string): Promise<boolean> =>
  await db.prepare('SELECT 1 AS x FROM deleted_spaces WHERE space_hash = ?').bind(await spaceHash(space)).first() !== null

/**
 * 不是產生器格式的金鑰(舊版自訂的 test、1234…):每個同步端點都會透露「這個空間在不在」,拉的還會整份給出去,
 * 所以不管打哪個端點都算進同一份很緊的額度 —— 不然查空間的額度再緊,拿 GET /api/sync 一樣能快速猜。
 * 產生的金鑰猜不到,不受這個限制。超過回 429 的 Response,沒超過回 null
 */
async function overLegacyLimit(c: AppContext, space: string): Promise<Response | null> {
  if (isStandardSyncKey(space) || !await overLimit(c, 'LEGACY_KEY_LIMITER')) return null
  c.header('Retry-After', '60')
  return c.json({ error: 'too many requests' }, 429)
}

/**
 * 同步端點共用的金鑰檢查(x-sync-space)。不過關就回 Response,過關回空間名稱:
 * - 沒帶金鑰:400。以前沒帶的會落在公用的預設空間 '',等於大家共寫一份;現在的用戶端沒金鑰就不連線。
 * - 刪除過的空間:410(順手再清一次;推送那邊寫完也會再查一次,見 POST /api/sync)。
 * - 不是產生器格式、空間裡又沒東西:400。舊版可以自訂金鑰(test、1234 這種一猜就中),
 *   已經在用的照舊能用(用戶端會建議換新的),但不能再拿來開新空間。
 */
async function checkSpace(c: AppContext): Promise<string | Response> {
  const space = c.req.header('x-sync-space') ?? ''
  if (space === '') return c.json({ error: 'missing space' }, 400)
  const legacyLimited = await overLegacyLimit(c, space)
  if (legacyLimited) return legacyLimited
  const db = c.env.DB
  if (await isDeleted(db, space)) {
    await db.batch(purgeSpace(db, space))
    return c.json({ error: 'space deleted' }, 410)
  }
  if (!isStandardSyncKey(space) && !(await spaceHasRows(db, space))) return c.json({ error: 'invalid space' }, 400)
  return space
}

/**
 * 刪除雲端資料:空間裡五張表的列全部刪掉,並記下這組金鑰已經刪除(之後同步一律 410,見 checkSpace)。
 * 同一個 batch = 同一個交易,不會刪到一半。重送(例如回應在路上掉了)照樣回成功。
 * 一鍵分享的牌組不在空間裡(誰拿到連結誰就能匯入),不受影響,180 天後自動清掉。
 * 次數照查空間的算(比推、拉緊):刪除過的金鑰一直留著,不能讓人拿亂填的金鑰把那張表養大
 */
app.delete('/api/sync', limit('SUMMARY_LIMITER', 60), async (c) => {
  const space = c.req.header('x-sync-space') ?? ''
  if (space === '') return c.json({ error: 'missing space' }, 400)
  const legacyLimited = await overLegacyLimit(c, space)
  if (legacyLimited) return legacyLimited
  const db = c.env.DB
  // 舊版自訂、雲端又沒東西的金鑰:沒有可刪的,這種金鑰本來也開不了新空間,不必記
  if (!isStandardSyncKey(space) && !(await spaceHasRows(db, space))) return c.json({ ok: true })
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO deleted_spaces (space_hash, deleted_at) VALUES (?, ?)')
      .bind(await spaceHash(space), Date.now()),
    ...purgeSpace(db, space),
  ])
  return c.json({ ok: true })
})

app.post('/api/sync', limit('SYNC_LIMITER', 10), async (c) => {
  const checked = await checkSpace(c)
  if (checked instanceof Response) return checked
  const space = checked
  const raw = await c.req.arrayBuffer()
  let body: SyncPush | null = null
  try { body = JSON.parse(new TextDecoder().decode(raw)) as SyncPush } catch { body = null }
  if (body === null || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400)
  const rowCount = SPACE_TABLES.reduce((n, t) => n + (Array.isArray(body[t]) ? (body[t] as unknown[]).length : 0), 0)
  if (rowCount > MAX_PUSH_ROWS) return c.json({ error: 'too many rows' }, 413)
  const limited = rowCount > 0 ? await overDailyUpload(c, raw.byteLength, rowCount) : null
  if (limited) return limited
  const db = c.env.DB
  // 跳過的列會回報給客戶端,客戶端據此保留 dirty(資料沒被丟掉,只是沒存進去)
  const skipped: string[] = []
  // 存不下而跳過的列(例如欄位太長):它的子列也不能存,不然別台會拉到指向不存在的字的卡片
  const rejected = emptyIdSets()
  const rowsToWrite: { t: TableName; r: Record<string, unknown> }[] = []
  for (const t of ['decks', 'notes', 'cards', 'review_logs', 'settings'] as const) {
    const rows = body[t]
    if (rows === undefined || rows === null) continue
    if (!Array.isArray(rows)) return c.json({ error: `invalid ${t}` }, 400)
    for (const row of rows) {
      const r: Record<string, unknown> = { ...(row as unknown as Record<string, unknown>), namespace: space }
      if (row === null || typeof row !== 'object' || !isStorableRow(t, r)) {
        const id = typeof (row as { id?: unknown })?.id === 'string' ? (row as { id: string }).id : ''
        skipped.push(id)
        if (t !== 'settings' && id !== '') rejected[t].add(id)
        continue
      }
      if (t === 'settings') r.id = settingStorageId(space, r.id as string)
      rowsToWrite.push({ t, r })
    }
  }

  const want = emptyIdSets()
  for (const { t, r } of rowsToWrite) {
    if (t === 'settings') continue
    want[t].add(r.id as string)
    for (const [col, parent] of PARENT_REFS[t] ?? []) {
      if (typeof r[col] === 'string') want[parent].add(r[col] as string)
    }
  }
  const taken = await findTaken(db, space, want)
  // 跳過的父列以前就存過(這次只是改了之後存不下):子列照常寫,指向的是空間裡原本那一列。
  // 子列自己已經在空間裡(例如之前那一批先存了)也照常寫:別台早就拉到了,擋下它的更新與墓碑只會讓它永遠清不掉。
  // 這兩種都要問資料庫:把可能被連帶跳過的父列、子列(子列的子列也算,資料照 牌組 → 字 → 卡片 → 紀錄 的順序)一起查
  const maybe = emptyIdSets()
  for (const t of CONFLICT_TABLES) for (const id of rejected[t]) maybe[t].add(id)
  const check = emptyIdSets()
  for (const { t, r } of rowsToWrite) {
    if (t === 'settings') continue
    for (const [col, parent] of PARENT_REFS[t] ?? []) {
      if (!maybe[parent].has(r[col] as string)) continue
      check[parent].add(r[col] as string)
      check[t].add(r.id as string)
      maybe[t].add(r.id as string)
    }
  }
  const stored = await findIds(db, space, check, '=')
  const conflictSets = emptyIdSets()
  const writes: typeof rowsToWrite = []
  // 刪掉的牌組最後才寫:底下分好幾批寫進去,別台剛好在中間來拉的話,會看到牌組刪了、字還沒搬到別副,
  // 整理時就把那些字一起刪掉(客戶端分好幾次推的時候也把它放最後,見 src/lib/sync.ts 的 tagRows)
  const deadDecks: typeof rowsToWrite = []
  for (const { t, r } of rowsToWrite) {
    if (t !== 'settings') {
      const id = r.id as string
      // 父列這次存不下、空間裡也沒有:子列一起跳過(子列的子列也是)
      if (!stored[t].has(id) && (PARENT_REFS[t] ?? []).some(([col, parent]) =>
        rejected[parent].has(r[col] as string) && !stored[parent].has(r[col] as string))) {
        rejected[t].add(id)
        skipped.push(id)
        continue
      }
      if (taken[t].has(id)) {
        conflictSets[t].add(id)
        skipped.push(id)
        continue
      }
      const takenParents = (PARENT_REFS[t] ?? []).filter(([col, parent]) => taken[parent].has(r[col] as string))
      if (takenParents.length > 0) {
        // 父列也回報成衝突:就算它沒在這次推送裡(客戶端那邊沒改過),客戶端也會把它換 id、連同子列再推一次,
        // 不然子列每次都被跳過,永遠卡在「還沒同步」
        for (const [col, parent] of takenParents) conflictSets[parent].add(r[col] as string)
        skipped.push(id)
        continue
      }
    }
    (t === 'decks' && r.deleted ? deadDecks : writes).push({ t, r })
  }
  writes.push(...deadDecks)
  const conflicts: Partial<Record<ConflictTable, string[]>> = {}
  for (const t of CONFLICT_TABLES) if (conflictSets[t].size > 0) conflicts[t] = [...conflictSets[t]]
  for (let i = 0; i < writes.length; i += STATEMENTS_PER_BATCH) {
    const rows = writes.slice(i, i + STATEMENTS_PER_BATCH)
    await db.batch([
      db.prepare(BUMP_SEQ_SQL).bind(rows.length),
      ...rows.map(({ t, r }, k) => writeRow(db, t, r, rows.length - 1 - k)),
    ])
  }
  // 開頭檢查過之後、寫進去之前,剛好有人刪了這個空間(例如另一台按了刪除,這台在背景補推):這批寫進了刪掉的空間。
  // D1 的寫入一個一個排隊:刪除要嘛在這次查詢之前就生效(這裡查得到、自己清掉),要嘛在最後一批寫入之後
  // (刪除自己會清掉),兩種都不會留下東西 —— 不能指望這台還有下一個請求來清(切到背景的補推就只有這一次)
  if (writes.length > 0 && await isDeleted(db, space)) {
    await db.batch(purgeSpace(db, space))
    return c.json({ error: 'space deleted' }, 410)
  }
  // 存不下、空間裡也沒有的列:回報給客戶端,這次同步後面幾批裡它們的子列先留著不推(子列常常在下一批,
  // 這一批的連帶跳過管不到),免得別台拉到指向不存在的字的卡片
  const rejectedIds = emptyIdSets()
  for (const t of CONFLICT_TABLES) for (const id of rejected[t]) if (!stored[t].has(id)) rejectedIds[t].add(id)
  const inSpace = await findIds(db, space, rejectedIds, '=')
  const held = CONFLICT_TABLES.flatMap((t) => [...rejectedIds[t]].filter((id) => !inSpace[t].has(id)))
  const resp: SyncPushResponse = {
    ok: true, skipped, ...(Object.keys(conflicts).length > 0 ? { conflicts } : {}), ...(held.length > 0 ? { held } : {}),
  }
  return c.json(resp)
})

// 連上一組金鑰之前先看那個空間有沒有東西:連不上就什麼都不改,空的多半是金鑰打錯
// (打錯一碼會連進一個全新的空間,看起來像資料全不見)。有金鑰的人本來就能拉下整個空間,這裡不多透露什麼。
app.get('/api/sync/summary', limit('SUMMARY_LIMITER', 60), async (c) => {
  const checked = await checkSpace(c)
  if (checked instanceof Response) return checked
  const space = checked
  // decks:沒刪除的牌組數(「空間是空的嗎」)。ids:空間認得的每一副牌組(含刪掉的)——
  // 帶著本機資料合併進來時,這些不是這台新帶進去的,不拿去併同名牌組
  const { results } = await c.env.DB.prepare('SELECT id, deleted FROM decks WHERE namespace = ?')
    .bind(space).all<{ id: string; deleted: number }>()
  return c.json({ decks: results.filter((r) => !r.deleted).length, ids: results.map((r) => r.id) })
})

/** 一頁最多幾列:回應不會大到 Worker 或手機吃不下(複習紀錄一直累積,十萬筆就是三十幾 MB) */
const MAX_PULL_ROWS = 5_000

/**
 * 拉 since 之後的變更。帶 limit 就分頁:照 server_seq(每一列都不同、全部的表共用一個計數器)切,
 * 一次回「seq 最小的那一段」—— 五張表裡 seq ≤ 這一頁終點的列全部都在,more: true 時從 seq 接著拉。
 * 沒帶 limit 的舊 client 照舊一次拿全部。
 */
app.get('/api/sync', limit('SYNC_LIMITER', 10), async (c) => {
  const since = Number(c.req.query('since') ?? '0')
  if (Number.isNaN(since) || since < 0) return c.json({ error: 'invalid since' }, 400)
  const wanted = c.req.query('limit')
  const size = wanted === undefined ? null : Math.min(Number(wanted), MAX_PULL_ROWS)
  if (size !== null && !(Number.isInteger(size) && size >= 1)) return c.json({ error: 'invalid limit' }, 400)
  const checked = await checkSpace(c)
  if (checked instanceof Response) return checked
  const space = checked
  const db = c.env.DB
  // 先記下計數器走到哪,每張表都只讀到這裡。表是一張一張讀的:讀的期間別台又推了東西,前面讀過的表沒有它、
  // 後面的有 —— 這一頁的終點照後面的算,前面漏掉的那一列就再也拉不到了。晚到的留給下一次
  const meta = await db.prepare("SELECT key, value FROM meta WHERE key IN ('seq', 'restored_at')").all<{ key: string; value: number }>()
  const metaOf = (key: string) => meta.results.find((m) => m.key === key)?.value
  const upto = metaOf('seq')!
  const restoredAt = metaOf('restored_at')
  type Row = Record<string, unknown> & { server_seq: number; namespace: string }
  const read = async (table: TableName): Promise<Row[]> => {
    const sql = `SELECT * FROM ${table} WHERE namespace = ? AND server_seq > ? AND server_seq <= ?`
    const res = await (size === null
      ? db.prepare(sql).bind(space, since, upto)
      // 多讀一列才知道後面還有沒有
      : db.prepare(`${sql} ORDER BY server_seq LIMIT ?`).bind(space, since, upto, size + 1)
    ).all<Row>()
    return res.results
  }
  const rows = {} as Record<TableName, Row[]>
  for (const t of SPACE_TABLES) rows[t] = await read(t)
  // 有哪張表裝不下:這一頁到「最早裝不下的那張表」的第 size 列為止,別張表在那之後的也留給下一頁 ——
  // 游標只有一個,一頁裡不能有的表拉到前面、有的還在後面
  const full = SPACE_TABLES.filter((t) => size !== null && rows[t].length > size)
  const end = full.length === 0 ? null : Math.min(...full.map((t) => rows[t][size! - 1].server_seq))
  const page = <T>(table: TableName): T[] => rows[table]
    .filter((r) => end === null || r.server_seq <= end)
    .map(({ server_seq: _s, namespace: _n, ...rest }) => rest as unknown as T)
  const resp: SyncPullResponse = {
    decks: page<DeckRecord>('decks'),
    notes: page<NoteRecord>('notes'),
    cards: page<CardRecord>('cards'),
    review_logs: page<ReviewLogRecord>('review_logs'),
    settings: page<SettingRecord>('settings').map((s) => ({ ...s, id: settingClientId(space, s.id) })),
    seq: end ?? upto,
    ...(end !== null ? { more: true as const } : {}),
    ...(restoredAt !== undefined ? { restored_at: restoredAt } : {}),
  }
  return c.json(resp)
})

// 片假名 → 平假名,讓字典(平假名 reading)與各種輸入對得上。
const kataToHira = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))

// 把 statements 依 STATEMENTS_PER_BATCH 分批送 db.batch(),不逐項單發(避免超過子請求上限)。
async function batchAll(db: D1Database, stmts: D1PreparedStatement[]): Promise<D1Result[]> {
  const out: D1Result[] = []
  for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
    out.push(...await db.batch(stmts.slice(i, i + STATEMENTS_PER_BATCH)))
  }
  return out
}

interface Pair { expression: string; reading: string }

// 精確查(漢字+読み),回傳與 pairs 同序的 (pitch|null)[]。
async function queryExact(db: D1Database, pairs: Pair[]): Promise<(string | null)[]> {
  if (pairs.length === 0) return []
  const stmts = pairs.map((p) =>
    db.prepare('SELECT pitch FROM accent_dict WHERE expression = ? AND reading = ? LIMIT 1').bind(p.expression, p.reading))
  return (await batchAll(db, stmts)).map((r) => {
    const row = (r.results as { pitch: string }[])[0]
    return row ? row.pitch : null
  })
}

// 読み反查:只有唯一 pitch 才採用,多解回 null。
async function queryByReading(db: D1Database, readings: string[]): Promise<(string | null)[]> {
  if (readings.length === 0) return []
  const stmts = readings.map((r) => db.prepare('SELECT DISTINCT pitch FROM accent_dict WHERE reading = ?').bind(r))
  return (await batchAll(db, stmts)).map((r) => {
    const rows = r.results as { pitch: string }[]
    return rows.length === 1 ? rows[0].pitch : null
  })
}

async function lookupAccents(db: D1Database, items: Pair[]): Promise<(string | null)[]> {
  const norm = items.map((it) => ({ expression: it.expression, reading: kataToHira(it.reading) }))
  const out = await queryExact(db, norm)

  // 第二段:読み反查(對第一段的 miss)
  const missIdx = out.flatMap((v, i) => (v === null ? [i] : []))
  if (missIdx.length) {
    const byReading = await queryByReading(db, missIdx.map((i) => norm[i].reading))
    missIdx.forEach((i, k) => { if (byReading[k] !== null) out[i] = byReading[k] })
  }

  // 第三段:漢字與読み皆以「な」結尾 → 去尾後再跑精確 + 読み反查
  const naIdx = out.flatMap((v, i) =>
    (v === null && norm[i].expression.endsWith('な') && norm[i].reading.endsWith('な') ? [i] : []))
  if (naIdx.length) {
    const stripped = naIdx.map((i) => ({
      expression: norm[i].expression.slice(0, -1), reading: norm[i].reading.slice(0, -1),
    }))
    const ex = await queryExact(db, stripped)
    const stillMiss: { idx: number; reading: string }[] = []
    naIdx.forEach((i, k) => {
      if (ex[k] !== null) out[i] = ex[k]
      else stillMiss.push({ idx: i, reading: stripped[k].reading })
    })
    if (stillMiss.length) {
      const byReading = await queryByReading(db, stillMiss.map((s) => s.reading))
      stillMiss.forEach((s, k) => { if (byReading[k] !== null) out[s.idx] = byReading[k] })
    }
  }
  return out
}

app.post('/api/accent/lookup', limit('ACCENT_LIMITER', 10), async (c) => {
  const body = await c.req.json<{ items?: unknown }>().catch(() => ({}))
  const items = (body as { items?: unknown }).items
  if (!Array.isArray(items)) return c.json({ error: 'items must be an array' }, 400)
  if (items.length === 0) return c.json({ error: 'items is empty' }, 400)
  if (items.length > 200) return c.json({ error: 'too many items (max 200)' }, 400)
  for (const it of items) {
    if (typeof it?.expression !== 'string' || typeof it?.reading !== 'string') {
      return c.json({ error: 'each item needs string expression and reading' }, 400)
    }
  }
  const results = await lookupAccents(c.env.DB, items as Pair[])
  return c.json({ results })
})

// ---------- 一鍵分享牌組 ----------
// 一份分享 = 一個隨機 code。內容是純單字列(不含排程),誰拿到連結誰就能匯入,
// 與同步空間無關。code 8 字 × 31 種 ≈ 2^40,夠擋亂猜。

const SHARE_MAX_ROWS = 5000
/** 這個時間之前建立的分享已經失效:讀不到,下次有人建立分享時清掉 */
const shareCutoff = (): number => Date.now() - SHARE_DAYS * 86400_000
const SHARE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

function genShareCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes, (b) => SHARE_ALPHABET[b % SHARE_ALPHABET.length]).join('')
}

interface ShareRow { expression: string; reading: string; meaning: string; accent: string; example?: string }

/** 解開 gzip。幾十 KB 可以解成幾十 MB:解到上限就停,回 null */
async function gunzip(body: ReadableStream<Uint8Array>): Promise<string | null> {
  const decoder = new TextDecoder()
  let text = '', size = 0
  for await (const chunk of body.pipeThrough(new DecompressionStream('gzip'))) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) return null
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

const readShare = (db: D1Database, code: string) =>
  db.prepare('SELECT name, payload FROM shares WHERE code = ? AND created_at >= ?')
    .bind(code, shareCutoff()).first<{ name: string; payload: string }>()

app.post('/api/share', limit('SHARE_CREATE_LIMITER', 60), async (c) => {
  // 大牌組的 JSON 上傳可觀(869 筆約 57KB),客戶端會 gzip(約剩 1/3)再送
  let body: { name?: unknown; rows?: unknown } | null = null
  try {
    const text = c.req.header('x-body-gzip') === '1' ? await gunzip(c.req.raw.body!) : await c.req.text()
    if (text === null) return tooLarge(c)
    body = JSON.parse(text) as { name?: unknown; rows?: unknown }
  } catch {
    body = null
  }
  if (body === null || typeof body.name !== 'string' || body.name.trim() === '') {
    return c.json({ error: 'name is required' }, 400)
  }
  if (body.name.length > 200) return c.json({ error: 'name too long' }, 400)
  if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > SHARE_MAX_ROWS) {
    return c.json({ error: `rows must be 1..${SHARE_MAX_ROWS}` }, 400)
  }
  const rows: ShareRow[] = []
  for (const r of body.rows as Record<string, unknown>[]) {
    if (r === null || typeof r !== 'object') return c.json({ error: 'invalid row' }, 400)
    const { expression, reading, meaning, accent, example } = r
    if (typeof expression !== 'string' || expression === '' || typeof meaning !== 'string' || meaning === '') {
      return c.json({ error: 'each row needs expression and meaning' }, 400)
    }
    rows.push({
      expression,
      reading: typeof reading === 'string' ? reading : '',
      meaning,
      accent: typeof accent === 'string' ? accent : '',
      // 沒有例句就不存空的欄位
      ...(typeof example === 'string' && example !== '' ? { example } : {}),
    })
  }
  const payload = JSON.stringify(rows)
  // 869 個字的牌組約 57 KB、每個字都有例句的約兩倍:60 萬字放得下 SHARE_MAX_ROWS 個字(含一般長度的例句),
  // 又不讓分享變成免費的檔案空間。中日文一個字佔 3 bytes,再往上就超過 D1 一列 2 MB 的上限
  if (payload.length > 600_000) return c.json({ error: 'payload too large' }, 400)
  const limited = await overDailyUpload(c, new TextEncoder().encode(payload).length, 1)
  if (limited) return limited
  const code = genShareCode()
  // 收回用的憑證:只有建立的那台拿得到(拿到連結的人不能替他收回),這裡只存雜湊
  const token = toHex(crypto.getRandomValues(new Uint8Array(16)))
  await c.env.DB.batch([
    // 順手清掉過期的,表才不會被匿名寫入無限養大
    c.env.DB.prepare('DELETE FROM shares WHERE created_at < ?').bind(shareCutoff()),
    c.env.DB.prepare('INSERT INTO shares (code, name, payload, created_at, owner_hash) VALUES (?, ?, ?, ?, ?)')
      .bind(code, body.name.trim(), payload, Date.now(), await sha256(token)),
  ])
  return c.json({ code, token })
})

// 收回分享。已經不在了(過期、重送)照樣回成功;憑證不對一律 403
app.delete('/api/share/:code', limit('SHARE_READ_LIMITER', 60), async (c) => {
  const row = await c.env.DB.prepare('SELECT owner_hash FROM shares WHERE code = ?')
    .bind(c.req.param('code')).first<{ owner_hash: string | null }>()
  if (row === null) return c.json({ ok: true })
  const token = c.req.header('x-share-token') ?? ''
  if (token === '' || row.owner_hash !== await sha256(token)) return c.json({ error: 'forbidden' }, 403)
  await c.env.DB.prepare('DELETE FROM shares WHERE code = ?').bind(c.req.param('code')).run()
  return c.json({ ok: true })
})

// 分享連結貼到 LINE/Discord 時要有像樣的預覽:/import 先進 worker,
// 有 share 參數就把牌組名與筆數塞進 og: 標籤,其餘原樣回 SPA shell。
app.get('/import', async (c) => {
  const page = await c.env.ASSETS.fetch(new URL('/', c.req.url))
  const code = c.req.query('share')
  if (code === undefined || code === '') return page
  // 說好了拿到連結的人才看得到:就算有人把連結貼在公開的地方,搜尋引擎也不要收錄
  const shell = new Response(page.body, page)
  shell.headers.set('X-Robots-Tag', 'noindex')
  // 打開分享連結是一般的換頁,超過額度不回 429 錯誤頁:照樣給頁面,只是不查預覽(頁面自己讀分享時才會被擋)
  if (await overLimit(c, 'SHARE_READ_LIMITER')) return shell
  const row = await readShare(c.env.DB, code).catch(() => null)
  if (row === null) return shell
  const count = (JSON.parse(row.payload) as unknown[]).length
  // 頁面本來就有 App 的 og 標籤(index.html):換掉內容,不要再加一組 —— 預覽多半只看第一個
  const set = (content: string) => ({ element(el: Element) { el.setAttribute('content', content) } })
  return new HTMLRewriter()
    .on('meta[property="og:title"]', set(`${row.name} — 字卡牌組分享`))
    .on('meta[property="og:description"]', set(`${count} 個單字，點開直接匯入`))
    .on('head', {
      element(el) { el.append(`<meta property="og:image" content="${new URL('/pwa-512x512.png', c.req.url)}">`, { html: true }) },
    })
    .transform(shell)
})

app.get('/api/share/:code', limit('SHARE_READ_LIMITER', 60), async (c) => {
  const row = await readShare(c.env.DB, c.req.param('code'))
  if (row === null) return c.json({ error: 'not found' }, 404)
  return c.json({ name: row.name, rows: JSON.parse(row.payload) })
})

// ---------- 每天提醒複習(見 worker/reminders.ts) ----------
// 每個回應都帶公鑰:瀏覽器訂閱要用;裝置手上的訂閱是用舊金鑰訂的,也靠它發現、重新訂閱

const siteOf = (c: AppContext): string => new URL(c.req.url).origin

app.get('/api/reminder', limit('REMINDER_LIMITER', 60), async (c) => c.json({ key: await pushPublicKey(c.env.DB, siteOf(c)) }))

app.put('/api/reminder', limit('REMINDER_LIMITER', 60), async (c) => {
  const r = parseReminder(await c.req.json().catch(() => null))
  if (r === null) return c.json({ error: 'invalid reminder' }, 400)
  const key = await pushPublicKey(c.env.DB, siteOf(c))
  await saveReminder(c.env.DB, r)
  return c.json({ ok: true, key })
})

app.delete('/api/reminder', limit('REMINDER_LIMITER', 60), async (c) => {
  const body = await c.req.json<{ endpoint?: unknown } | null>().catch(() => null)
  if (typeof body?.endpoint !== 'string') return c.json({ error: 'invalid reminder' }, 400)
  await removeReminder(c.env.DB, body.endpoint)
  return c.json({ ok: true })
})

export default Object.assign(app, {
  /** wrangler.jsonc 的 triggers:每五分鐘送一次提醒,每天清理一次 */
  scheduled: (event: ScheduledController, env: Pick<Env, 'DB'>, ctx: ExecutionContext): void => {
    ctx.waitUntil(event.cron.startsWith('*/') ? sendReminders(env.DB) : cleanup(env.DB))
  },
})

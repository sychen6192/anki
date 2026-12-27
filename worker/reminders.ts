import { isReminderTime, REMINDER_IDLE_DAYS, type ReminderRequest } from '../shared/reminder'

/**
 * 每天提醒複習:五分鐘跑一次(wrangler.jsonc 的 triggers),把到時間的送給瀏覽器的推播服務。
 * 只送一個空的訊號 —— 今天還有幾張由裝置自己算(src/sw/reminder.ts),牌組內容不經過 Google、Apple 的推播服務,
 * 也省掉加密。協定是 Web Push(RFC 8030)加 VAPID(RFC 8292)
 */

const DAY = 86400_000
/**
 * 一批送幾個。免費方案一次執行最多 50 個對外請求(D1 的查詢也算):先記下「送過了」再送,
 * 超過上限中斷的話,頂多漏掉後面的人一天,不會每五分鐘重送一次
 */
const CHUNK = 40
/** 一次排程最多送幾批(付費方案一次執行的上限是 1000 個)。設在同一刻的人很多時,剩下的五分鐘後接著送 */
const MAX_CHUNKS = 22
/** 推播服務都很慢時,一次排程跑到這裡就停:五分鐘後又有一次,而且跑太久會被平台中斷 */
const MAX_RUN_MS = 4 * 60_000
/** 同時送幾個:Workers 一次最多開 6 條連線,再多會排隊,排隊的時間也算進逾時裡 —— 前面幾個很慢,後面每個都跟著失敗 */
const AT_ONCE = 6
const TIMEOUT_MS = 10_000
/** 晚了這麼久就跳過這一天:排程停擺之後恢復,半夜補送比漏掉一天還糟 */
const LATE_MS = 60 * 60_000
/** 裝置關機、沒網路時,推播服務最多留多久(秒)。超過就算了,不要隔天早上才跳出昨天的提醒 */
const TTL_SEC = 4 * 3600

/**
 * 只送到這幾家推播服務。位址是使用者的瀏覽器給的,照單全收的話,誰都能叫這個 Worker 定時去打別人的網站。
 * Chrome、Edge(Android)、Brave、三星:Google;Safari:Apple;Firefox:Mozilla;Edge(Windows):Microsoft
 */
const PUSH_HOSTS = /^(fcm\.googleapis\.com|jmt17\.google\.com|([\w-]+\.)*(push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com))$/

function isPushEndpoint(s: unknown): s is string {
  if (typeof s !== 'string' || s.length > 2000) return false
  try {
    const u = new URL(s)
    return u.protocol === 'https:' && u.port === '' && u.username === '' && u.password === '' && PUSH_HOSTS.test(u.hostname)
  } catch {
    return false
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()
/** 這個時區在某一刻和 UTC 差多少(毫秒)。不認得的時區丟 RangeError */
function offsetAt(tz: string, at: number): number {
  let f = formatters.get(tz)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
    formatters.set(tz, f)
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]))
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000
}

/** after 之後,當地時間第一次走到 time('HH:MM')的那一刻 */
export function nextReminder(time: string, tz: string, after: number): number {
  const [h, m] = time.split(':').map(Number)
  const today = new Date(after + offsetAt(tz, after))
  for (let day = 0; ; day++) {
    const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, h, m)
    // 時差要用「那一刻」的,不是現在的:中間可能剛好換日光節約時間。先估一次,再用估出來那一刻的時差算
    const at = wall - offsetAt(tz, wall - offsetAt(tz, after))
    if (at > after) return at
  }
}

/** 裝置送來的設定;格式不對、不是推播服務的位址、不認得的時區都回 null */
export function parseReminder(body: unknown): ReminderRequest | null {
  const b = body as Partial<ReminderRequest> | null
  if (b === null || typeof b !== 'object' || !isPushEndpoint(b.endpoint) || !isReminderTime(b.time)) return null
  if (typeof b.tz !== 'string' || b.tz.length > 64 || (b.after !== undefined && !Number.isFinite(b.after))) return null
  try {
    offsetAt(b.tz, 0)
  } catch {
    return null
  }
  return { endpoint: b.endpoint, time: b.time, tz: b.tz, after: b.after }
}

export async function saveReminder(db: D1Database, r: ReminderRequest, now = Date.now()): Promise<void> {
  const from = Math.min(Math.max(r.after ?? 0, now), now + 3 * DAY)
  // failed_at 只有第一次寫:App 每天打開都會再設定一次,送不到的位址不會因此排回前面
  await db.prepare(`INSERT INTO reminders (endpoint, time, tz, next_at, failed_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
    ON CONFLICT(endpoint) DO UPDATE SET time = excluded.time, tz = excluded.tz, next_at = excluded.next_at, updated_at = excluded.updated_at`)
    .bind(r.endpoint, r.time, r.tz, nextReminder(r.time, r.tz, from), now).run()
}

/** 關掉提醒 */
export async function removeReminder(db: D1Database, endpoint: string): Promise<void> {
  await db.prepare('DELETE FROM reminders WHERE endpoint = ?').bind(endpoint).run()
}

/** 很久沒打開 App 的:裝置每天打開時會更新一次(updated_at),停了這麼久就不再打擾 */
export const dropIdleReminders = (db: D1Database, now: number): D1PreparedStatement =>
  db.prepare('DELETE FROM reminders WHERE updated_at < ?').bind(now - REMINDER_IDLE_DAYS * DAY)

const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

interface PushKeys { public_key: string; private_jwk: string; subject: string }

const savedPushKeys = (db: D1Database): Promise<PushKeys | null> =>
  db.prepare('SELECT public_key, private_jwk, subject FROM push_keys').first<PushKeys>()

/**
 * 這個網站的推播金鑰,第一次用到時產生。site 是網站的網址:推播服務出問題時要找得到人
 * (Apple 規定要有,只收 https 或 mailto)
 */
async function pushKeys(db: D1Database, site: string): Promise<PushKeys> {
  const saved = await savedPushKeys(db)
  if (saved !== null) return saved
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const [pub, jwk] = await Promise.all([
    crypto.subtle.exportKey('raw', pair.publicKey) as Promise<ArrayBuffer>, crypto.subtle.exportKey('jwk', pair.privateKey),
  ])
  // 兩個人同時第一次用到:先寫進去的算數,都拿資料庫裡那一組
  await db.prepare('INSERT OR IGNORE INTO push_keys (id, public_key, private_jwk, subject) VALUES (1, ?, ?, ?)')
    .bind(base64url(pub), JSON.stringify(jwk), site).run()
  return (await savedPushKeys(db))!
}

/** 瀏覽器訂閱推播時要的公鑰 */
export const pushPublicKey = async (db: D1Database, site: string): Promise<string> => (await pushKeys(db, site)).public_key

/** 給某一家推播服務的 Authorization 標頭(VAPID),半天內有效 */
async function vapid(keys: PushKeys, sign: CryptoKey, audience: string, now: number): Promise<string> {
  const part = (o: object) => base64url(new TextEncoder().encode(JSON.stringify(o)))
  const token = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: keys.subject })}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, sign, new TextEncoder().encode(token))
  return `vapid t=${token}.${base64url(signature)}, k=${keys.public_key}`
}

interface Row { endpoint: string; time: string; tz: string; next_at: number; failed_at: number }

/**
 * 改下一次的時間與 failed_at,回傳改到的位址。只改時間還是 from 的:這期間使用者改了時間、關掉提醒,
 * 或上一次排程還沒跑完、已經拿去送了,都不能蓋掉。合成一個查詢:免費方案一次執行的查詢數有上限
 */
async function move(db: D1Database, rows: [endpoint: string, from: number, to: number, failed_at: number][]): Promise<Set<string>> {
  if (rows.length === 0) return new Set()
  const { results } = await db.prepare(`UPDATE reminders
    SET next_at = json_extract(j.value, '$[2]'), failed_at = json_extract(j.value, '$[3]') FROM json_each(?) AS j
    WHERE endpoint = json_extract(j.value, '$[0]') AND next_at = json_extract(j.value, '$[1]') RETURNING endpoint`)
    .bind(JSON.stringify(rows)).all<{ endpoint: string }>()
  return new Set(results.map((r) => r.endpoint))
}

/** 一次最多跑 size 個,結果照原本的順序 */
async function pooled<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await run(items[i])
    }
  }))
  return out
}

type Outcome =
  | 'sent'
  /** 解除安裝、關掉通知權限、清掉瀏覽器資料:這個位址不會再有了 */
  | 'gone'
  /** 推播服務忙、連不上 */
  | 'retry'
  /** 其他多半是這邊送的格式不對 */
  | 'rejected'
  /** 晚太久,跳過這一天 */
  | 'late'

/**
 * 送出到時間的提醒。回傳各種結果的次數(也寫進 log)。
 *
 * 上次有送到的先送(failed_at = 0),其餘照上次送不到的時間、久的在前;一個位址一次排程只試一次。
 * 誰都能登記位址,送不到的(亂填的、那家推播服務掛了)再多,也不會排在收得到的人前面、讓他們等到隔天
 */
export async function sendReminders(
  db: D1Database, now = Date.now(), fetchFn: typeof fetch = fetch,
): Promise<Partial<Record<Outcome, number>>> {
  const count: Partial<Record<Outcome, number>> = {}
  let keys: PushKeys | null = null
  let sign: CryptoKey | undefined
  // 送給同一家的共用一個授權
  const auth = new Map<string, Promise<string>>()

  const send = async (row: Row): Promise<Outcome> => {
    const { origin, hostname } = new URL(row.endpoint)
    if (!auth.has(origin)) auth.set(origin, vapid(keys!, sign!, origin, now))
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS)
    let res: Response
    let reason: string
    try {
      res = await fetchFn(row.endpoint, {
        method: 'POST',
        // 使用者自己選的時間,手機在省電模式也要準時(normal 會等到下次亮螢幕)
        headers: { Authorization: await auth.get(origin)!, TTL: String(TTL_SEC), Urgency: 'high' },
        redirect: 'manual',
        signal: abort.signal,
      })
      reason = await res.text().catch(() => '')
    } catch {
      return 'retry'
    } finally {
      clearTimeout(timer)
    }
    if (res.ok) return 'sent'
    if (res.status === 404 || res.status === 410) return 'gone'
    if (res.status === 429 || res.status >= 500) return 'retry'
    // 不記位址:有位址就認得出那台裝置
    console.error(JSON.stringify({ level: 'error', job: 'reminders', host: hostname, status: res.status, reason: reason.slice(0, 200) }))
    return 'rejected'
  }

  const started = Date.now()
  for (let i = 0; i < MAX_CHUNKS && Date.now() - started < MAX_RUN_MS; i++) {
    const { results: due } = await db.prepare(`SELECT endpoint, time, tz, next_at, failed_at FROM reminders
      WHERE next_at <= ?1 AND failed_at < ?1 ORDER BY failed_at, next_at LIMIT ?2`).bind(now, CHUNK).all<Row>()
    if (due.length === 0) break
    if (keys === null) {
      keys = await savedPushKeys(db)
      if (keys === null) {
        // 金鑰被刪掉了(要換一把):等下一個打開 App 的人來產生。這裡不能自己產生 —— 不知道網站的網址,Apple 會一直拒收
        console.error(JSON.stringify({ level: 'error', job: 'reminders', reason: 'no push key' }))
        break
      }
      sign = await crypto.subtle.importKey('jwk', JSON.parse(keys.private_jwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
    }
    const claims = due.map((r) => ({ ...r, to: nextReminder(r.time, r.tz, now) }))
    const claimed = await move(db, claims.map((r) => [r.endpoint, r.next_at, r.to, r.failed_at]))
    const mine = claims.filter((r) => claimed.has(r.endpoint))
    const outcomes = await pooled(mine, AT_ONCE, async (r): Promise<Outcome> => now - r.next_at > LATE_MS ? 'late' : send(r))
    for (const o of outcomes) count[o] = (count[o] ?? 0) + 1
    const gone = mine.filter((_, j) => outcomes[j] === 'gone').map((r) => r.endpoint)
    if (gone.length > 0) {
      await db.prepare('DELETE FROM reminders WHERE endpoint IN (SELECT value FROM json_each(?))').bind(JSON.stringify(gone)).run()
    }
    await move(db, mine.flatMap((r, j) => {
      const o = outcomes[j]
      if (o === 'sent') return r.failed_at === 0 ? [] : [[r.endpoint, r.to, r.to, 0]]
      // 把時間放回去,下次排程再送(晚超過 LATE_MS 就不送了)
      if (o === 'retry') return [[r.endpoint, r.to, r.next_at, now]]
      return o === 'rejected' ? [[r.endpoint, r.to, r.to, now]] : []
    }))
    if (due.length < CHUNK) break
  }
  if (Object.keys(count).length > 0) console.log(JSON.stringify({ level: 'info', job: 'reminders', ...count }))
  return count
}

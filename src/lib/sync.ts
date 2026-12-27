import type { Table, UpdateSpec } from 'dexie'
import { alignCards } from '../db/align'
import { db, normalizeRow, RECONCILE_PENDING, withoutLocal, type Local } from '../db/db'
import type {
  CardRecord, DeckRecord, Deleted, NoteRecord, ReviewLogRecord, SettingRecord,
  SyncPush, SyncPullResponse, SyncPushResponse,
} from '../../shared/types'
import {
  adoptSyncSpace, countUnsynced, forgetDeletedSpace, generateSyncKey, getLastSyncSpace, getSyncSpace, RECHECK, rekeyConflicts, runPendingFold,
} from './space'
import { reportProblem } from './errorReport'
import { fetchWithRetry } from './http'

export interface SyncResult {
  ok: boolean
  skipped?: boolean
  /**
   * skipped 的原因:沒設金鑰(純本機)/ 離線 / 同步中被換了空間 / 一直被別的同步搶先(下次再拉)/
   * 這組金鑰的雲端資料已經刪除(這台因此停止同步,資料留著)
   */
  reason?: 'local-only' | 'offline' | 'switched' | 'busy' | 'deleted'
  error?: string
  /** 這次同步順便把合併時等著的同名牌組併掉了幾副(見 runPendingFold) */
  folded?: number
}

// Cap each push POST at this many rows so a big first sync (e.g. importing an
// 869-note deck) can't blow past Cloudflare's per-invocation subrequest limit —
// see worker/index.ts for the matching server-side db.batch() chunking.
const PUSH_CHUNK_SIZE = 200
// 也照大小切:伺服器一次推送最多收 4 MB(MAX_PUSH_BYTES),超過整批回 413、這台每次重試都卡在同一批。
// 一般 200 列只有幾十 KB,只有欄位特別長(例如匯入的長篇解說)才會先碰到這條
const PUSH_CHUNK_BYTES = 1_000_000

/** 伺服器說這組金鑰的雲端資料已經刪掉了(410):這台或別台按了「刪除雲端資料」 */
export class SpaceDeletedError extends Error {}

/**
 * 推或拉失敗時的錯誤。訊息保留 `push failed: 500` 這種形狀(syncText 靠它翻成人話),
 * 伺服器有說原因就附在後面(例如舊版自訂金鑰開不了新空間的 `(invalid space)`)。
 */
async function httpError(what: 'push' | 'pull', res: Response): Promise<Error> {
  if (res.status === 410) return new SpaceDeletedError(`${what} failed: 410`)
  const reason = await res.json().then(
    (d: { error?: unknown } | null) => (typeof d?.error === 'string' ? ` (${d.error})` : ''),
    () => '',
  )
  return new Error(`${what} failed: ${res.status}${reason}`)
}

interface PushChunk {
  decks: Local<DeckRecord>[]; notes: Local<NoteRecord>[]
  cards: Local<CardRecord>[]; review_logs: Local<ReviewLogRecord>[]
  settings: Local<SettingRecord>[]
}

type TaggedRow =
  | { table: 'decks'; row: Local<DeckRecord> }
  | { table: 'notes'; row: Local<NoteRecord> }
  | { table: 'cards'; row: Local<CardRecord> }
  | { table: 'review_logs'; row: Local<ReviewLogRecord> }
  | { table: 'settings'; row: Local<SettingRecord> }

function emptyChunk(): PushChunk {
  return { decks: [], notes: [], cards: [], review_logs: [], settings: [] }
}

type DirtyRows = {
  decks: Local<DeckRecord>[]; notes: Local<NoteRecord>[]; cards: Local<CardRecord>[]
  review_logs: Local<ReviewLogRecord>[]; settings: Local<SettingRecord>[]
}

// 父表在前(decks -> notes -> cards -> review_logs -> settings):伺服器收到子列時父列多半已經在了。
// 刪掉的牌組放最後:併牌組時「字搬過去」要比「那副刪掉」先到 —— 推到一半斷線的話,別台先拉到牌組刪掉、
// 字卻還在那副底下,整理(reconcile)時會把還沒搬過去的字一起刪掉
function tagRows(d: DirtyRows): TaggedRow[] {
  const deck = (row: Local<DeckRecord>) => ({ table: 'decks' as const, row })
  return [
    ...d.decks.filter((row) => !row.deleted).map(deck),
    ...d.notes.map((row) => ({ table: 'notes' as const, row })),
    ...d.cards.map((row) => ({ table: 'cards' as const, row })),
    ...d.review_logs.map((row) => ({ table: 'review_logs' as const, row })),
    ...d.settings.map((row) => ({ table: 'settings' as const, row })),
    ...d.decks.filter((row) => row.deleted).map(deck),
  ]
}

function addToChunk(chunk: PushChunk, item: TaggedRow): void {
  if (item.table === 'decks') chunk.decks.push(item.row)
  else if (item.table === 'notes') chunk.notes.push(item.row)
  else if (item.table === 'cards') chunk.cards.push(item.row)
  else if (item.table === 'review_logs') chunk.review_logs.push(item.row)
  else chunk.settings.push(item.row)
}

// Fills chunks in tagRows order (a chunk may span tables); each chunk keeps the
// original Local<T> rows around (not just the wire shape) so the
// caller can clear dirty flags per-chunk after a successful POST.
function buildPushChunks(d: DirtyRows): PushChunk[] {
  const chunks: PushChunk[] = []
  let chunk = emptyChunk()
  let rows = 0
  let bytes = 0
  for (const item of tagRows(d)) {
    // 大概的大小就夠(中文字照 3 bytes 算):只是要離伺服器的上限遠一點
    const size = JSON.stringify(item.row).length * 3
    if (rows > 0 && (rows >= PUSH_CHUNK_SIZE || bytes + size > PUSH_CHUNK_BYTES)) {
      chunks.push(chunk)
      chunk = emptyChunk()
      rows = 0
      bytes = 0
    }
    addToChunk(chunk, item)
    rows++
    bytes += size
  }
  if (rows > 0) chunks.push(chunk)
  return chunks
}

async function clearPushedDirty<T extends { id: string; updated_at: number }>(
  table: Table<Local<T>, string>, pushed: Local<T>[], skipped: Set<string>,
): Promise<void> {
  // 伺服器沒存下的列保留 dirty 等下次再試
  const rows = pushed.filter((r) => !skipped.has(r.id))
  if (rows.length === 0) return
  const cur = await table.bulkGet(rows.map((r) => r.id))
  // push 期間又被改過(updated_at 變了)就保留 dirty,下次再推
  const changes = rows
    .filter((r, i) => cur[i] !== undefined && cur[i]!.updated_at === r.updated_at)
    .map((r) => ({ key: r.id, changes: { dirty: 0 } as unknown as UpdateSpec<Local<T>> }))
  if (changes.length > 0) await table.bulkUpdate(changes)
}

/** 一頁一頁地拉:一次幾列。複習紀錄一直累積,整份一次給的話,用久的人換手機會下載不下來 */
export const PULL_PAGE = 2000

/**
 * 逐筆比 updated_at,較新的寫進本機;回傳真的寫進去的列。整批一起讀、一起寫 ——
 * 一列一列 get、put 的話,第一次同步幾萬列要跑好幾分鐘。
 *
 * 時間一樣的多半是這台剛推上去、又拉回來的,內容也一樣,不必寫。內容不一樣有三種,都以伺服器那份為準:
 * - 兩台都改了同一筆,而且它原本的時間比兩台的時鐘都晚(別台的時鐘快),都只能蓋「原本的 +1 毫秒」(見 stampAfter)。
 *   伺服器收先到的那份 —— 後到的那台不跟著換的話,兩台就永遠不一樣,連帶底下的字、卡片也會一直互相改來改去
 * - 設定的時間都是 0:帶著本機資料加入空間時歸零的(見 adoptSyncSpace),意思是空間裡已經有的優先
 * - 這台不知道有沒有例句(舊版 App 存的,沒有這一欄):推上去時沒帶,伺服器留著的在這裡補回來
 * 這台又改過、還沒推上去的例外:往後推 1 毫秒,推上去就會贏
 */
async function mergeTable<T extends { id: string; updated_at: number }>(
  table: Table<Local<T>, string>, incoming: T[], complete: (row: Local<T>, mine: Local<T> | undefined) => Local<T> = (r) => r,
): Promise<T[]> {
  if (incoming.length === 0) return []
  const existing = await table.bulkGet(incoming.map((r) => r.id))
  const written: Local<T>[] = []
  incoming.forEach((row, i) => {
    const mine = existing[i]
    if (mine !== undefined && row.updated_at < mine.updated_at) {
      // 這台比較新、又早就推上去了,伺服器卻還是舊的:資料庫退回去過(見 noteRestore),再推一次
      if (!mine.dirty) written.push({ ...mine, dirty: 1 })
      return
    }
    // 疊在本機那份上面:還沒更新的伺服器不認得的欄位(例如例句)不會被洗掉
    const merged = complete({ ...mine, ...row, dirty: 0 }, mine)
    if (mine === undefined || row.updated_at > mine.updated_at) written.push(merged)
    else if ((Object.keys(row) as (keyof T)[]).some((k) => merged[k] !== mine[k])) {
      written.push(mine.dirty ? { ...mine, updated_at: mine.updated_at + 1 } : merged)
    }
  })
  if (written.length > 0) await table.bulkPut(written)
  return written
}

/**
 * 刪掉超過 30 天的,伺服器只剩下標記、文字清掉了(worker/cleanup.ts)。這台原本有內容就留著:
 * 很久以前在別台刪的、今天才同步到這台,這台一直在背的那副才救得回來(見 repo.ts 的 deletedDecks)
 */
const TEXT = { decks: ['name'], notes: ['expression', 'reading', 'meaning', 'accent', 'example'] } as const
function keepText<T extends { deleted: Deleted }>(row: T, mine: T | undefined, fields: readonly (keyof T)[]): T {
  if (!row.deleted || mine === undefined || row[fields[0]] !== '') return row
  return { ...row, ...Object.fromEntries(fields.map((f) => [f, mine[f]])) }
}

/** 複習紀錄不會改,只補還沒有的(已經有的可能還沒推上去,不能動它的 dirty) */
async function mergeLogs(incoming: ReviewLogRecord[]): Promise<void> {
  if (incoming.length === 0) return
  const existing = await db.review_logs.bulkGet(incoming.map((l) => l.id))
  const fresh = incoming.filter((_, i) => existing[i] === undefined)
  if (fresh.length > 0) await db.review_logs.bulkPut(fresh.map((l) => ({ ...l, dirty: 0 })))
}

/**
 * 合併後的整理。逐筆 LWW 是各表獨立比對的,不會檢查父子關係;兩台各自離線改過,合併完會對不上:
 *
 * 1. 字跟著牌組:A 刪了整副,B 同時改了裡面的一個字(比較新,活下來)—— 那個字也刪掉。反過來,
 *    A 刪了整副,B 之後又改了牌組的設定,牌組留下來 —— 跟著它一起刪的字(2)也要回來,不然只剩一副空的。
 * 2. 卡片跟著字:見 align.ts。字搬到別副、另一台剛好複習過它,卡片會留在原本那副;
 *    兩台各自開了反向卡,會有兩張。
 *
 * 改過的列標成待上傳,所以整理的結果也會經 LWW 傳出去。時間只比原本的晚 1 毫秒(孤兒字還要晚於牌組的刪除),
 * 不蓋「現在」:別台還沒同步的修改、複習才贏得過它。規則只看資料本身,每台算出來都一樣,不會互相打架。
 *
 * touched:這次合併寫進來的字(含卡片所屬的字)。對不上只會出在它們身上 —— 本機的操作都在交易裡、
 * 不會自己弄出來 —— 所以只查這些字的卡片,不必每次同步都把整張表讀一遍(上萬張卡時畫面會頓一下)。
 * 沒給、或一次動到很多字的時候才整張表看。回傳改了幾列。
 */
export async function reconcile(touched?: ReadonlySet<string>): Promise<number> {
  const decks = new Map((await db.decks.toArray()).map((d) => [d.id, d]))
  const notesOf = (gone: boolean, deleted: Deleted) => db.notes.where('[deck_id+deleted]')
    .anyOf([...decks.values()].filter((d) => (d.deleted !== 0) === gone).map((d) => [d.id, deleted])).toArray()
  const orphans = await notesOf(true, 0)
  // 沒有內容的(刪掉很久、伺服器清掉文字之後才下載的)不救,救回來也是空白的字
  const back = (await notesOf(false, 2)).filter((n) => n.expression !== '')
  const change = (n: NoteRecord, deleted: Deleted, after = 0) =>
    ({ key: n.id, changes: { deleted, updated_at: Math.max(n.updated_at, after) + 1, dirty: 1 as const } })
  const changes = [...orphans.map((n) => change(n, 2, decks.get(n.deck_id)!.updated_at)), ...back.map((n) => change(n, 0))]
  await db.notes.bulkUpdate(changes)

  const scope = touched !== undefined && touched.size + changes.length <= RECONCILE_SCAN_ABOVE
    ? [...new Set([...touched, ...changes.map((c) => c.key)])] : null
  const [notes, cards] = scope === null
    ? await Promise.all([db.notes.toArray(), db.cards.toArray()])
    : await Promise.all([
      db.notes.bulkGet(scope).then((rows) => rows.filter((n) => n !== undefined)),
      Promise.all(scope.map((id) => db.cards.where('note_id').equals(id).toArray())).then((lists) => lists.flat()),
    ])
  const moved = alignCards(notes, cards)
  await db.cards.bulkPut(moved)
  return changes.length + moved.length
}

/** 動到的字超過這麼多就整張表看:一個字一個字查反而比較慢 */
const RECONCILE_SCAN_ABOVE = 300

async function readDirty(): Promise<DirtyRows> {
  return {
    decks: await db.decks.where('dirty').equals(1).toArray(),
    notes: await db.notes.where('dirty').equals(1).toArray(),
    cards: await db.cards.where('dirty').equals(1).toArray(),
    review_logs: await db.review_logs.where('dirty').equals(1).toArray(),
    settings: await db.settings.where('dirty').equals(1).toArray(),
  }
}

function chunkBody(chunk: PushChunk): SyncPush {
  return {
    decks: withoutLocal(chunk.decks), notes: withoutLocal(chunk.notes),
    cards: withoutLocal(chunk.cards), review_logs: withoutLocal(chunk.review_logs),
    settings: withoutLocal(chunk.settings),
  }
}

/**
 * 伺服器收下一批之後:清掉存進去的列的 dirty,撞到別的空間的列換 id(換過的列會再推一次)。
 * 回傳有沒有換過 id。先清 dirty 再換 id:換 id 時改到外鍵的列會重新標成 dirty,不能被這裡清掉。
 */
async function applyPushResponse(chunk: PushChunk, pushRes: SyncPushResponse | null, space: string): Promise<boolean> {
  const skipped = new Set(pushRes?.skipped ?? [])
  const conflicts = pushRes?.conflicts
  const conflictCount = conflicts ? Object.values(conflicts).reduce((n, ids) => n + (ids?.length ?? 0), 0) : 0
  if (skipped.size > conflictCount) console.warn('伺服器跳過了無法存下的資料列', [...skipped])
  // 包成一個交易:一列一列各自寫的話,每寫一列畫面上的 liveQuery 就重查、整頁重畫一次 ——
  // 複習完推幾百列時主執行緒被佔住好幾秒(在統計頁實測 600 列 25 秒),點分頁都要等
  await db.transaction('rw', [db.decks, db.notes, db.cards, db.review_logs, db.settings], async () => {
    await clearPushedDirty(db.decks, chunk.decks, skipped)
    await clearPushedDirty(db.notes, chunk.notes, skipped)
    await clearPushedDirty(db.cards, chunk.cards, skipped)
    await clearPushedDirty(db.settings, chunk.settings, skipped)
    const logIds = chunk.review_logs.filter((l) => !skipped.has(l.id)).map((l) => l.id)
    if (logIds.length > 0) await db.review_logs.where(':id').anyOf(logIds).modify({ dirty: 0 })
  })
  return conflictCount > 0 && await rekeyConflicts(conflicts!, space) > 0
}

/**
 * 撞到別的空間的列換過 id 之後要再推一輪。一輪就把整批要換的 id 換完(伺服器連子列參照的父列都會檢查),
 * 第二輪推換過 id 的列;第三輪只是保險。
 */
const MAX_PUSH_PASSES = 3

/**
 * 伺服器存不下的列(held,例如欄位太長)的子列先留著不推:子列常常排在下一批,伺服器那一批的連帶跳過管不到,
 * 推上去就是別台拉到指向不存在的字的卡片。留著的列保持待上傳,字改短之後下次同步會一起推上去。
 * 回傳去掉之後的這一批;留下的列記進 held(它們的子列也要留)
 */
function holdBack(chunk: PushChunk, held: Set<string>): PushChunk {
  const keep = <T extends { id: string }>(rows: T[], parents: (r: T) => string[]): T[] =>
    rows.filter((r) => {
      if (!parents(r).some((p) => held.has(p))) return true
      held.add(r.id)
      return false
    })
  return {
    ...chunk,
    notes: keep(chunk.notes, (n) => [n.deck_id]),
    cards: keep(chunk.cards, (c) => [c.note_id, c.deck_id]),
    review_logs: keep(chunk.review_logs, (l) => [l.card_id]),
  }
}

async function pushDirty(space: string, fetchFn: typeof fetch, holdLogsAfter?: number): Promise<void> {
  const held = new Set<string>()
  for (let pass = 0; pass < MAX_PUSH_PASSES; pass++) {
    const dirty = await readDirty()
    if (holdLogsAfter !== undefined) dirty.review_logs = dirty.review_logs.filter((l) => l.reviewed_at <= holdLogsAfter)
    if (Object.values(dirty).every((rows) => rows.length === 0)) return
    const chunks = buildPushChunks(dirty)
    let rekeyed = false
    // Push chunk-by-chunk; clear each chunk's dirty flags only after its own POST
    // succeeds. If a later chunk's POST fails we stop (throw) — chunks already
    // cleared stay cleared, so the next syncNow resumes with just the remaining
    // dirty rows instead of resending everything from scratch.
    for (const full of chunks) {
      const chunk = holdBack(full, held)
      if (Object.values(chunk).every((rows) => rows.length === 0)) continue
      const res = await fetchWithRetry(fetchFn, '/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-space': space },
        body: JSON.stringify(chunkBody(chunk)),
      })
      if (!res.ok) throw await httpError('push', res)
      const pushRes = await res.json().catch(() => null) as SyncPushResponse | null
      for (const id of pushRes?.held ?? []) held.add(id)
      if (await applyPushResponse(chunk, pushRes, space)) rekeyed = true
    }
    if (!rekeyed) return
  }
}

/** unsent:併進來了,而且有幾列要再推上去(整理時改過的、伺服器沒有的) */
type PullOutcome = 'merged' | 'unsent' | 'switched' | 'moved'

/** 上次看到的還原時間(見 shared/types.ts 的 SyncPullResponse.restored_at) */
const RESTORED_AT = 'server_restored_at'
/** 核對這麼久沒有進度就當作沒有人在做(分頁關掉了、網路卡死) */
const RECHECK_STALE_MS = 60_000

/**
 * 要從頭核對(RECHECK)、又沒有人在做的話,由這次同步來做('mine');別的同步正在做('busy')的話,這次不要拉。
 * 做到一半斷線、關掉 App,下次再從頭來 —— 伺服器有哪些只記在記憶體裡。
 * RECHECK 的值是正在核對的那次上次有進度的時間,0 = 沒有人在做。複習時每一兩分鐘就有一次新的同步,每次都從頭來的話,
 * 資料多的人(幾萬列要抓半分鐘以上)背多久就核對不完多久,所以有人在做就讓他做完
 */
function claimRecheck(): Promise<'none' | 'mine' | 'busy'> {
  return db.transaction('rw', db.meta, async () => {
    const recheck = await db.meta.get(RECHECK)
    if (recheck === undefined) return 'none'
    if (Math.abs(Date.now() - Number(recheck.value)) < RECHECK_STALE_MS) return 'busy'
    await db.meta.put({ key: RECHECK, value: Date.now() })
    await db.meta.delete('sync_cursor')
    return 'mine'
  })
}

const SYNCED = [db.decks, db.notes, db.cards, db.review_logs, db.settings] as Table<{ dirty: 0 | 1 }, string>[]

/**
 * 拉下 since 之後的變更併進本機,一頁一頁來,每併完一頁就把游標往前推 —— 中途斷線的話下次從那一頁接著拉。
 * 游標在拉的期間變了就不併、不寫游標(回 'moved'):被重設(還原備份、清空這台重新下載)時,
 * 這份資料只有舊游標之後的變更,併進來再把游標往前推,之前的東西就再也拉不到了;
 * 被別的同步往前推時,那一次已經併過。
 *
 * 從頭拉的時候順便核對:記下伺服器有哪些列,拉完之後,這台推上去過、它卻沒有的再推一次。
 * 伺服器的資料庫從備份還原過就靠這個補齊(見 noteRestore)
 */
async function pullOnce(space: string, fetchFn: typeof fetch): Promise<PullOutcome> {
  const claimed = await claimRecheck()
  if (claimed === 'busy') return 'moved'
  const recheck = { mine: claimed === 'mine' }
  try {
    return await pullPages(space, fetchFn, recheck)
  } finally {
    // 核對到一半停下來(斷線、游標被重設):下一次馬上可以接手,不必等一分鐘。做完的話這一列已經刪了
    if (recheck.mine) await db.meta.update(RECHECK, { value: 0 }).catch(() => {})
  }
}

async function pullPages(space: string, fetchFn: typeof fetch, recheck: { mine: boolean }): Promise<PullOutcome> {
  let onServer: Set<string> | null = null
  for (;;) {
    const since = Number((await db.meta.get('sync_cursor'))?.value ?? 0)
    if (since === 0) onServer = new Set()
    // 不同空間是同一個網址:不能讓瀏覽器拿快取回答(伺服器也回 no-store,這裡再保險一次)
    const res = await fetchWithRetry(fetchFn, `/api/sync?since=${since}&limit=${PULL_PAGE}`, {
      headers: { 'x-sync-space': space }, cache: 'no-store',
    })
    if (!res.ok) throw await httpError('pull', res)
    const data: SyncPullResponse = await res.json()
    if (await noteRestore(data, since)) {
      recheck.mine = true
      if (since > 0) continue // 游標歸零了,從頭拉
    }
    const more = data.more === true // 舊版伺服器不分頁,一次給全部
    // 不會發生;真的發生的話,寧可報錯也不要一直抓同一頁
    if (more && !(data.seq > since)) throw new Error('pull failed: no progress')
    const outcome = await mergePage(space, since, data, more, onServer)
    if (outcome !== 'merged' || !more) return outcome
  }
}

/**
 * 伺服器的資料庫從備份還原過的話(scripts/restore-db.mjs),游標歸零、從頭核對:還原點之後推上去的它都沒有了,
 * 照舊接著拉也會漏掉別台之後推的。每台都補,就只有「沒有任何一台還留著」的才會真的不見。
 * 沒照腳本還原的沒有還原時間,計數器退到比游標還前面也看得出來。回傳是不是剛發現還原過
 */
function noteRestore(data: SyncPullResponse, since: number): Promise<boolean> {
  return db.transaction('rw', [...SYNCED, db.meta], async () => {
    // 游標動過了:別的同步先發現、已經從頭在核對。不要又把它歸零(併的時候會看到游標動過,回 'moved')
    if (Number((await db.meta.get('sync_cursor'))?.value ?? 0) !== since) return false
    const seen = Number((await db.meta.get(RESTORED_AT))?.value ?? 0)
    const at = data.restored_at ?? seen // 沒有這一欄:沒還原過,或還沒更新的伺服器
    if (data.seq >= since && at === seen) return false
    await db.meta.put({ key: RESTORED_AT, value: at })
    await db.meta.delete('sync_cursor')
    // 還沒推過東西的(剛加入的裝置)沒有要補的,照一般的下載就好:中途斷線可以接著拉,不必從頭
    const sent = await Promise.all(SYNCED.map((t) => t.where('dirty').equals(0).limit(1).count()))
    if (sent.some((n) => n > 0)) await db.meta.put({ key: RECHECK, value: Date.now() }) // 這次同步接著就做
    return true
  })
}

/** 這台推上去過、伺服器卻沒有的,標成待上傳 */
async function resendMissing(onServer: ReadonlySet<string>): Promise<void> {
  for (const table of SYNCED) {
    const sent = await table.where('dirty').equals(0).primaryKeys()
    await table.bulkUpdate(sent.filter((id) => !onServer.has(`${table.name}/${id}`)).map((key) => ({ key, changes: { dirty: 1 } })))
  }
}

/** onServer:從頭拉的時候,到目前為止看到伺服器有哪些列(見 pullOnce);接著上次拉的是 null */
function mergePage(
  space: string, since: number, data: SyncPullResponse, more: boolean, onServer: Set<string> | null,
): Promise<PullOutcome> {
  return db.transaction('rw', [db.decks, db.notes, db.cards, db.review_logs, db.settings, db.meta], async (): Promise<PullOutcome> => {
    // 同步進行中若金鑰被切換(換空間會清空本機),放棄把舊空間的 pull 併入新空間。
    // 在交易內讀 sync_space 與游標,與 setSyncSpace、還原備份、清空本機的交易互斥,杜絕競態。
    const cur = await db.meta.get('sync_space')
    if ((typeof cur?.value === 'string' ? cur.value : '') !== space) return 'switched'
    if (Number((await db.meta.get('sync_cursor'))?.value ?? 0) !== since) return 'moved'
    await mergeTable<DeckRecord>(db.decks, data.decks, (d, mine) => ({
      ...keepText(d, mine, TEXT.decks), ...(d.deleted && mine !== undefined && !mine.deleted ? { deleted_seen_at: Date.now() } : {}),
    }))
    // 伺服器還沒加上某個欄位時(部署的空檔)補預設值:缺欄位的列不在索引裡,會從畫面上消失
    const notes = await mergeTable(db.notes, data.notes, (n, mine) => keepText(normalizeRow('notes', n), mine, TEXT.notes))
    const cards = await mergeTable(db.cards, data.cards, (c) => normalizeRow('cards', c))
    await mergeTable(db.settings, data.settings ?? []) // 還沒套 0005 migration 的舊伺服器不回這張表
    await mergeLogs(data.review_logs)
    if (onServer !== null) {
      for (const t of ['decks', 'notes', 'cards', 'review_logs', 'settings'] as const) {
        for (const r of data[t] ?? []) onServer.add(`${t}/${r.id}`)
      }
    }
    // 整理要等全部拉完:牌組的墓碑在這一頁、「字已經搬到別副」在下一頁的話,現在整理會把那些字一起刪掉,
    // 而且刪除的時間比較新,之後拉到的那一頁反而贏不了它。只有真的合併到東西才需要,空的 pull 不必做
    const changed = data.decks.length + data.notes.length + data.cards.length > 0
    let unsent = false
    if (more) {
      // 記著:全部拉完要整張表整理一次。中途斷線、關掉 App,下次接著拉完一樣會做
      if (changed) await db.meta.put({ key: RECONCILE_PENDING, value: 1 })
      await db.meta.update(RECHECK, { value: Date.now() }) // 核對中的話:還有進度
    } else {
      if (await db.meta.get(RECONCILE_PENDING) !== undefined) {
        unsent = await reconcile() > 0
        await db.meta.delete(RECONCILE_PENDING)
      } else if (changed) unsent = await reconcile(new Set([...notes.map((n) => n.id), ...cards.map((c) => c.note_id)])) > 0
      if (onServer !== null) {
        await resendMissing(onServer)
        unsent = await countUnsynced() > 0
        await db.meta.delete(RECHECK)
      }
      await db.meta.put({ key: 'last_sync_at', value: Date.now() })
    }
    await db.meta.put({ key: 'sync_cursor', value: data.seq })
    return unsent ? 'unsent' : 'merged'
  })
}

/**
 * holdRecentLogs:最近 RECENT_LOG_HOLD_MS 內的複習紀錄這次先不推(卡片照推)。複習中「一直延後、最多等 60 秒」
 * 的那一次用:剛按錯、馬上復原的那筆還沒上傳就刪掉了 —— 上傳過的紀錄在伺服器上刪不掉,
 * 別台會多算一次(今天的新卡、統計、最佳化都會用到)。
 */
export async function syncNow(fetchFn: typeof fetch = fetch, opts?: { holdRecentLogs?: boolean }): Promise<SyncResult> {
  // 沒設金鑰 = 純本機模式,一個 request 都不發。空金鑰以前會落在公用的預設空間,
  // 等於每個沒設金鑰的人共寫同一份資料;現在改成資料就留在這台裝置,
  // 使用者在設定頁存下一組金鑰之後才開始同步。
  const space = await getSyncSpace()
  if (space === '') {
    // 有金鑰時失敗過、後來切回純本機的話,舊旗標會永遠掛在導覽列紅點與牌組頁橫幅上
    // —— 這裡不再連線,那個錯誤也就不再成立
    await db.meta.delete('sync_error').catch(() => {})
    return { ok: false, skipped: true, reason: 'local-only' }
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { ok: false, skipped: true, reason: 'offline' }
  }
  try {
    const holdLogsAfter = opts?.holdRecentLogs ? Date.now() - RECENT_LOG_HOLD_MS : undefined
    // 今天從這個網路上傳的額度用完了(可能是別人用掉的):別台的照樣拉下來,最後才回報沒傳上去
    const overLimit = await pushDirty(space, fetchFn, holdLogsAfter).then(() => null, (e: unknown) => {
      if (e instanceof Error && e.message.includes('(daily limit)')) return e
      throw e
    })
    // 游標被動過就用新的游標再拉一次(還原備份後的整理靠這次拉到的資料,不能少)
    let outcome: PullOutcome = 'moved'
    for (let attempt = 0; attempt < 3 && outcome === 'moved'; attempt++) outcome = await pullOnce(space, fetchFn)
    if (outcome === 'switched') return { ok: false, skipped: true, reason: 'switched' }
    if (outcome === 'moved') return { ok: false, skipped: true, reason: 'busy' }
    if (overLimit !== null) throw overLimit
    await db.meta.delete('sync_error')
    // 帶著本機資料合併進空間後等著併的同名牌組(見 adoptSyncSpace):要等同步成功、空間的牌組都拉下來了
    // 才併得了 —— 合併當下那次同步失敗的話,就在之後第一次成功的同步做
    const folded = await runPendingFold()
    // 整理、併牌組時改過的列馬上推上去,別台才不會拿到還對不上的
    if (folded > 0 || outcome === 'unsent') await pushDirty(space, fetchFn, holdLogsAfter)
    return folded > 0 ? { ok: true, folded } : { ok: true }
  } catch (e) {
    if (e instanceof SpaceDeletedError) {
      // 別台刪了雲端資料(這台自己刪的話,金鑰早就清掉、不會走到這裡):停止同步、資料留著,首頁提醒
      await forgetDeletedSpace(space, true)
      return { ok: false, skipped: true, reason: 'deleted' }
    }
    reportProblem(e, 'shown')
    const message = e instanceof Error ? e.message : String(e)
    // 背景同步的失敗沒有畫面可報,寫進 meta 讓導覽列紅點/牌組頁橫幅撿去顯示
    await db.meta.put({ key: 'sync_error', value: message }).catch(() => {})
    return { ok: false, error: message }
  }
}

/** 問不到空間概況的原因:連不上 / 這組金鑰的雲端資料已經刪除 / 不是產生器的格式(又不是在用的舊空間)/ 問太多次被限流 */
export type SpaceProblem = 'offline' | 'deleted' | 'invalid' | 'busy'

/**
 * 連上一組金鑰之前的確認:用哪一個金鑰、那個空間有幾副牌組。問不到就回原因(什麼都不要改)。
 * 舊版可以自訂金鑰,大小寫有差、原樣存下來;正規化後剛好像產生器格式的舊金鑰(例如 JapanN3Study)
 * 會被改寫成另一個空間 —— 正規化後的空間是空的、照原樣打的那個有東西,就用原樣的。
 * 不是產生器格式的金鑰只能連已經有資料的舊空間(伺服器不讓它開新空間,回 invalid)。
 */
export async function probeSyncKey(
  input: string, normalized: string, fetchFn: typeof fetch = fetch,
): Promise<{ key: string; decks: number } | { problem: SpaceProblem }> {
  const first = await fetchSpaceSummary(normalized, fetchFn)
  // invalid 只代表「正規化的那個不能用」,照原樣的還有機會是舊空間
  if ('problem' in first && first.problem !== 'invalid') return first
  const decks = 'problem' in first ? null : first.decks
  const fallback = decks === null ? { problem: 'invalid' as const } : { key: normalized, decks }
  const raw = input.trim()
  if ((decks !== null && decks > 0) || raw === '' || raw === normalized) return fallback
  // 照原樣的只試放得進 header 的(舊版存得下來、也真的同步過的):全形字、長音符號這類放不進去
  try {
    new Headers({ 'x-sync-space': raw })
  } catch {
    return fallback
  }
  const second = await fetchSpaceSummary(raw, fetchFn)
  if ('problem' in second) {
    // 照原樣的不是舊空間:就是正規化的那個。其他問題(沒問到)不能當成「空的」,
    // 讓人以為打錯、或連進正規化那個空的空間
    return second.problem === 'invalid' ? fallback : second
  }
  if (second.decks > 0) return { key: raw, decks: second.decks }
  return fallback
}

/**
 * 空間的概況:沒刪除的牌組數,與空間認得的每一副牌組的 id(含刪掉的;舊版伺服器沒有,是 null)。
 * 問不到回原因 —— 呼叫端就什麼都不改。伺服器還是舊版沒有這個端點(404)也算連不上,等更新後再試。
 */
export async function fetchSpaceSummary(
  space: string, fetchFn: typeof fetch = fetch,
): Promise<{ decks: number; ids: string[] | null } | { problem: SpaceProblem }> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { problem: 'offline' }
  try {
    const res = await fetchFn('/api/sync/summary', { headers: { 'x-sync-space': space }, cache: 'no-store' })
    if (res.status === 410) return { problem: 'deleted' }
    if (res.status === 429) return { problem: 'busy' }
    if (res.status === 400) {
      const data = await res.json().catch(() => null) as { error?: unknown } | null
      return { problem: data?.error === 'invalid space' ? 'invalid' : 'offline' }
    }
    if (!res.ok) return { problem: 'offline' }
    const data = await res.json() as { decks?: unknown; ids?: unknown }
    if (typeof data.decks !== 'number') return { problem: 'offline' }
    const ids = Array.isArray(data.ids) ? data.ids.filter((x): x is string => typeof x === 'string') : null
    return { decks: data.decks, ids }
  } catch {
    return { problem: 'offline' }
  }
}

/** 刪除雲端資料的結果:成功(本來就刪過也算)/ 連不上 / 被限流 / 伺服器出錯 */
export type CloudDeleteResult = 'ok' | 'offline' | 'busy' | 'failed'

/**
 * 刪除這組金鑰在雲端的所有資料(牌組、卡片、複習紀錄、設定),成功後這台停止同步、資料留著
 * (目前的金鑰是它的話;刪的是停止同步前那個空間也行)。沒成功就什麼都不改。
 * 這組金鑰之後不能再用:還在用它的其他裝置下次同步會收到 410,同樣停止同步並在首頁提醒。
 */
export async function deleteCloudData(space: string, fetchFn: typeof fetch = fetch): Promise<CloudDeleteResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline'
  let res: Response
  try {
    res = await fetchFn('/api/sync', { method: 'DELETE', headers: { 'x-sync-space': space } })
  } catch {
    return 'offline'
  }
  if (res.status === 429) return 'busy'
  if (!res.ok) return 'failed'
  await forgetDeletedSpace(space, false)
  return 'ok'
}

/**
 * 停止同步前那個空間(LAST_SPACE)後來在別台被刪了嗎:刪了的話伺服器上那些 id 都空出來了,忘掉它,
 * 之後開始同步就照原 id 帶過去(見 forgetDeletedSpace)。開始同步(adoptSyncSpace)之前呼叫;
 * 問不到就什麼都不改、照舊換 id —— 合併進已經有資料的空間時,adoptSyncSpace 會改照空間裡已經用的那一套 id。
 */
export async function dropDeletedLastSpace(fetchFn: typeof fetch = fetch): Promise<void> {
  const last = await getLastSyncSpace()
  if (last === '') return
  const s = await fetchSpaceSummary(last, fetchFn)
  if ('problem' in s && s.problem === 'deleted') await forgetDeletedSpace(last, false)
}

/**
 * 舊版自訂的金鑰(test、1234 這種,一猜就中)換成產生的:先同步一次(這台拿到空間裡的全部資料)、
 * 刪掉舊金鑰在雲端的資料,再用新金鑰把這台的資料整份帶上去 —— 舊空間刪掉之後 id 就空出來了,照原 id 帶過去,
 * 之後合併進來的其他舊金鑰裝置也照原 id(見 forgetDeletedSpace)。其他用舊金鑰的裝置下次同步會收到 410、
 * 停止同步並在首頁提醒,輸入新金鑰合併就接上。
 * 刪之前失敗什麼都沒改(回失敗的原因);刪之後才失敗,資料都還在這台、新金鑰也記下了,之後的同步會補傳。
 */
export async function replaceLegacyKey(old: string, fetchFn: typeof fetch = fetch): Promise<
  | { ok: true; key: string; upload: SyncResult }
  | { ok: false; sync: SyncResult }
  | { ok: false; deleted: Exclude<CloudDeleteResult, 'ok'> }
> {
  const first = await syncNow(fetchFn)
  // 雲端還沒有資料的舊金鑰同步不了(伺服器不讓它開新空間):沒有東西要先拉、也沒有要刪的
  const nothingThere = !first.ok && (first.error ?? '').includes('(invalid space)')
  if (!first.ok && !nothingThere) return { ok: false, sync: first }
  if (!nothingThere) {
    const d = await deleteCloudData(old, fetchFn)
    if (d !== 'ok') return { ok: false, deleted: d }
  }
  const key = generateSyncKey()
  await adoptSyncSpace(key)
  return { ok: true, key, upload: await syncNow(fetchFn) }
}

let pendingSync: ReturnType<typeof setTimeout> | undefined
let pendingSince = 0

/**
 * 連續操作一直把同步往後延的時候,從第一次要求起最多等這麼久就先同步一次。
 * 複習時每評一張就延一次:一張接一張背,整段都不會上傳,別台看到的是舊狀態,背景補推也會超過上限。
 */
export const MAX_SYNC_WAIT_MS = 60_000
/** 等到上限才推的那一次,最近這麼久的複習紀錄先留著(見 syncNow 的 holdRecentLogs) */
export const RECENT_LOG_HOLD_MS = 10_000

/**
 * 資料異動後的延遲同步:匯入、編輯、改設定之後呼叫。
 * debounce 幾秒讓連續操作(逐張編輯、連按開關)合併成一次請求,但最多等 MAX_SYNC_WAIT_MS。
 */
export function requestSync(delayMs = 3000, fetchFn: typeof fetch = fetch): void {
  const now = Date.now()
  if (pendingSync === undefined) pendingSince = now
  clearTimeout(pendingSync)
  const wait = Math.max(0, Math.min(delayMs, pendingSince + MAX_SYNC_WAIT_MS - now))
  // 等到上限才推(還在連續操作中):最近的複習紀錄先留著,剛按錯馬上復原的不會已經傳出去
  const capped = wait < delayMs
  pendingSync = setTimeout(() => {
    pendingSync = undefined
    if (!capped) { void syncNow(fetchFn); return }
    void (async () => {
      await syncNow(fetchFn, { holdRecentLogs: true })
      // 留下來的那幾筆過一會兒再推(還在評分的話,下一次延遲同步本來就會一起帶走)
      if (pendingSync === undefined && await db.review_logs.where('dirty').equals(1).count() > 0) {
        requestSync(RECENT_LOG_HOLD_MS + 1000, fetchFn)
      }
    })()
  }, wait)
}

/** keepalive 請求的內容上限:瀏覽器對「還在路上的 keepalive 請求」總共只給 64KB,超過直接失敗 */
export const KEEPALIVE_BUDGET = 60_000
let keepaliveInFlight = false

/**
 * 頁面要被收到背景時補推一次(鎖螢幕、換 App、關分頁):手機上背到一半被打斷,晚上在電腦打開才不會
 * 拿到舊狀態、同一批卡再背一次。keepalive 讓請求在頁面凍結、關閉後還能送完,但總量只有 64KB ——
 * 只挑放得下的列推一次(跟一般同步同樣父表在前),其餘留給回到前景後的同步。
 * visibilitychange 與 pagehide 常常連發,同時只送一個;推不上去也不記成同步失敗,這只是順手補推。
 */
export async function pushBeforeHidden(fetchFn: typeof fetch = fetch): Promise<void> {
  if (keepaliveInFlight) return
  keepaliveInFlight = true
  try {
    const space = await getSyncSpace()
    if (space === '' || (typeof navigator !== 'undefined' && navigator.onLine === false)) return
    const chunk = emptyChunk()
    const enc = new TextEncoder()
    let bytes = 128 // {"decks":[],"notes":[],...} 的外框
    let rows = 0
    for (const item of tagRows(await readDirty())) {
      const { dirty: _d, ...wire } = item.row
      const size = enc.encode(JSON.stringify(wire)).length + 1
      if (bytes + size > KEEPALIVE_BUDGET) break
      addToChunk(chunk, item)
      bytes += size
      rows++
    }
    if (rows === 0) return
    const res = await fetchFn('/api/sync', {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json', 'x-sync-space': space },
      body: JSON.stringify(chunkBody(chunk)),
    })
    // 回應可能永遠等不到(頁面已凍結);等得到就照一般同步清掉 dirty
    if (res.ok) await applyPushResponse(chunk, await res.json().catch(() => null) as SyncPushResponse | null, space)
  } catch {
    // 下次同步會補
  } finally {
    keepaliveInFlight = false
  }
}

export function setupAutoSync(): void {
  const run = () => { void syncNow() }
  window.addEventListener('online', run)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void pushBeforeHidden()
  })
  window.addEventListener('pagehide', () => { void pushBeforeHidden() })
  // 手機上的 PWA 常駐背景、很少冷啟動 —— 回到前景也要同步,
  // 但切分頁會讓 visibilitychange 連發,60 秒內只跑一次
  let lastRun = 0
  const guarded = () => {
    if (Date.now() - lastRun < 60_000) return
    lastRun = Date.now()
    run()
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') guarded()
  })
  setInterval(guarded, 15 * 60_000) // 長開不動的頁面(桌機掛著)每 15 分鐘補一次
  guarded()
}

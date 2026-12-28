import { decompress as zstdDecompress } from 'fzstd'
import type { Database, SqlJsStatic } from 'sql.js'
import { noteProgress, type AnkiCard, type NoteProgress } from './ankiProgress'
import { readZipEntry, zipEntries } from './zipEntry'

export interface ApkgNotetype { id: string; name: string; fieldNames: string[] }
export interface ApkgNote {
  notetypeId: string; fields: string[]
  /** 在哪一副牌組(巢狀用 ::);看不出來是空的 */
  deck: string
  /** 匯出時勾了「包含排程資訊」、而且這個字背過(或暫停了)才有 */
  progress: NoteProgress | null
}
export interface ApkgParse { notetypes: ApkgNotetype[]; notes: ApkgNote[] }

/**
 * Anki 匯出時「一律」會塞一份假的 collection.anki2(裡面只有一筆「請更新 Anki」的提示 note),
 * 所以必須依新到舊的順序取第一個存在的檔案,不能先看 collection.anki2。
 */
const COLLECTION_FILES: { name: string; zstd: boolean }[] = [
  { name: 'collection.anki21b', zstd: true },
  { name: 'collection.anki21', zstd: false },
  { name: 'collection.anki2', zstd: false },
]

/** 單字資料庫(壓縮後)最大多少:解開加上 wasm 的記憶體約是它的好幾倍,手機撐不住更大的。語音、圖片不算,那些不會去讀 */
const MAX_COLLECTION_MB = 60

const FIELD_SEP = '\u001f'

export type SqlLoader = () => Promise<SqlJsStatic>

let sqlPromise: Promise<SqlJsStatic> | null = null

/** 瀏覽器端:動態載入 sql.js 與它的 wasm(不進 PWA precache,體積約 1.2MB)。 */
const loadSqlInBrowser: SqlLoader = () => {
  if (!sqlPromise) {
    sqlPromise = (async () => {
      const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
        import('sql.js'),
        import('sql.js/dist/sql-wasm.wasm?url'),
      ])
      return initSqlJs({ locateFile: () => wasmUrl })
    })().catch((e) => { sqlPromise = null; throw e })
  }
  return sqlPromise
}

function queryRows(db: Database, sql: string): unknown[][] {
  const res = db.exec(sql)
  return res.length > 0 ? res[0].values : []
}

function tableExists(db: Database, name: string): boolean {
  return queryRows(db, `SELECT 1 FROM sqlite_master WHERE type='table' AND name='${name}'`).length > 0
}

/** 新版 schema(18)把名稱放在純文字欄位,不需要解 protobuf。 */
function readNewSchemaNotetypes(db: Database): Map<string, { name: string; fieldNames: string[] }> {
  const out = new Map<string, { name: string; fieldNames: string[] }>()
  for (const [id, name] of queryRows(db, 'SELECT id, name FROM notetypes')) {
    out.set(String(id), { name: String(name ?? ''), fieldNames: [] })
  }
  for (const [ntid, name] of queryRows(db, 'SELECT ntid, name FROM fields ORDER BY ntid, ord')) {
    out.get(String(ntid))?.fieldNames.push(String(name ?? ''))
  }
  return out
}

/** 舊版 schema(11)把所有 notetype 塞在 col.models 這個 JSON 欄位裡。 */
function readLegacyNotetypes(db: Database): Map<string, { name: string; fieldNames: string[] }> {
  const out = new Map<string, { name: string; fieldNames: string[] }>()
  const row = queryRows(db, 'SELECT models FROM col LIMIT 1')[0]
  if (!row) return out
  let models: Record<string, { name?: string; flds?: { name?: string; ord?: number }[] }>
  try {
    models = JSON.parse(String(row[0] ?? '{}'))
  } catch {
    return out
  }
  for (const [id, model] of Object.entries(models)) {
    const flds = [...(model.flds ?? [])].sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0))
    out.set(String(id), { name: String(model.name ?? ''), fieldNames: flds.map((f) => String(f.name ?? '')) })
  }
  return out
}

/** 牌組的名字。新版 decks.name 的巢狀分隔符是 0x1f,換成 ::;舊版 col.decks 這個 JSON 裡已經是 :: */
function readDeckNames(db: Database): Map<string, string> {
  if (tableExists(db, 'decks')) {
    return new Map(queryRows(db, 'SELECT id, name FROM decks')
      .map(([id, name]) => [String(id), String(name ?? '').replace(/\u001f/g, '::')]))
  }
  try {
    const decks = JSON.parse(String(queryRows(db, 'SELECT decks FROM col LIMIT 1')[0]?.[0] ?? '{}')) as Record<string, { name?: string }>
    return new Map(Object.entries(decks).map(([id, d]) => [id, String(d.name ?? '')]))
  } catch {
    return new Map()
  }
}

/** 每個字在哪一副:照它的第一張卡。被借去「篩選牌組」的看原本那副(odid) */
function readNoteDecks(db: Database): Map<unknown, string> {
  if (!tableExists(db, 'cards')) return new Map()
  const names = readDeckNames(db)
  return new Map(queryRows(db, 'SELECT nid, CASE WHEN odid != 0 THEN odid ELSE did END, MIN(id) FROM cards GROUP BY nid')
    .map(([nid, did]) => [nid, names.get(String(did)) ?? '']))
}

/**
 * Anki 的複習卡只記「從牌組建立那天數起的第幾天到期」。回傳那一天從什麼時候開始(我們的換日時間,凌晨 4 點)。
 * 建立那天是幾月幾號要用當時的時區看:在台灣建的牌組拿到美國匯入,才不會差一天
 */
function dayCounter(db: Database): (day: number) => number {
  const [crt, conf] = queryRows(db, 'SELECT crt, conf FROM col LIMIT 1')[0]
  const created = Number(crt) * 1000
  const west = tableExists(db, 'config')
    ? queryRows(db, "SELECT CAST(val AS TEXT) FROM config WHERE key = 'creationOffset'")[0]?.[0]
    : (JSON.parse(String(conf || '{}')) as { creationOffset?: number }).creationOffset
  // 用 UTC 的欄位讀出當地的日期;很舊的牌組沒記時區,就當作和這台一樣
  const date = new Date(created - Number(west ?? new Date(created).getTimezoneOffset()) * 60_000)
  return (day) => new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + day, 4).getTime()
}

/** 每個 note 的進度。全是新卡(匯出時沒勾「包含排程資訊」)就是空的;表的樣子不認得也當作沒有,字照樣匯得進來 */
function readProgress(db: Database, now: number): Map<unknown, NoteProgress> {
  const out = new Map<unknown, NoteProgress>()
  try {
    if (queryRows(db, 'SELECT 1 FROM cards WHERE type != 0 OR queue = -1 LIMIT 1').length === 0) return out
    const byNote = new Map<unknown, AnkiCard[]>()
    // 被借去「篩選牌組」的卡,原本的到期日在 odue。
    // 很舊的排程(V1)重學中的卡 type 還是 2(複習),只有 queue 是學習中,到期日寫的是幾秒而不是第幾天:換成現在的寫法(3)
    for (const [nid, ord, type, queue, day, interval, factor, reps, lapses, data] of queryRows(db,
      `SELECT nid, ord, CASE WHEN type = 2 AND queue IN (1, 3) THEN 3 ELSE type END, queue,
         CASE WHEN odid != 0 AND odue > 0 THEN odue ELSE due END, ivl, factor, reps, lapses, CAST(data AS TEXT)
       FROM cards`) as [unknown, number, number, number, number, number, number, number, number, string][]) {
      const card = { ord, type, queue, day, interval, factor, reps, lapses, data }
      const list = byNote.get(nid)
      if (list === undefined) byNote.set(nid, [card])
      else list.push(card)
    }
    const dayAt = dayCounter(db)
    for (const [nid, cards] of byNote) {
      const progress = noteProgress(cards, dayAt, now)
      if (progress !== null) out.set(nid, progress)
    }
  } catch {
    out.clear()
  }
  return out
}

/** 不是 Anki 的資料庫(沒有單字的表)回 null */
function readCollection(db: Database, now: number): ApkgParse | null {
  if (!tableExists(db, 'notes')) return null

  const types = tableExists(db, 'notetypes') ? readNewSchemaNotetypes(db) : readLegacyNotetypes(db)

  const decks = readNoteDecks(db)
  const progress = readProgress(db, now)
  const notes: ApkgNote[] = []
  /** 每種筆記類型最多有幾個欄位 */
  const widths = new Map<string, number>()
  for (const [id, mid, flds] of queryRows(db, 'SELECT id, mid, flds FROM notes')) {
    const notetypeId = String(mid)
    const fields = String(flds ?? '').split(FIELD_SEP)
    notes.push({ notetypeId, fields, deck: decks.get(id) ?? '', progress: progress.get(id) ?? null })
    widths.set(notetypeId, Math.max(widths.get(notetypeId) ?? 0, fields.length))
  }

  const notetypes = [...widths].map(([id, width]) => {
    const t = types.get(id)
    // notetype 被改過時,note 的欄位數可能和目前定義不同 — 用序號補齊,讓使用者仍能對應
    const fieldNames = [...(t?.fieldNames ?? [])]
    while (fieldNames.length < width) fieldNames.push(`欄位 ${fieldNames.length + 1}`)
    return { id, name: t?.name || `筆記類型 ${id}`, fieldNames }
  })
  return { notetypes, notes }
}

const INCOMPLETE = '檔案不完整（可能只下載了一半）。請重新下載，或在 Anki 用「匯出」選 .apkg 格式重新匯出一次。'

async function extractCollectionBytes(apkg: Blob): Promise<Uint8Array> {
  const files = await zipEntries(apkg, (name) => name === 'xl/workbook.xml' || COLLECTION_FILES.some((f) => f.name === name))
  if (files === null) {
    // 開頭是 zip、結尾的目錄卻不見了:下載到一半
    throw new Error(await apkg.slice(0, 4).text() === 'PK\u0003\u0004' ? INCOMPLETE
      : '這不像是 Anki 牌組檔（.apkg）：無法解開壓縮檔。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
  }
  for (const { name, zstd } of COLLECTION_FILES) {
    const entry = files.get(name)
    if (entry === undefined) continue
    const mb = entry.size / 1024 / 1024
    if (mb > MAX_COLLECTION_MB) throw new Error(`這副牌組的文字太多（${mb.toFixed(0)} MB），目前上限 ${MAX_COLLECTION_MB} MB。請在 Anki 分成幾副匯出`)
    const raw = await readZipEntry(apkg, entry)
    try {
      if (raw !== null) return zstd ? zstdDecompress(raw) : raw
    } catch { /* 和解不開 zip 一樣處理 */ }
    throw new Error(INCOMPLETE)
  }
  if (files.size > 0) throw new Error('這是 Excel 檔，請切到上面的「Excel」再選一次')
  throw new Error('這不像是 Anki 牌組檔（.apkg）：裡面找不到單字資料。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
}

/** 解析 .apkg,取出 note 的文字、欄位名稱和複習進度。不含媒體與 tags。 */
export async function parseApkg(apkg: Blob, loadSql: SqlLoader = loadSqlInBrowser): Promise<ApkgParse> {
  const bytes = await extractCollectionBytes(apkg)
  const SQL = await loadSql()
  let db: Database | undefined
  let parsed: ApkgParse | null
  try {
    db = new SQL.Database(bytes) // 內容不對的也開得起來,讀的時候才丟錯
    parsed = readCollection(db, Date.now())
  } catch {
    throw new Error('這個牌組檔壞了，讀不出內容。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
  } finally {
    db?.close()
  }
  if (parsed === null) throw new Error('這個檔案裡讀不到單字，可能不是 Anki 匯出的牌組檔。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
  return parsed
}

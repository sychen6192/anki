import { decompress as zstdDecompress } from 'fzstd'
import type { Database, SqlJsStatic } from 'sql.js'
import { readZipEntry, zipEntries } from './zipEntry'

export interface ApkgNotetype { id: string; name: string; fieldNames: string[]; noteCount: number }
export interface ApkgNote { notetypeId: string; fields: string[] }
export interface ApkgParse {
  notetypes: ApkgNotetype[]
  notes: ApkgNote[]
  /** apkg 內卡片最多的牌組名(人類可讀,巢狀用 ::),用來當預設牌組名稱 */
  deckName: string
}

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

/** 新版 decks.name 的巢狀分隔符是 0x1f,不是 ::;舊版 col.decks JSON 則已經是 ::。 */
function readMainDeckName(db: Database): string {
  const top = queryRows(
    db,
    `SELECT CASE WHEN odid != 0 THEN odid ELSE did END AS home, COUNT(*) AS n
     FROM cards GROUP BY home ORDER BY n DESC LIMIT 1`,
  )[0]
  if (!top) return ''
  const deckId = String(top[0])

  if (tableExists(db, 'decks')) {
    const row = queryRows(db, `SELECT name FROM decks WHERE id = ${deckId}`)[0]
    return row ? String(row[0] ?? '').replace(/\u001f/g, '::') : ''
  }
  const col = queryRows(db, 'SELECT decks FROM col LIMIT 1')[0]
  if (!col) return ''
  try {
    const decks: Record<string, { name?: string }> = JSON.parse(String(col[0] ?? '{}'))
    return String(decks[deckId]?.name ?? '')
  } catch {
    return ''
  }
}

/** 不是 Anki 的資料庫(沒有單字的表)回 null */
function readCollection(db: Database): ApkgParse | null {
  if (!tableExists(db, 'notes')) return null

  const types = tableExists(db, 'notetypes') ? readNewSchemaNotetypes(db) : readLegacyNotetypes(db)

  const notes: ApkgNote[] = []
  const counts = new Map<string, number>()
  for (const [mid, flds] of queryRows(db, 'SELECT mid, flds FROM notes')) {
    const notetypeId = String(mid)
    notes.push({ notetypeId, fields: String(flds ?? '').split(FIELD_SEP) })
    counts.set(notetypeId, (counts.get(notetypeId) ?? 0) + 1)
  }

  const notetypes: ApkgNotetype[] = [...counts.entries()]
    .map(([id, noteCount]) => {
      const t = types.get(id)
      const widest = Math.max(0, ...notes.filter((n) => n.notetypeId === id).map((n) => n.fields.length))
      // notetype 被改過時,note 的欄位數可能和目前定義不同 — 用序號補齊,讓使用者仍能對應
      const fieldNames = [...(t?.fieldNames ?? [])]
      while (fieldNames.length < widest) fieldNames.push(`欄位 ${fieldNames.length + 1}`)
      return { id, name: t?.name || `筆記類型 ${id}`, fieldNames, noteCount }
    })
    .sort((a, b) => b.noteCount - a.noteCount)

  return { notetypes, notes, deckName: tableExists(db, 'cards') ? readMainDeckName(db) : '' }
}

const INCOMPLETE = '檔案不完整（可能只下載了一半）。請重新下載，或在 Anki 用「匯出」選 .apkg 格式重新匯出一次。'

async function extractCollectionBytes(apkg: Blob): Promise<Uint8Array> {
  const files = await zipEntries(apkg, COLLECTION_FILES.map((f) => f.name))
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
  throw new Error('這不像是 Anki 牌組檔（.apkg）：裡面找不到單字資料。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
}

/** 解析 .apkg,取出 note 文字與欄位名稱。不含排程、媒體與 tags。 */
export async function parseApkg(apkg: Blob, loadSql: SqlLoader = loadSqlInBrowser): Promise<ApkgParse> {
  const bytes = await extractCollectionBytes(apkg)
  const SQL = await loadSql()
  let db: Database | undefined
  let parsed: ApkgParse | null
  try {
    db = new SQL.Database(bytes) // 內容不對的也開得起來,讀的時候才丟錯
    parsed = readCollection(db)
  } catch {
    throw new Error('這個牌組檔壞了，讀不出內容。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
  } finally {
    db?.close()
  }
  if (parsed === null) throw new Error('這個檔案裡讀不到單字，可能不是 Anki 匯出的牌組檔。請在 Anki 用「匯出」選 .apkg 格式重新匯出一次。')
  return parsed
}

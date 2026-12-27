import type { Table } from 'dexie'
import { db, normalizeRow, type Local } from '../db/db'
import { stampAfter, stampInOrder } from '../db/stamp'
import { PENDING_FOLD, readRekeyed, REKEYED, resolveRekeyed } from './space'
import type { CardRecord, DeckRecord, NoteRecord, ReviewLogRecord, SettingRecord } from '../../shared/types'

function stripDirty<T extends { dirty: 0 | 1 }>(rows: T[]): Omit<T, 'dirty'>[] {
  return rows.map(({ dirty: _d, ...rest }) => rest)
}

/** exportedAt:手機上兩步備份時拿同一個時間重新匯出一次,比對內容有沒有變(見設定頁) */
export async function exportBackup(exportedAt = Date.now()): Promise<string> {
  return JSON.stringify({
    version: 1,
    exported_at: exportedAt,
    decks: stripDirty(await db.decks.toArray()),
    notes: stripDirty(await db.notes.toArray()),
    cards: stripDirty(await db.cards.toArray()),
    review_logs: stripDirty(await db.review_logs.toArray()),
    settings: stripDirty(await db.settings.toArray()),
  })
}

// settings 是後來加的:舊備份沒有這個 key,parseBackup 會當成空陣列
const TABLES = ['decks', 'notes', 'cards', 'review_logs', 'settings'] as const

/**
 * 還原前先把備份檔看過一遍。這裡是最容易吃到壞資料的地方(手動編輯過、下載到一半、
 * 或根本選錯檔案),而清空本機是不可逆的 —— 與其讓 bulkAdd 在交易中途丟出看不懂的
 * Dexie 錯誤、或塞進缺欄位的資料讓之後的排程算出 NaN,不如在動手前就講清楚哪裡不對。
 */
function parseBackup(json: string): Record<string, Record<string, unknown>[]> {
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error('這不是有效的 JSON 檔')
  }
  if (data === null || typeof data !== 'object') throw new Error('備份檔格式不正確')
  const obj = data as Record<string, unknown>
  // 沒有 version 的多半是選錯檔案(別的 JSON),不是版本太新:講清楚該選哪一個
  if (obj.version === undefined) throw new Error('這不是字卡的備份檔；備份檔的檔名像「字卡備份-日期.json」')
  if (obj.version !== 1) throw new Error('不支援的備份版本')

  const out: Record<string, Record<string, unknown>[]> = {}
  for (const table of TABLES) {
    const rows = obj[table] ?? []
    if (!Array.isArray(rows)) throw new Error(`備份檔的 ${table} 不是陣列`)
    for (const row of rows) {
      if (row === null || typeof row !== 'object' || typeof (row as { id?: unknown }).id !== 'string') {
        throw new Error(`備份檔的 ${table} 裡有缺少 id 的資料`)
      }
    }
    out[table] = rows as Record<string, unknown>[]
  }
  // new_per_day 若不是數字,之後每日新卡額度會算成 NaN,佇列會靜默變成空的
  for (const deck of out.decks) {
    if (typeof deck.new_per_day !== 'number' || !Number.isFinite(deck.new_per_day)) {
      throw new Error('備份檔的牌組缺少每日新卡上限（new_per_day）')
    }
  }
  return out
}

export interface BackupSummary {
  exportedAt: number | null
  decks: number
  words: number
  reviews: number
}

/** 還原前給使用者看的內容摘要(只算沒刪除的牌組與單字);檔案不對會丟出和還原時一樣的錯誤 */
export function describeBackup(json: string): BackupSummary {
  const data = parseBackup(json)
  const exportedAt = (JSON.parse(json) as { exported_at?: unknown }).exported_at
  const live = (rows: Record<string, unknown>[]) => rows.filter((r) => !r.deleted).length
  return {
    exportedAt: typeof exportedAt === 'number' && Number.isFinite(exportedAt) ? exportedAt : null,
    decks: live(data.decks),
    words: live(data.notes),
    reviews: data.review_logs.length,
  }
}

export async function importBackup(json: string): Promise<void> {
  const data = parseBackup(json)
  // 舊備份、手動改過的檔案可能沒有時間:當成最舊的
  const stampOf = (r: Record<string, unknown>) => (
    typeof r.updated_at === 'number' && Number.isFinite(r.updated_at) ? r.updated_at : 0)
  // parseBackup 已擋掉最容易出事的情況(不是陣列、缺 id、new_per_day 不是數字);
  // 其餘欄位沿用備份檔內容,這裡的 as 是把驗證過的資料交回原本的型別。
  const as = <T>(rows: unknown[]) => rows as T[]
  await db.transaction('rw', [db.decks, db.notes, db.cards, db.review_logs, db.settings, db.meta], async () => {
    // Restore-wins: 還原是災難復原的最後手段,必須贏過雲端與其他裝置既有的資料——
    // 即使雲端那筆的 updated_at 比備份檔內容新(包含墓碑/刪除)。所以把每一列的
    // updated_at 重新蓋成「現在」,讓下次同步的 LWW 判定還原內容嚴格較新而覆蓋雲端。
    // 這台現有的列(同步過就是雲端的列)可能帶著比現在還晚的時間(別台的時鐘快),要比它們都晚。
    // review_logs 是不可變事件(以 id 冪等去重,不走 LWW),不重蓋時間戳。
    const t = stampAfter((await Promise.all(
      [db.decks, db.notes, db.cards, db.settings].map((table) => (table as Table<{ updated_at: number }>).toArray()))).flat())
    const withDirty = (r: object, at = t) => ({ ...r, dirty: 1 as const, updated_at: at })
    // 舊備份沒有後來才加的欄位(重音、例句、已會/先不學…):補上預設值。缺了不只是顯示的問題 ——
    // 少一格的卡片不在索引裡,佇列會看不到它(見 db.ts 的 normalizeRow)。字維持原本的先後
    const notes = stampInOrder(data.notes.map((r) => ({ ...r, updated_at: stampOf(r) })), t)
      .map((r) => normalizeRow('notes', withDirty(r, r.updated_at)))
    const cards = data.cards.map((r) => normalizeRow('cards', withDirty(r)))
    // 備份當時就刪掉的牌組比所有的字都晚:不然會被「最近刪除的牌組」當成今天刪的(見 repo.ts 的 notesDeletedWith)
    const afterNotes = stampAfter(notes.slice(-1), t)
    const decks = data.decks.map((r) => withDirty(r, r.deleted ? afterNotes : t))
    await db.decks.clear(); await db.decks.bulkAdd(as<Local<DeckRecord>>(decks))
    await db.notes.clear(); await db.notes.bulkAdd(as<Local<NoteRecord>>(notes))
    await db.cards.clear(); await db.cards.bulkAdd(as<Local<CardRecord>>(cards))
    await db.review_logs.clear()
    await db.review_logs.bulkAdd(as<Local<ReviewLogRecord>>(data.review_logs.map((r) => ({ ...r, dirty: 1 as const }))))
    await db.settings.clear(); await db.settings.bulkAdd(as<Local<SettingRecord>>(data.settings.map((r) => withDirty(r))))
    await db.meta.delete('sync_cursor') // 下次同步全量重拉,restore-wins 讓還原內容覆蓋雲端與其他裝置
    await db.meta.delete(REKEYED) // 之前換過的 id 跟這份備份無關;還原後的同步撞到別的空間會重新記
    await db.meta.delete(PENDING_FOLD) // 還原成備份的樣子,不再去併之前合併時記下的牌組
  })
}

/**
 * 同步中還原備份的第二步:還原後同步一次(備份推上去,雲端有、備份沒有的也會被拉回來),
 * 再把「備份裡沒有的」牌組、字、卡片標成刪除,下一次同步推上去 ——
 * 還原完的樣子才會跟備份一樣,而不是「備份 + 之後新增的東西」。回傳標成刪除的列數。
 * 整副刪掉的牌組,30 天內可以從「最近刪除的牌組」救回來(字的時間不早於牌組的,見 repo.ts 的 restoreDeck)。
 * 備份來自別的空間時,同步會把它的列換成新 id(見 space.ts rekeyConflicts),換過的也算備份裡的。
 */
export async function pruneToBackup(json: string): Promise<number> {
  const data = parseBackup(json)
  const rekeyed = await readRekeyed()
  const idsOf = (rows: Record<string, unknown>[]) => new Set(rows.flatMap((r) => {
    const id = r.id as string
    const latest = resolveRekeyed(rekeyed, id) // 換過不只一次的,照最後的 id 認
    return latest === id ? [id] : [id, latest]
  }))
  const keep = { decks: idsOf(data.decks), notes: idsOf(data.notes), cards: idsOf(data.cards) }
  return db.transaction('rw', [db.decks, db.notes, db.cards], async () => {
    const extraOf = async <T extends { id: string; deleted: 0 | 1 }>(table: Table<T, string>, ids: Set<string>) =>
      (await table.toArray()).filter((r) => !r.deleted && !ids.has(r.id)).map((r) => ({ ...r, deleted: 1 as const, dirty: 1 as const }))
    const decks = await extraOf(db.decks, keep.decks)
    const notes = await extraOf(db.notes, keep.notes)
    const cards = await extraOf(db.cards, keep.cards)
    const t = stampAfter(decks)
    await db.decks.bulkPut(decks.map((d) => ({ ...d, updated_at: t })))
    await db.notes.bulkPut(stampInOrder(notes, t))
    await db.cards.bulkPut(cards.map((c) => ({ ...c, updated_at: stampAfter([c], t) })))
    return decks.length + notes.length + cards.length
  })
}

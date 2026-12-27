import Dexie, { type Table } from 'dexie'
import type { DeckRecord, NoteRecord, CardRecord, ReviewLogRecord, SettingRecord } from '../../shared/types'

export type Local<T> = T & { dirty: 0 | 1 }
/** deleted_seen_at:這台什麼時候看到別台把它刪了(只存在這台)。很久沒開的裝置同步上來的刪除,時間可能是一個月前 */
export type LocalDeck = Local<DeckRecord & { deleted_seen_at?: number }>
export interface MetaRow { key: string; value: number | string }

/** 拿掉只存在這台的欄位:推上雲端、寫進備份檔的 */
export function withoutLocal<T>(rows: Local<T>[]): T[] {
  return rows.map(({ dirty: _d, deleted_seen_at: _s, ...rest }: Local<T> & { deleted_seen_at?: number }) => rest as unknown as T)
}

/** 下一次把雲端的都拉完之後,整張表整理一次(見 sync.ts 的 reconcile) */
export const RECONCILE_PENDING = 'reconcile_pending'

/**
 * 後來才加的欄位與它的預設值:舊資料、舊備份、還沒更新的伺服器都可能沒有。
 * notes.example 不在這裡:沒有這欄代表「不知道」,補成空字串推上去會把別台寫好的例句洗掉(見 shared/types.ts)
 */
const ROW_DEFAULTS = {
  notes: { accent: '', reversed: 0, deleted: 0 },
  cards: { suspended: 0, deleted: 0 },
} as const

/**
 * 補上缺的欄位(型別不對也當成沒有);都有就原樣傳回同一個物件。
 * 進到本機資料庫的列都要過這一關:缺了 suspended 或 deleted 的卡不會出現在複合索引裡,
 * 等於從佇列上無聲消失。
 */
export function normalizeRow<T extends object>(table: 'notes' | 'cards', row: T): T {
  const defaults: Record<string, string | number> = ROW_DEFAULTS[table]
  const r = row as Record<string, unknown>
  let out: Record<string, unknown> | null = null
  for (const [key, value] of Object.entries(defaults)) {
    if (typeof r[key] === typeof value) continue
    out ??= { ...r }
    out[key] = value
  }
  return (out ?? row) as T
}

export class AppDB extends Dexie {
  decks!: Table<LocalDeck, string>
  notes!: Table<Local<NoteRecord>, string>
  cards!: Table<Local<CardRecord>, string>
  review_logs!: Table<Local<ReviewLogRecord>, string>
  settings!: Table<Local<SettingRecord>, string>
  meta!: Table<MetaRow, string>

  constructor() {
    super('anki-pwa')
    this.version(1).stores({
      decks: 'id, dirty',
      notes: 'id, deck_id, dirty',
      cards: 'id, note_id, deck_id, due, dirty',
      review_logs: 'id, card_id, reviewed_at, dirty',
      meta: 'key',
    })
    this.version(2).stores({
      decks: 'id, dirty',
      notes: 'id, deck_id, dirty',
      cards: 'id, note_id, deck_id, due, dirty',
      review_logs: 'id, card_id, reviewed_at, dirty',
      meta: 'key',
    }).upgrade(async (tx) => {
      // 只補沒有的,不覆蓋既有值 —— 這個 upgrade 對每個裝置只會跑一次而且不可逆,
      // 萬一升級當下已經有帶 accent 的資料(例如升級前剛同步進來),不該被清掉。
      await tx.table('notes').toCollection().modify((n: { accent?: string }) => {
        if (typeof n.accent !== 'string') n.accent = ''
      })
    })
    // v3:settings 表(FSRS 參數、目標保持率),跟四張同步表一樣帶 dirty 走同步
    this.version(3).stores({
      decks: 'id, dirty',
      notes: 'id, deck_id, dirty',
      cards: 'id, note_id, deck_id, due, dirty',
      review_logs: 'id, card_id, reviewed_at, dirty',
      settings: 'id, dirty',
      meta: 'key',
    })
    // v4:cards.suspended(0 學習中 / 1 暫停 / 2 已經會了)。與 accent 同一套:只補沒有的
    this.version(4).stores({
      decks: 'id, dirty',
      notes: 'id, deck_id, dirty',
      cards: 'id, note_id, deck_id, due, dirty',
      review_logs: 'id, card_id, reviewed_at, dirty',
      settings: 'id, dirty',
      meta: 'key',
    }).upgrade(async (tx) => {
      await tx.table('cards').toCollection().modify((c: { suspended?: number }) => {
        if (typeof c.suspended !== 'number') c.suspended = 0
      })
    })
    // v5:三組複合索引,給畫面的查詢用的(見 queries.ts):卡片與紀錄會一直長,首頁與複習只讀需要的列,
    // 不把整張表撈出來。複合索引裡任何一格缺值,那一列就不在索引裡 —— 等於從畫面上消失。所以缺的一律補上,
    // 從伺服器或備份進來的列也一樣(normalizeRow)
    this.version(5).stores({
      decks: 'id, dirty',
      notes: 'id, deck_id, dirty, [deck_id+deleted]',
      cards: 'id, note_id, deck_id, due, dirty, lapses, [deck_id+deleted+suspended+state+due]',
      review_logs: 'id, card_id, reviewed_at, dirty, [state+rating+reviewed_at]',
      settings: 'id, dirty',
      meta: 'key',
    }).upgrade(async (tx) => {
      // 傳回 false = 這一列不用寫(卡片幾乎都已經齊全,不必整張表重寫一遍)
      const fill = (table: 'notes' | 'cards') => tx.table(table).toCollection().modify((row: object, ref) => {
        const fixed = normalizeRow(table, row)
        if (fixed === row) return false
        ref.value = fixed
      })
      await fill('notes')
      await fill('cards')
      // 更新後第一次同步從頭核對一次。以前合併留下的殘骸(字搬走了、卡片還在原本那副)只看新的變更找不到;
      // 別台先更新、寫了例句,這台的舊版剛好也改了同一個字的話,例句只留在伺服器上,游標已經過了那一列
      await tx.table('meta').delete('sync_cursor')
      await tx.table('meta').put({ key: RECONCILE_PENDING, value: 1 })
    })
  }
}

export const db = new AppDB()

/**
 * 0 = 還在;1 = 刪掉了;2 = 整副刪掉的牌組,和跟著它一起刪掉的字。復原牌組時只有 2 的字回來,
 * 之前就一個一個刪掉的(1)不會。舊版 App 只寫 0 和 1,看到 2 也當成刪掉
 */
export type Deleted = 0 | 1 | 2

export interface DeckRecord {
  id: string; name: string; new_per_day: number
  updated_at: number; deleted: Deleted
}

export interface NoteRecord {
  id: string; deck_id: string
  expression: string; reading: string; meaning: string; reversed: 0 | 1
  accent: string
  /**
   * 例句(選填,可以多行:日文一行、翻譯一行)。沒有這一欄 = 不知道(舊版 App 存下來的),不是「沒有例句」:
   * 推上去時伺服器會留著原本的,所以不要自己補成空字串
   */
  example?: string
  updated_at: number; deleted: Deleted
}

/** 0 = 學習中;1 = 暫停(先不看);2 = 已經會了(不用學)。1 與 2 都不進佇列、不算到期,只差標籤與意圖。 */
export type CardSuspended = 0 | 1 | 2

export interface CardRecord {
  id: string; note_id: string; deck_id: string
  direction: 'forward' | 'reverse'
  due: number; stability: number; difficulty: number
  elapsed_days: number; scheduled_days: number; learning_steps: number
  reps: number; lapses: number; state: number; last_review: number | null
  suspended: CardSuspended
  updated_at: number; deleted: 0 | 1
}

export interface ReviewLogRecord {
  id: string; card_id: string; rating: number; state: number; due: number
  stability: number; difficulty: number
  elapsed_days: number; last_elapsed_days: number; scheduled_days: number
  reviewed_at: number
}

/**
 * 使用者層級的設定(FSRS 參數、目標保持率):id 是設定名稱,value 是 JSON 字串。
 * 跟 decks 一樣走 updated_at 的 LWW —— 排程參數必須在每台裝置一致,否則同一張卡
 * 在手機和電腦上會排出不同的間隔。
 */
export interface SettingRecord {
  id: string; value: string
  updated_at: number; deleted: 0 | 1
}

export interface SyncPush {
  decks: DeckRecord[]; notes: NoteRecord[]
  cards: CardRecord[]; review_logs: ReviewLogRecord[]
  /** 舊 client 不會送;伺服器對缺的表直接略過 */
  settings?: SettingRecord[]
}

export type SyncPullResponse = SyncPush & {
  settings: SettingRecord[]; seq: number
  /** 後面還有,從 seq 接著拉(分頁時才有;舊版伺服器一次給全部) */
  more?: true
  /**
   * 資料庫上次從備份還原的時間(scripts/restore-db.mjs 記下的),沒還原過就沒有。和這台上次看到的不一樣,
   * 就是伺服器退回去過:從頭核對一次,把它沒有的補上去(見 src/lib/sync.ts 的 pullOnce)
   */
  restored_at?: number
}

/** 會撞到別的空間的資料表(設定表的 id 在伺服器上帶空間前綴,不會撞) */
export type ConflictTable = 'decks' | 'notes' | 'cards' | 'review_logs'

/**
 * skipped:伺服器沒存下的列 id(欄位型別不合法、id 已經是別的空間的、或參照了別的空間的列),客戶端據此保留 dirty。
 * conflicts:id 已經屬於別的空間的列。伺服器不會把它們搬過來,客戶端換一組新 id 再推(見 space.ts rekeyConflicts)。
 * 舊版 worker 不回 conflicts。
 */
export interface SyncPushResponse {
  ok: true
  skipped: string[]
  conflicts?: Partial<Record<ConflictTable, string[]>>
  /** 存不下(例如欄位太長)、空間裡也沒有的列:這次同步後面幾批裡,它們的子列先留著不推 */
  held?: string[]
}

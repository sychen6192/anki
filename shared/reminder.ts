/** 沒打開 App 這麼多天就不再提醒,伺服器上的推播位址一起刪掉;之後再打開,提醒會自己接回來 */
export const REMINDER_IDLE_DAYS = 30

/** PUT /api/reminder 的內容。endpoint 是瀏覽器給的推播位址,只有這台裝置和伺服器知道 */
export interface ReminderRequest {
  endpoint: string
  /** 當地時間幾點,'HH:MM' */
  time: string
  /** 時區(IANA 名稱,例如 Asia/Taipei):日光節約前後都照當地時間送 */
  tz: string
  /** 這一刻之前不用送:今天的已經背完了 */
  after?: number
}

export const isReminderTime = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s)

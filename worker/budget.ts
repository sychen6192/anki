const DAY = 86400_000

/**
 * 每個來源一天最多上傳多少。只限次數(wrangler.jsonc 的 ratelimits)擋不住一直送大包的:一個請求可以有 4 MB,
 * 一支腳本幾個小時就能塞滿資料庫(最大 10 GB),所有人的同步都跟著失敗;D1 的寫入照列數收費,也沒有花費上限可以設。
 * 抓得很寬:二十萬筆複習紀錄整份重推一次(換金鑰、還原備份)約 100 MB;學校、行動網路很多人共用一個 IP 也夠
 */
export const DAILY_UPLOAD_BYTES = 500_000_000
/** 一列至少算這麼多:很小的列一樣要付一列的錢 */
const MIN_ROW_BYTES = 500

const dayOf = (now: number): number => Math.floor(now / DAY)

/** 記下這個來源又上傳了多少;今天的額度已經用完就不記,回 false。最後一次可以超過一點,不必讓人剛好卡在一半 */
export async function spendUpload(db: D1Database, who: string, bytes: number, rows: number, now = Date.now()): Promise<boolean> {
  const row = await db.prepare(`
    INSERT INTO upload_usage (who, day, bytes) VALUES (?1, ?2, ?3)
    ON CONFLICT (who, day) DO UPDATE SET bytes = bytes + excluded.bytes WHERE bytes < ?4
    RETURNING bytes
  `).bind(who, dayOf(now), Math.max(bytes, rows * MIN_ROW_BYTES), DAILY_UPLOAD_BYTES).first()
  return row !== null
}

/** 額度幾秒之後重新開始算(UTC 換日,台灣早上八點) */
export const secondsToNextDay = (now = Date.now()): number => Math.ceil(((dayOf(now) + 1) * DAY - now) / 1000)

/** 只留今天的(每天清理時跑,見 worker/cleanup.ts) */
export const dropOldUsage = (db: D1Database, now: number): D1PreparedStatement =>
  db.prepare('DELETE FROM upload_usage WHERE day < ?').bind(dayOf(now))

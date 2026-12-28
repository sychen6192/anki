import { SHARE_DAYS, TRASH_DAYS } from '../shared/limits'
import { dropOldUsage } from './budget'
import { dropIdleReminders } from './reminders'

const DAY = 86400_000

/**
 * 每天跑一次的清理(wrangler.jsonc 的 triggers),兌現隱私權政策寫的保留期限:
 * - 過期的分享刪掉
 * - 刪除超過 TRASH_DAYS 天的牌組與字:清掉文字內容,留下 id 與刪除標記 —— 很久沒開的裝置同步時,
 *   還要靠它知道這筆已經刪了。updated_at 與 server_seq 不動,其他裝置不會因此重新下載
 * - 很久沒打開 App 的提醒刪掉
 * - 昨天以前的上傳量(連著 IP)刪掉
 */
export async function cleanup(db: D1Database, now = Date.now()): Promise<void> {
  const trash = now - TRASH_DAYS * DAY
  await db.batch([
    db.prepare('DELETE FROM shares WHERE created_at < ?').bind(now - SHARE_DAYS * DAY),
    db.prepare("UPDATE decks SET name = '' WHERE deleted <> 0 AND name <> '' AND updated_at < ?").bind(trash),
    db.prepare(`UPDATE notes SET expression = '', reading = '', meaning = '', accent = '', example = ''
      WHERE deleted <> 0 AND expression <> '' AND updated_at < ?`).bind(trash),
    dropIdleReminders(db, now),
    dropOldUsage(db, now),
  ])
}

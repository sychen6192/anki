import { db } from '../db/db'
import { currentStreak, dueToday } from '../db/queries'
import { startOfToday } from './queue'

export interface ReminderNote {
  title: string
  body: string
  /** 今天還有幾張(App 圖示上的數字);算不出來是 null */
  due: number | null
}

/** 資料讀不到(空間滿了、資料庫沒回應)、一副牌組都沒有:照樣要跳通知,只是說不出幾張 */
export const PLAIN_NOTE: ReminderNote = { title: '今天的複習時間到了', body: '打開字卡看看今天要背哪些。', due: null }

/** 每天提醒的通知要寫什麼。張數的算法、說法都和首頁一樣 */
export async function reminderNote(now = Date.now()): Promise<ReminderNote> {
  if (await db.decks.filter((d) => !d.deleted).count() === 0) return PLAIN_NOTE
  const today = startOfToday(now)
  const [due, streak, answered] = await Promise.all([
    dueToday(now), currentStreak(today), db.review_logs.where('reviewed_at').aboveOrEqual(today).count(),
  ])
  if (due === 0) {
    return answered > 0
      ? { title: '今天完成了', body: `已經連續複習 ${streak} 天。`, due }
      : { title: '今天沒有要複習的卡', body: '想多背一點，打開字卡再學幾張新的。', due }
  }
  return {
    title: `今天還有 ${due} 張`,
    body: answered > 0 ? `今天複習了 ${answered} 次，接著把剩下的背完。`
      // 昨天才開始的「連續 1 天」沒什麼好說的
      : streak > 1 ? `已經連續複習 ${streak} 天。` : '點一下就開始複習。',
    due,
  }
}

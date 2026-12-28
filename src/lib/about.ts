import { db } from '../db/db'
import { reminderOn, reminderSupport, reminderTime } from './reminder'
import { isStandaloneApp } from './share'
import { countLocalContents, getSyncSpace } from './space'

/** 版本:最後一個 commit 的日期與短碼,例如 2026.12.27（45977f0）。開發、測試時是空的 */
export const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? ''

/** 客服信箱與經營者名稱:部署的人自己設(見 README「版本與聯絡方式」)。沒設就不顯示,不放假的聯絡方式 */
export const SUPPORT_EMAIL = (import.meta.env.VITE_SUPPORT_EMAIL ?? '').trim()
export const OPERATOR_NAME = (import.meta.env.VITE_OPERATOR_NAME ?? '').trim()
/** 給所有人看的公告(維護、條款改動、停止服務),出現在首頁最上面。同樣是部署的人設的,沒設就沒有 */
export const NOTICE = (import.meta.env.VITE_NOTICE ?? '').trim()

export function mailto(to: string, subject: string, body: string): string {
  // 信件的換行是 CRLF,有的郵件程式只認這個
  const text = body.replace(/\r?\n/g, '\r\n')
  return `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`
}

/** 附在回報信裡的環境資訊。使用者寄出前看得到、可以刪;不放同步金鑰和任何單字內容 */
export async function diagnostics(ua: string = navigator.userAgent): Promise<string> {
  const [{ decks, words }, logs, space, last, error, kept] = await Promise.all([
    countLocalContents(), db.review_logs.count(), getSyncSpace(), db.meta.get('last_sync_at'), db.meta.get('sync_error'),
    navigator.storage?.persisted?.().catch(() => false),
  ])
  const lines = [
    `版本：${APP_VERSION || '開發版'}`,
    `開啟方式：${isStandaloneApp() ? '主畫面的 App' : '瀏覽器'}`,
    `瀏覽器：${ua}`,
    `資料：${decks} 副牌組、${words} 個字、${logs} 次複習（${kept === true ? '瀏覽器不會自動清掉' : '瀏覽器空間不足時可能清掉'}）`,
    `同步：${space === '' ? '沒有開啟' : `已開啟，上次成功 ${last === undefined ? '（還沒有）' : new Date(Number(last.value)).toISOString()}`}`,
    `提醒：${!reminderOn() ? '沒有打開' : `${reminderTime()}（${reminderSupport() === 'yes' ? `通知權限 ${Notification.permission}` : '這個瀏覽器不支援'}）`}`,
  ]
  if (error !== undefined) lines.push(`同步錯誤：${String(error.value)}`)
  return lines.join('\n')
}

/** 回報問題的信:上面留白給使用者寫,下面是環境資訊 */
export const reportMail = (info: string): string =>
  mailto(SUPPORT_EMAIL, '字卡：回報問題', `（請寫下遇到的狀況，以及怎麼操作會發生）\n\n\n---\n下面這幾行幫我們找原因，不想附上可以刪掉：\n${info}`)

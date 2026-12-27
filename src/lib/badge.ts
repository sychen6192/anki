import { db } from '../db/db'
import { countOf, decksToday } from '../db/queries'
import { isStandaloneApp } from './share'

type BadgeNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>
  clearAppBadge?: () => Promise<void>
}

/** App 圖示上的數字(今天還有幾張)。只有裝成 App 的看得到;不支援、沒有權限(iPhone 要先允許通知)就算了 */
export async function showBadge(count: number): Promise<void> {
  const nav = navigator as BadgeNavigator
  if (!isStandaloneApp() || typeof nav.setAppBadge !== 'function') return
  try {
    await (count > 0 ? nav.setAppBadge(count) : nav.clearAppBadge?.())
  } catch {
    // 見上面的說明
  }
}

/**
 * 離開 App 的那一刻更新數字:複習到一半就關掉的話,圖示上才是真的剩幾張。
 * 在 App 裡時看不到圖示,不必每答一張就重算
 */
export function setupBadge(): void {
  if (typeof (navigator as BadgeNavigator).setAppBadge !== 'function') return
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' || !isStandaloneApp()) return
    void dueToday().then(showBadge).catch(() => {})
  })
}

async function dueToday(): Promise<number> {
  const decks = await db.decks.filter((d) => !d.deleted).toArray()
  return [...(await decksToday(decks)).values()].reduce((n, d) => n + countOf(d.counts), 0)
}

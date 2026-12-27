/**
 * service worker 裡管每天提醒的那一段,由 workbox 產生的 sw.js 用 importScripts 載入(打包見 vite-plugins/swScript.ts)。
 * 推播只是一個空的訊號,牌組內容不經過推播服務:今天還有幾張在這台裝置上算。
 */

export {}

// tsconfig 用的是 DOM lib,service worker 的事件與 clients 自己寫會用到的部分
interface WaitableEvent extends Event { waitUntil: (p: Promise<unknown>) => void }
interface AppWindow { url: string; visibilityState: string; focus: () => Promise<AppWindow>; navigate: (url: string) => Promise<unknown> }
interface ServiceWorkerScope {
  registration: ServiceWorkerRegistration
  clients: { matchAll: (o: { type: 'window'; includeUncontrolled: boolean }) => Promise<AppWindow[]>; openWindow: (url: string) => Promise<unknown> }
  navigator: { setAppBadge?: (n: number) => Promise<void> }
  addEventListener: {
    (type: 'push', fn: (e: WaitableEvent) => void): void
    (type: 'notificationclick', fn: (e: WaitableEvent & { notification: Notification }) => void): void
  }
}
const sw = self as unknown as ServiceWorkerScope

/** 最多等 ms;等太久、出錯都用 fallback。收到推播一定要跳通知(不跳的話 Safari 會取消訂閱),不能卡在這裡 */
const within = <T>(ms: number, fallback: T, p: Promise<T>): Promise<T> =>
  Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => { setTimeout(() => resolve(fallback), ms) })])

const appWindows = () => sw.clients.matchAll({ type: 'window', includeUncontrolled: true })

async function remind(): Promise<void> {
  // 資料庫、同步的程式要用到才跑:sw.js 每次被叫醒(每次打開 App)都會載入這個檔案,不能拖慢它
  const [{ PLAIN_NOTE, reminderNote }, { syncNow }] = await Promise.all([import('../lib/reminderNote'), import('../lib/sync')])
  // 先同步再算:在電腦背完了,手機就不會說還有三十張。沒開同步會馬上回來
  await within(8000, null, syncNow())
  const note = await within(5000, PLAIN_NOTE, reminderNote())
  const watching = (await appWindows()).some((w) => w.visibilityState === 'visible')
  await sw.registration.showNotification(note.title, {
    body: note.body,
    // 沒點掉的舊提醒換成新的,不要一天疊一則
    tag: 'daily-reminder',
    // 背完了、正在用 App:不出聲
    silent: note.due === 0 || watching,
    icon: '/pwa-192x192.png',
    badge: '/badge-96x96.png',
    lang: 'zh-Hant-TW',
    data: { url: note.due === 0 ? '/' : '/review/all' },
  })
  if (note.due !== null) await sw.navigator.setAppBadge?.(note.due).catch(() => {})
}

async function open(url: string): Promise<void> {
  const [win] = await appWindows()
  if (win === undefined) { await sw.clients.openWindow(url); return }
  await win.focus()
  // 開著的話:停在首頁才帶去複習。正在編輯、複習到一半就只是切過去,不要把畫面換掉
  if (new URL(win.url).pathname === '/' && url !== '/') await win.navigate(url)
}

sw.addEventListener('push', (e) => { e.waitUntil(remind()) })
sw.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil(open((e.notification.data as { url?: string } | null)?.url ?? '/').catch(() => {}))
})

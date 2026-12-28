import { dueToday, nextBusyDay } from '../db/queries'
import { isReminderTime, type ReminderRequest } from '../../shared/reminder'
import { readLocal, writeLocal } from './localStore'
import { startOfToday } from './queue'
import { isIOS, isStandaloneApp } from './share'
import { DAY } from './stats'

/**
 * 每天提醒複習(Web Push),這台裝置自己的設定,不同步。伺服器只拿到瀏覽器給的推播位址、幾點、哪個時區
 * (worker/reminders.ts),到時間送一個空的訊號過來;通知的內容由 service worker 在這台算(src/sw/reminder.ts)。
 */

const ON = 'reminder_on'
const TIME = 'reminder_time'
/** 上次跟伺服器說的內容,一樣就不用再說 */
const SENT = 'reminder_sent'

export const reminderOn = (): boolean => readLocal(ON) === '1'
export function reminderTime(): string {
  const t = readLocal(TIME)
  return isReminderTime(t) ? t : '20:00'
}

/** 這個瀏覽器能不能用。iPhone、iPad 只有加到主畫面的 App 收得到通知(iOS 16.4 起):install = 先加到主畫面 */
export function reminderSupport(): 'yes' | 'install' | 'no' {
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return 'yes'
  return isIOS(navigator.userAgent, navigator.maxTouchPoints) && !isStandaloneApp() ? 'install' : 'no'
}

export type ReminderProblem =
  /** 沒有允許通知(按了不允許,或在瀏覽器、手機的設定裡關掉了) */
  | 'denied'
  /** 連不上伺服器 */
  | 'offline'
  /** 瀏覽器不讓訂閱推播:沒有推播服務的瀏覽器、無痕視窗 */
  | 'unsupported'

export const REMINDER_PROBLEM_TEXT: Record<ReminderProblem, string> = {
  denied: '通知沒有允許，所以收不到提醒。到瀏覽器的網站設定（手機是系統設定的「通知」）允許之後，再打開一次。',
  offline: '沒連上伺服器，還沒設定好。連上網路之後再試一次。',
  unsupported: '這個瀏覽器收不到通知，換 Chrome、Edge、Firefox 或 Safari 試試。',
}

/** 通知權限被關掉:打開著也收不到 */
export const reminderBlocked = (): boolean => reminderSupport() === 'yes' && Notification.permission === 'denied'

const keyBytes = (key: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

function sameKey(sub: PushSubscription, key: string): boolean {
  const mine = sub.options.applicationServerKey
  const want = keyBytes(key)
  return mine !== null && mine.byteLength === want.length && new Uint8Array(mine).every((b, i) => b === want[i])
}

class ReminderError extends Error {
  constructor(readonly problem: ReminderProblem) { super(problem) }
}

async function subscribe(key: string): Promise<PushSubscription> {
  // 沒有 service worker(開發伺服器、註冊失敗)的話 ready 永遠等不到
  if (await navigator.serviceWorker.getRegistration() === undefined) throw new ReminderError('unsupported')
  const { pushManager } = await navigator.serviceWorker.ready
  const old = await pushManager.getSubscription()
  if (old !== null && sameKey(old, key)) return old
  // 用別的金鑰訂過的要先退掉,不然瀏覽器不給訂
  await old?.unsubscribe()
  return Promise.race([
    pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }),
    // 連不到瀏覽器自己的推播服務(有些地區、公司網路擋掉 Google)時會一直等
    new Promise<never>((_, reject) => { setTimeout(() => reject(new ReminderError('unsupported')), 20_000) }),
  ]).catch(() => { throw new ReminderError('unsupported') })
}

/** 跟伺服器說一聲,回傳它現在的公鑰。頁面正要關掉也送得出去 */
async function send(method: 'GET' | 'PUT' | 'DELETE', body?: object): Promise<string> {
  const res = await fetch('/api/reminder', {
    method, keepalive: true,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(() => { throw new ReminderError('offline') })
  // 400:伺服器不認得這家推播服務的位址
  if (!res.ok) throw new ReminderError(res.status === 400 ? 'unsupported' : 'offline')
  return (await res.json() as { key: string }).key
}

async function request(sub: PushSubscription, now = Date.now()): Promise<ReminderRequest> {
  const r: ReminderRequest = { endpoint: sub.endpoint, time: reminderTime(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone }
  // 今天的背完了就不用提醒,到下一個有東西要背的日子再說;全部都背完了就說很久以後
  // (伺服器最多跳三天:別台可能又加了新的牌組)。從今天的起點算,同一天裡每次算出來才會一樣
  if (await dueToday(now) === 0) r.after = (await nextBusyDay(now)) ?? startOfToday(now) + 30 * DAY
  return r
}

async function tell(sub: PushSubscription): Promise<void> {
  const now = Date.now()
  const r = await request(sub, now)
  // 帶日期:一天至少說一次,伺服器才知道還有人在用(太久沒說就不再提醒)
  const state = JSON.stringify([r, startOfToday(now)])
  if (state === readLocal(SENT)) return
  const key = await send('PUT', r)
  if (!sameKey(sub, key)) {
    // 伺服器的金鑰換過(資料庫重建):舊的訂閱收不到了,重新訂一次
    await send('PUT', await request(await subscribe(key), now))
  }
  writeLocal(SENT, state)
}

/** 打開提醒。要在點擊當下呼叫,前面不能等別的東西:Safari 只在使用者的動作裡才肯問通知權限 */
export async function turnOnReminder(): Promise<ReminderProblem | null> {
  if (await Notification.requestPermission() !== 'granted') return 'denied'
  try {
    writeLocal(SENT, null)
    await tell(await subscribe(await send('GET')))
  } catch (e) {
    return e instanceof ReminderError ? e.problem : 'unsupported'
  }
  writeLocal(ON, '1')
  return null
}

export async function turnOffReminder(): Promise<void> {
  writeLocal(ON, null)
  writeLocal(SENT, null)
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()
  if (!sub) return
  // 先退訂:伺服器那邊就算沒說到(離線),下次送的時候推播服務會說這個位址沒了,自己會刪掉
  await sub.unsubscribe()
  await send('DELETE', { endpoint: sub.endpoint }).catch(() => {})
}

export function setReminderTime(time: string): void {
  writeLocal(TIME, time)
}

let refreshing = false
/**
 * 打開著的話,把現在的狀況跟伺服器對一次:時間、時區有沒有變,今天的背完了沒。
 * 訂閱不見了(瀏覽器有時會自己換掉)也在這裡補回來。回傳有沒有對成;沒對成下次打開再對
 */
export async function refreshReminder(): Promise<boolean> {
  if (refreshing || !reminderOn() || reminderSupport() !== 'yes' || Notification.permission !== 'granted') return true
  refreshing = true
  try {
    const reg = await navigator.serviceWorker.getRegistration()
    await tell(await reg?.pushManager.getSubscription() ?? await subscribe(await send('GET')))
    return true
  } catch {
    return false
  } finally {
    refreshing = false
  }
}

/** 打開 App 過一會兒(等同步拉完別台的進度)、離開 App 時各對一次 */
export function setupReminder(): void {
  setTimeout(() => { void refreshReminder() }, 10_000)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void refreshReminder()
  })
}

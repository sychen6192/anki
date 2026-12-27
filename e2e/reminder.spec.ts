import type { Page } from '@playwright/test'
import { addTemplate, expect, rate, startSync, syncNow, test } from './app'

/**
 * 瀏覽器的推播服務在測試環境連不到:訂閱換成假的(存在 localStorage,重新整理還在),
 * 其餘都是真的 —— 權限、伺服器、service worker 收到推播、跳出來的通知
 */
function fakePushService() {
  const make = (endpoint: string, key: string) => ({
    endpoint,
    options: { applicationServerKey: Uint8Array.from(atob(key), (c) => c.charCodeAt(0)).buffer },
    unsubscribe: async () => { localStorage.removeItem('fake-push'); return true },
  } as unknown as PushSubscription)
  PushManager.prototype.subscribe = async (o) => {
    const saved: [string, string] = [
      `https://fcm.googleapis.com/fcm/send/e2e-${crypto.randomUUID()}`,
      btoa(String.fromCharCode(...o!.applicationServerKey as Uint8Array)),
    ]
    localStorage.setItem('fake-push', JSON.stringify(saved))
    return make(...saved)
  }
  PushManager.prototype.getSubscription = async () => {
    const saved = JSON.parse(localStorage.getItem('fake-push') ?? 'null') as [string, string] | null
    return saved === null ? null : make(...saved)
  }
}

/** 推一則給這台的 service worker,回傳跳出來的通知 */
async function receivePush(page: Page): Promise<{ title: string; body: string; silent: boolean | null }> {
  await page.evaluate(async () => {
    for (const n of await (await navigator.serviceWorker.ready).getNotifications()) n.close()
  })
  const cdp = await page.context().newCDPSession(page)
  const registrationId = await new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => { if (e.registrations.length > 0) resolve(e.registrations[0].registrationId) })
    void cdp.send('ServiceWorker.enable')
  })
  // 等瀏覽器說「跳出來了」才問有哪些通知:剛好在跳的那一瞬間去問,Chromium 會把它從清單上清掉
  // (一直問的話大約六次有一次),看起來就像沒有跳
  const service = 'notifications'
  await cdp.send('BackgroundService.setRecording', { shouldRecord: true, service })
  await cdp.send('BackgroundService.clearEvents', { service })
  const displayed = new Promise<void>((resolve) => {
    cdp.on('BackgroundService.backgroundServiceEventReceived', (e) => { if (e.backgroundServiceEvent.eventName === 'Notification displayed') resolve() })
  })
  await cdp.send('BackgroundService.startObserving', { service })
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(page.url()).origin, registrationId, data: '' })
  await displayed
  const shown = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
    .map(({ title, body, silent }) => ({ title, body, silent })))
  expect(shown).toHaveLength(1)
  await cdp.detach()
  return shown[0]
}

test('每天提醒:打開之後收得到,張數和首頁一樣;別台背過的也算', async ({ app }) => {
  const phone = await app.open('/', async (context) => {
    await context.grantPermissions(['notifications'])
    await context.addInitScript(fakePushService)
  })
  const requests: string[] = []
  phone.on('request', (r) => { if (r.url().endsWith('/api/reminder')) requests.push(`${r.method()} ${r.postData() ?? ''}`) })
  await addTemplate(phone, '家人與稱呼')
  const key = await startSync(phone)

  await phone.goto('/settings')
  await phone.getByRole('switch', { name: '每天提醒我複習' }).click()
  await expect(phone.getByLabel('提醒時間')).toHaveValue('20:00')
  await phone.getByLabel('提醒時間').fill('07:30')
  await expect.poll(() => requests.at(-1)).toMatch(/^PUT .*"time":"07:30","tz":"Asia\/Taipei"/)
  // 頁面開著:照樣跳通知,只是不出聲
  expect(await receivePush(phone)).toEqual({ title: '今天還有 10 張', body: '點一下就開始複習。', silent: true })

  // 電腦上背了一張,手機沒有再打開過
  const laptop = await app.open(`/`)
  await laptop.getByRole('button', { name: '在別台用過字卡？輸入同步金鑰' }).click()
  await laptop.getByRole('textbox', { name: '同步金鑰' }).fill(key)
  await laptop.getByRole('button', { name: '連上' }).click()
  await laptop.getByRole('link', { name: '開始複習' }).click()
  await rate(laptop, '簡單')
  await syncNow(laptop)
  expect(await receivePush(phone)).toMatchObject({ title: '今天還有 9 張', body: '今天複習了 1 次，接著把剩下的背完。' })

  // 重新整理之後還是開著;關掉就通知伺服器刪掉
  await phone.reload()
  const toggle = phone.getByRole('switch', { name: '每天提醒我複習' })
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect.poll(() => requests.at(-1)).toMatch(/^DELETE /)
  await expect(phone.getByLabel('提醒時間')).toBeHidden()
})

test('沒有允許通知:說明怎麼辦,開關不會停在打開', async ({ app }) => {
  const page = await app.open('/settings', (context) => context.addInitScript(() => {
    Notification.requestPermission = async () => 'denied'
  }))
  const toggle = page.getByRole('switch', { name: '每天提醒我複習' })
  await toggle.click()
  await expect(page.getByText('通知沒有允許，所以收不到提醒。')).toBeVisible()
  await expect(toggle).not.toBeChecked()
})

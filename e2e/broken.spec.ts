import type { Page, Request } from '@playwright/test'
import { addTemplate, expect, test } from './app'

/** 送到 /api/errors 的回報 */
function reportsOf(page: Page): Record<string, unknown>[] {
  const got: Record<string, unknown>[] = []
  page.on('request', (r: Request) => { if (r.url().endsWith('/api/errors')) got.push(r.postDataJSON() as Record<string, unknown>) })
  return got
}

/** 下一份回報帶的 Referer:瀏覽器會自己附上整個網址,裡面有牌組代號、分享代碼,回報說好了不送這些 */
const refererOfReport = async (page: Page) =>
  (await (await page.waitForRequest((r) => r.url().endsWith('/api/errors'))).allHeaders()).referer

/** 把裝置上存的第一個字改成畫不出來的東西:用到它的那一頁就會出錯 */
const breakFirstNote = (page: Page) => page.evaluate(() => new Promise<void>((resolve, reject) => {
  const open = indexedDB.open('anki-pwa')
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const tx = open.result.transaction('notes', 'readwrite')
    const store = tx.objectStore('notes')
    store.openCursor().onsuccess = (e) => {
      const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result
      cursor.update({ ...cursor.value, meaning: { text: '早安' } })
    }
    tx.oncomplete = () => { open.result.close(); resolve() }
  }
}))

test('瀏覽器太舊:說清楚要哪一版,不是一片空白', async ({ app }) => {
  const page = await app.open('/', (c) => c.addInitScript(() => { delete (window as { HTMLDialogElement?: unknown }).HTMLDialogElement }))
  await expect(page.getByRole('heading', { name: '這個瀏覽器的版本太舊' })).toBeVisible()
  await expect(page.getByText('iOS 15.4 以上才能用')).toBeVisible()
  // App 不會又跑起來把說明蓋掉
  await page.waitForLoadState('load')
  await expect(page.getByRole('navigation')).toHaveCount(0)
})

test('第一次打開時斷線:說沒有載入完成,按重新載入就好', async ({ app }) => {
  app.expectErrors(/ERR_FAILED/)
  let blocked = true
  const page = await app.open('/', (c) => c.route('**/assets/index-*.js', (r) => (blocked ? r.abort() : r.continue())))
  await expect(page.getByRole('heading', { name: '字卡沒有載入完成' })).toBeVisible()
  blocked = false
  await page.getByRole('button', { name: '重新載入' }).click()
  await expect(page.getByRole('heading', { name: '歡迎使用字卡' })).toBeVisible()
})

test('網路很慢:先說載入中,載好了就換成 App', async ({ app }) => {
  let arrive = () => {}
  const slow = new Promise<void>((r) => { arrive = r })
  const page = await app.open('/api/health', (c) => c.route('**/assets/index-*.js', async (r) => { await slow; await r.continue() }))
  await page.goto('/', { waitUntil: 'commit' })
  await expect(page.getByText('載入中…')).toBeVisible()
  arrive()
  await expect(page.getByRole('heading', { name: '歡迎使用字卡' })).toBeVisible()
  await expect(page.getByText('載入中…')).toHaveCount(0)
})

test('裝到壞掉的一版:說打不開並回報,按重新載入會換成新的,資料都還在', async ({ app }) => {
  app.expectErrors(/boom/)
  const page = await app.open()
  await addTemplate(page, '招呼與常用句')
  await page.evaluate(() => navigator.serviceWorker.ready)
  // 背景程式存著的主程式換成一執行就出錯的:只重新整理的話,每次拿到的都是它
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const req of await cache.keys()) {
        if (/\/assets\/index-.*\.js/.test(req.url)) await cache.put(req, new Response('throw new TypeError(\'boom "食べる"\')', { headers: { 'content-type': 'text/javascript' } }))
      }
    }
  })
  const reports = reportsOf(page)
  const referer = refererOfReport(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '字卡打不開' })).toBeVisible()
  expect(await referer).toBeUndefined()
  await expect.poll(() => reports).toEqual([{ kind: 'boot', name: 'TypeError', message: 'Uncaught TypeError: boom …', stack: [expect.stringMatching(/^index-[\w-]+\.js:1:7$/)] }])
  await page.reload()
  await expect(page.getByRole('heading', { name: '字卡打不開' })).toBeVisible()
  await page.getByRole('button', { name: '重新載入' }).click()
  await expect(page.getByRole('link', { name: '複習「招呼與常用句」' })).toBeVisible()
})

test('用到一半整個 App 掛掉:說打不開並回報,重新載入就回來', async ({ app }) => {
  app.expectErrors(/boom/)
  const page = await app.open()
  await addTemplate(page, '招呼與常用句')
  await page.goto('/')
  const reports = reportsOf(page)
  // 最外層(分頁列那一層)畫不出來:沒有錯誤畫面接得住
  await page.evaluate(() => { URLSearchParams.prototype.has = () => { throw new TypeError('boom') } })
  await page.getByRole('button', { name: '新增牌組或匯入' }).click()
  await page.getByRole('button', { name: '從範本加入' }).click()
  await expect(page.getByRole('heading', { name: '字卡打不開' })).toBeVisible()
  expect(reports).toMatchObject([{ kind: 'crash', name: 'TypeError', message: 'boom' }])
  await page.getByRole('button', { name: '重新載入' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.getByRole('navigation')).toBeVisible()
})

test('有一頁出錯:自動回報錯在哪裡,不含單字;關掉就不送', async ({ app }) => {
  app.expectErrors(/未預期的錯誤|Minified React error/)
  const page = await app.open()
  await addTemplate(page, '招呼與常用句')
  await breakFirstNote(page)
  const reports = reportsOf(page)
  const accepted = page.waitForResponse((r) => r.url().endsWith('/api/errors'))
  const referer = refererOfReport(page)
  await page.reload()
  await expect(page.getByRole('heading', { name: '出了點問題' })).toBeVisible()
  await expect(page.getByText('已經自動回報')).toBeVisible()
  expect((await accepted).status()).toBe(204)
  expect(await referer).toBeUndefined()
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({ kind: 'crash', page: '/deck', name: 'Error', message: 'Minified React error #31; visit … for the full message or use the non-minified dev environment for full errors and additional helpful warnings.', standalone: false, component: expect.arrayContaining([expect.stringMatching(/^DeckDetail-[\w-]+\.js:\d+:\d+$/)]) })
  expect(JSON.stringify(reports)).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/)

  // 在隱私權政策關掉之後,同樣的錯誤不再送
  await page.goto('/privacy')
  await page.getByRole('switch', { name: '自動回報錯誤' }).click()
  await page.goto('/')
  await page.getByRole('link', { name: /^招呼與常用句/ }).click()
  await expect(page.getByRole('heading', { name: '出了點問題' })).toBeVisible()
  await expect(page.getByText('已經自動回報')).toHaveCount(0)
  expect(reports).toHaveLength(1)
  await page.goto('/privacy')
  await expect(page.getByRole('switch', { name: '自動回報錯誤' })).not.toBeChecked()
})

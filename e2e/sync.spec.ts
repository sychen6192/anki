import { execFileSync } from 'node:child_process'
import { addTemplate, confirm, expect, menu, rate, startSync, syncNow, test, toast } from './app'
import { ROOT, STATE } from './server'

test('兩台裝置:輸入金鑰就接上,進度、刪除、復原都會跟著走', async ({ app }) => {
  const phone = await app.open()
  await addTemplate(phone, '家人與稱呼')
  const key = await startSync(phone)

  // 第二台從歡迎畫面輸入金鑰
  const laptop = await app.open()
  await laptop.getByRole('button', { name: '在別台用過字卡？輸入同步金鑰' }).click()
  await laptop.getByRole('textbox', { name: '同步金鑰' }).fill(key.toUpperCase())
  await laptop.getByRole('button', { name: '連上' }).click()
  await expect(toast(laptop, '已下載 1 副牌組、36 個字')).toBeVisible()

  // 在第二台背一張,第一台看得到
  await laptop.getByRole('link', { name: '開始複習' }).click()
  await rate(laptop, '簡單')
  await syncNow(laptop)
  await syncNow(phone)
  await phone.getByRole('link', { name: '牌組' }).click()
  await expect(phone.getByText('已複習 1 次')).toBeVisible()

  // 第一台刪掉牌組,第二台跟著不見;第二台救回來,第一台也回來,進度還在
  await phone.getByRole('link', { name: /家人與稱呼.*36 個字/ }).click()
  await menu(phone, '刪除牌組')
  await confirm(phone, '刪除')
  await expect(toast(phone, '已刪除「家人與稱呼」')).toBeVisible()
  await syncNow(phone)
  await syncNow(laptop)
  await laptop.getByRole('button', { name: /最近刪除的牌組/ }).click()
  await laptop.getByRole('button', { name: '復原「家人與稱呼」' }).click()
  await expect(laptop.getByText(/已復原「家人與稱呼」/)).toBeVisible()
  await syncNow(laptop)
  await syncNow(phone)
  await phone.getByRole('link', { name: '牌組' }).click()
  await expect(phone.getByRole('link', { name: /家人與稱呼.*36 個字/ })).toBeVisible()
  await expect(phone.getByText('今天還有 19 張')).toBeVisible()
})

test('伺服器的資料庫還原到以前:裝置下次同步把缺的補回去,之後才接上的裝置拿得到全部', async ({ app }) => {
  const phone = await app.open()
  await addTemplate(phone, '家人與稱呼')
  const key = await startSync(phone)
  await phone.getByRole('link', { name: '牌組' }).click()
  await phone.getByRole('link', { name: '開始複習' }).click()
  await rate(phone, '簡單')
  await syncNow(phone)

  // 還原到剛建立牌組、還沒有字的時候(scripts/restore-db.mjs 做完之後的樣子)
  const wiped = ['notes', 'cards', 'review_logs'].map((t) => `DELETE FROM ${t} WHERE namespace = '${key}'`)
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'anki-pwa', '--local', '--persist-to', STATE, '--command',
    `${wiped.join('; ')}; INSERT INTO meta (key, value) VALUES ('restored_at', unixepoch()) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ], { cwd: ROOT, stdio: 'ignore' })

  await syncNow(phone)
  const laptop = await app.open('/settings?key=1')
  await laptop.getByLabel('已有的同步金鑰').fill(key)
  await laptop.getByRole('button', { name: '使用這組金鑰' }).click()
  await expect(laptop.getByText('已連上，下載了 1 副牌組、36 個字').first()).toBeVisible()
  await laptop.getByRole('button', { name: '完成' }).click()
  await laptop.getByRole('link', { name: '牌組' }).click()
  await expect(laptop.getByText('已複習 1 次')).toBeVisible()
})

test('沒有網路:照樣打開、背、加字,恢復後補傳到別台', async ({ app }) => {
  app.expectErrors(/ERR_INTERNET_DISCONNECTED|Failed to fetch/)
  const page = await app.open()
  await addTemplate(page, '家人與稱呼')
  const key = await startSync(page)
  // 整個 App 存進快取之後才算裝好
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))

  await page.context().setOffline(true)
  await page.goto('/')
  await page.getByRole('link', { name: '開始複習' }).click()
  await rate(page, '簡單')
  await page.getByRole('button', { name: '結束複習' }).click()
  await page.getByRole('link', { name: /家人與稱呼.*36 個字/ }).click()
  await page.getByRole('button', { name: '新增', exact: true }).click()
  await page.getByLabel('單字').fill('従兄弟')
  await page.getByLabel('意思').fill('堂表兄弟')
  await page.getByRole('dialog').getByRole('button', { name: '新增' }).click()
  await expect(page.getByText('已新增「従兄弟」，可以繼續輸入下一個')).toBeVisible()

  await page.context().setOffline(false)
  await syncNow(page)
  const other = await app.open('/settings?key=1')
  await other.getByLabel('已有的同步金鑰').fill(key)
  await other.getByRole('button', { name: '使用這組金鑰' }).click()
  await expect(other.getByText('已連上，下載了 1 副牌組、37 個字').first()).toBeVisible()
})

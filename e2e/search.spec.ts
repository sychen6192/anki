import type { Page } from '@playwright/test'
import { addTemplate, expect, test } from './app'

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true })

test('在所有牌組裡找字:點開來改,回來時結果還在', async ({ app }) => {
  const page = await app.open()
  // 還沒有字的時候沒有放大鏡,直接打網址也不會卡住
  await expect(page.getByRole('link', { name: '搜尋所有牌組' })).toHaveCount(0)
  await page.goto('/search')
  await expect(page.getByText('還沒有單字可以找')).toBeVisible()

  await addTemplate(page, '家人與稱呼')
  await addTemplate(page, '食物與飲料')
  await page.goto('/')
  await page.getByRole('link', { name: '搜尋所有牌組' }).click()
  await expect(title(page, '搜尋')).toBeVisible()
  const box = page.getByRole('searchbox', { name: '搜尋所有牌組' })
  await expect(box).toBeFocused()

  // 平假名找得到片假名;在哪一副也寫出來
  await box.fill('こーひー')
  await expect(page.getByRole('status').filter({ hasText: '找到 1 個字' })).toBeVisible()
  const row = page.getByRole('link', { name: /^コーヒー/ })
  await expect(row).toContainText('食物與飲料')
  await row.click()
  const sheet = page.getByRole('dialog', { name: '編輯卡片' })
  await expect(sheet.getByLabel('單字')).toHaveValue('コーヒー')
  await sheet.getByLabel('意思').fill('每天早上那一杯')
  await sheet.getByRole('button', { name: '儲存' }).click()
  await expect(sheet).toBeHidden()

  // 左上回到搜尋,不是回首頁;打的字和結果都在,不叫出鍵盤
  await page.getByRole('link', { name: '搜尋', exact: true }).click()
  await expect(title(page, '搜尋')).toBeVisible()
  await expect(box).toHaveValue('こーひー')
  await expect(box).not.toBeFocused()
  await expect(row).toContainText('每天早上那一杯')

  // 停下來一會兒之後重新整理、按上一頁也還在。打的字不會出現在網址(不會跟著請求送出去)
  await box.fill('每天早上')
  await expect(page.getByRole('status').filter({ hasText: '找到' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => JSON.stringify(history.state))).toContain('每天早上')
  await page.reload()
  await expect(box).toHaveValue('每天早上')
  await expect(row).toBeVisible()
  expect(new URL(page.url()).search).toBe('')
  await row.click()
  await expect(sheet).toBeVisible()
  await page.goBack()
  await expect(title(page, '搜尋')).toBeVisible()
  await expect(box).toHaveValue('每天早上')

  // 剛打完就點結果,手機又正在忙:0.3 秒後才「記住打的字」的那一下,不能把點下去的換頁蓋掉。
  // 打字和點都在頁面裡做:經過 Playwright 來回一趟就超過 0.3 秒了。
  // 先重新整理:牌組頁的程式這次還沒用過,第一次打開要多等一下,才輪得到那個計時器
  await box.fill('')
  await expect(row).toBeHidden()
  await page.reload()
  await expect(box).toBeVisible()
  await box.evaluate(async (el: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, 'こーひー')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    let found: HTMLElement | null
    while ((found = document.querySelector<HTMLElement>('.note-list a')) === null) await new Promise(requestAnimationFrame)
    found.click()
    const start = performance.now()
    while (performance.now() - start < 400) { /* 佔住主執行緒 */ }
  })
  await expect(sheet).toBeVisible()
})

test('找不到的字直接加到選的牌組', async ({ app }) => {
  const page = await app.open()
  await addTemplate(page, '家人與稱呼')
  await addTemplate(page, '食物與飲料')
  // 在一副裡找不到,接著在全部裡找
  await page.getByRole('searchbox', { name: '搜尋這副牌組' }).fill('としょかん')
  await page.getByRole('link', { name: '在所有牌組裡找' }).click()
  await expect(title(page, '搜尋')).toBeVisible()
  const box = page.getByRole('searchbox', { name: '搜尋所有牌組' })
  await expect(box).toHaveValue('としょかん')
  await expect(page.getByRole('status').filter({ hasText: '找不到「としょかん」' })).toBeVisible()

  await page.getByRole('button', { name: '新增這個字' }).click()
  await page.getByRole('button', { name: '家人與稱呼' }).click()
  const sheet = page.getByRole('dialog', { name: '新增卡片' })
  await expect(sheet.getByLabel('單字')).toHaveValue('としょかん')
  // 只是先填好,沒有再打別的:取消就關,不問要不要放棄
  await sheet.getByRole('button', { name: '取消' }).click()
  await expect(sheet).toBeHidden()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(title(page, '家人與稱呼')).toBeVisible()
  // 關掉之後重新整理不會再打開
  await page.reload()
  await expect(title(page, '家人與稱呼')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('link', { name: '搜尋', exact: true }).click()
  await page.getByRole('button', { name: '新增這個字' }).click()
  await page.getByRole('button', { name: '家人與稱呼' }).click()
  await sheet.getByLabel('意思').fill('圖書館')
  await sheet.getByRole('button', { name: '新增' }).click()
  await expect(sheet.getByText('已新增「としょかん」')).toBeVisible()
  await sheet.getByRole('button', { name: '完成' }).click()
  await expect(sheet).toBeHidden()
  await page.getByRole('link', { name: '搜尋', exact: true }).click()
  await expect(page.getByRole('link', { name: /^としょかん/ })).toContainText('家人與稱呼')
})

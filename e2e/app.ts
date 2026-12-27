import { expect, test as base, type BrowserContext, type Locator, type Page } from '@playwright/test'

/** 產生出來的同步金鑰 */
export const KEY = /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/

interface App {
  /** 一台新的裝置:自己的 IndexedDB 和 service worker,和別台只能透過同步、分享連結往來。prepare:打開頁面之前先設定(權限…) */
  open: (path?: string, prepare?: (context: BrowserContext) => Promise<unknown>) => Promise<Page>
  /** 這個測試裡本來就會有的錯誤(斷網、打開已經收回的連結) */
  expectErrors: (re: RegExp) => void
}

/** 測試過程中任何一頁丟出錯誤、console 有 error(含被 CSP 擋下的東西),測試就算失敗 */
export const test = base.extend<{ app: App }>({
  app: async ({ browser }, use) => {
    const problems: string[] = []
    const expected: RegExp[] = []
    const contexts: BrowserContext[] = []
    await use({
      open: async (path = '/', prepare) => {
        const context = await browser.newContext()
        contexts.push(context)
        await prepare?.(context)
        context.on('weberror', (e) => problems.push(`${e.error().name}: ${e.error().message}`))
        context.on('console', (m) => { if (m.type() === 'error') problems.push(`${m.text()} (${m.location().url})`) })
        const page = await context.newPage()
        await page.goto(path)
        return page
      },
      expectErrors: (re) => { expected.push(re) },
    })
    for (const c of contexts) await c.close()
    expect(problems.filter((p) => !expected.some((re) => re.test(p)))).toEqual([])
  },
})
export { expect }

/** 從範本加一副牌組,停在那副牌組的頁面 */
export async function addTemplate(page: Page, name: string): Promise<void> {
  await page.goto('/import?mode=templates')
  await page.getByRole('button', { name: new RegExp(name) }).click()
  await page.getByRole('button', { name: '加入這副牌組' }).click()
  await page.getByRole('link', { name: '查看牌組' }).click()
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
}

/**
 * 翻面、評分,等到這張換掉。剛換卡、剛翻面的 0.3 秒內點擊不算(App 防連點),所以點到有反應為止。
 * 回傳剛剛評的那個字
 */
export async function rate(page: Page, label: '重來' | '困難' | '普通' | '簡單'): Promise<string> {
  const show = page.getByRole('button', { name: '顯示答案' })
  const grade = page.getByRole('button', { name: new RegExp(`^${label}，`) })
  await show.waitFor()
  const word = await page.locator('.flashcard .expression').innerText()
  await expect(async () => {
    if (await show.isVisible()) await show.click()
    await expect(grade).toBeVisible({ timeout: 300 })
  }).toPass()
  await expect(async () => {
    if (await grade.isVisible()) await grade.click()
    await expect(grade).toBeHidden({ timeout: 300 })
  }).toPass()
  return word
}

/** 牌組頁、複習頁右上「⋯」裡的動作 */
export async function menu(page: Page, action: string): Promise<void> {
  await page.getByRole('button', { name: '更多動作' }).click()
  await page.getByRole('button', { name: action }).click()
}

/** 畫面底部的短暫提示。同一句也寫在給螢幕閱讀器唸的那一塊,直接用文字找會時有時無地找到兩個 */
export const toast = (page: Page, text: string): Locator => page.locator('.toast', { hasText: text })

/** 按確認框裡的按鈕 */
export async function confirm(page: Page, label: string): Promise<void> {
  await page.getByRole('alertdialog').getByRole('button', { name: label, exact: true }).click()
}

/** 設定頁產生金鑰、開始同步,回傳金鑰 */
export async function startSync(page: Page): Promise<string> {
  await page.goto('/settings?key=1')
  await page.getByRole('button', { name: '產生新金鑰並開始同步' }).click()
  await expect(page.getByText(/^已開始同步。記得把金鑰抄下來/).first()).toBeVisible()
  const code = page.locator('.key-code')
  if (!KEY.test(await code.innerText())) await page.getByRole('button', { name: '顯示' }).click()
  await expect(code).toHaveText(KEY)
  const key = await code.innerText()
  await page.getByRole('button', { name: '完成' }).click()
  return key
}

/** 設定頁按「立即同步」,等它做完 */
export async function syncNow(page: Page): Promise<void> {
  await page.goto('/settings')
  await page.getByRole('button', { name: '立即同步' }).click()
  await expect(page.getByRole('status').filter({ hasText: '同步完成' })).toBeVisible()
}

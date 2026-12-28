import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { addTemplate, expect, rate, test } from './app'

/** 自動檢查得到的無障礙問題(對比不足、按鈕沒有名字、標題層級…);抓得到的只有一部分,不代表全部沒問題 */
async function checkA11y(page: Page): Promise<void> {
  // 等淡入做完:淡到一半的字對比不足,會被當成問題
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))))
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze()
  expect(violations.map((v) => `${page.url()} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(colorScheme === 'light' ? '淺色' : '深色', () => {
    test.use({ colorScheme })

    test('還沒有資料時的每一頁', async ({ app }) => {
      const page = await app.open()
      for (const [path, heading] of [
        ['/', '牌組'], ['/search', '搜尋'], ['/stats', '統計'], ['/settings', '設定'], ['/guide', '使用說明'], ['/import?mode=templates', '從範本加入'],
        ['/import?mode=csv', '匯入 Excel 或 CSV'], ['/import?mode=apkg', '匯入 Anki 牌組'], ['/import?mode=share', '貼上分享連結'],
        ['/privacy', '隱私權政策'], ['/terms', '使用條款'], ['/licenses', '授權與資料來源'], ['/nope', '找不到這個頁面'],
      ]) {
        await page.goto(path)
        await expect(page.getByRole('heading', { level: 1 }).first()).toContainText(heading)
        await checkA11y(page)
      }
    })

    test('有資料時:首頁、牌組、編輯、複習、搜尋、統計', async ({ app }) => {
      const page = await app.open()
      await addTemplate(page, '家人與稱呼')
      await checkA11y(page)
      await page.getByRole('button', { name: /^家族/ }).click()
      await expect(page.getByRole('dialog', { name: '編輯卡片' })).toBeVisible()
      await checkA11y(page)
      await page.getByRole('button', { name: '取消' }).click()
      await page.getByRole('link', { name: '開始複習' }).click()
      await rate(page, '困難')
      await checkA11y(page)
      await expect(async () => {
        await page.getByRole('button', { name: '顯示答案' }).click({ timeout: 500 })
        await expect(page.getByRole('button', { name: /^普通/ })).toBeVisible({ timeout: 300 })
      }).toPass()
      await checkA11y(page)
      await page.getByRole('button', { name: '結束複習' }).click()
      await page.goto('/')
      await expect(page.getByText('我的牌組')).toBeVisible()
      await checkA11y(page)
      await page.getByRole('link', { name: '搜尋所有牌組' }).click()
      await checkA11y(page)
      await page.getByRole('searchbox', { name: '搜尋所有牌組' }).fill('家')
      await expect(page.getByRole('link', { name: /^家族/ })).toBeVisible()
      await checkA11y(page)
      await page.getByRole('searchbox', { name: '搜尋所有牌組' }).fill('沒有這個字')
      await expect(page.getByRole('button', { name: '新增這個字' })).toBeVisible()
      await checkA11y(page)
      await page.goto('/stats')
      await expect(page.getByRole('heading', { name: '每天複習量' })).toBeVisible()
      await checkA11y(page)
    })
  })
}

test.describe('最窄的手機', () => {
  test.use({ viewport: { width: 320, height: 640 } })

  test('文字放到特大:重新打開還是特大,最窄的手機上也不用橫著捲、沒有字被切掉', async ({ app }) => {
    const page = await app.open('/settings')
    const titleSize = () => page.getByRole('heading', { level: 1 }).first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    const normal = await titleSize()
    await page.getByRole('radio', { name: '特大' }).click()
    // 等一格畫面:「減少動態效果」時樣式的變化也是過場(0.01 毫秒),當下讀到的還是舊的
    await expect.poll(titleSize).toBeCloseTo(normal * 1.3, 1)

    /** 按鈕、連結、標題裡放不下的字(變成「…」或跑到框外)、超出畫面右邊的東西 */
    const cut = () => page.evaluate(() => {
      const found = document.documentElement.scrollWidth > innerWidth ? ['整頁要橫著捲'] : []
      for (const el of document.querySelectorAll('main button, main button > span, main a, main h1, main h2, main label, nav a, .rating-hint')) {
        const box = el.getBoundingClientRect()
        if (box.width === 0 || getComputedStyle(el).display === 'inline' || el.closest('.visually-hidden')) continue
        const right = el.closest('.chips, .preview-scroll') ? Infinity : innerWidth
        // 只有圖示的按鈕,點得到的範圍(::after)比看得到的大,不算
        if ((el.textContent && el.scrollWidth > el.clientWidth + 1) || box.right > right + 1) found.push(`${location.pathname}${location.search}「${el.textContent}」`)
      }
      return found
    })
    for (const path of ['/', '/search', '/stats', '/settings', '/guide', '/import?mode=templates', '/import?mode=csv', '/import?mode=share', '/privacy']) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
      expect(await titleSize()).toBeGreaterThan(normal)
      expect(await cut()).toEqual([])
    }
    await addTemplate(page, '家人與稱呼')
    expect(await cut()).toEqual([])
    await page.getByRole('link', { name: '開始複習' }).click()
    // 第一張翻面:評分鍵上方那行說明只能有一行,換成兩行會蓋到例句
    await expect(async () => {
      await page.getByRole('button', { name: '顯示答案' }).click({ timeout: 500 })
      await expect(page.getByRole('button', { name: /^普通/ })).toBeVisible({ timeout: 300 })
    }).toPass()
    expect(await cut()).toEqual([])
    const hint = page.locator('.rating-hint')
    const { height, line } = await hint.evaluate((el) => ({ height: el.clientHeight, line: parseFloat(getComputedStyle(el).fontSize) }))
    expect(height).toBeLessThan(line * 2)
    // 答案比畫面長的時候捲到底,最後一行不會被按鈕蓋住
    await page.setViewportSize({ width: 320, height: 480 })
    await page.locator('.scroller').evaluate((el) => { el.scrollTop = el.scrollHeight })
    const answer = (await page.locator('.flashcard .card-answer').boundingBox())!
    const actions = (await page.locator('.review-actions').boundingBox())!
    expect(answer.y + answer.height).toBeLessThanOrEqual(actions.y + 1)
  })
})

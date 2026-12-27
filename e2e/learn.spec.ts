import { addTemplate, confirm, expect, KEY, menu, rate, test, toast } from './app'

test('第一次打開:挑範本、背幾張、按錯復原,統計和首頁的數字都對', async ({ app }) => {
  const page = await app.open()
  await page.getByRole('link', { name: '從範本開始' }).click()
  await page.getByRole('button', { name: /家人與稱呼/ }).click()
  await page.getByRole('button', { name: '加入這副牌組' }).click()
  await page.getByRole('link', { name: '開始複習' }).click()

  const first = await rate(page, '普通')
  const second = await rate(page, '重來')
  expect(second).not.toBe(first)
  // 按錯了:復原之後同一個字再來一次
  await page.getByRole('button', { name: '復原上一步' }).click()
  await expect(page.locator('.flashcard .expression')).toHaveText(second)
  await rate(page, '簡單')
  await page.getByRole('button', { name: '結束複習' }).click()

  await expect(page.getByText('已複習 2 次')).toBeVisible()
  await page.getByRole('link', { name: '統計' }).click()
  await expect(page.getByText('今天複習').locator('..')).toHaveText(/^2/)

  // 背過之後首頁才提醒「沒有備份」,按一下就開始同步
  await page.getByRole('link', { name: '牌組' }).click()
  await page.getByRole('button', { name: '開啟同步' }).click()
  await expect(page.getByRole('heading', { name: '同步金鑰建好了' })).toBeVisible()
  await expect(page.locator('.key-code')).toHaveText(KEY)
  await page.getByRole('button', { name: '開始使用' }).click()
  await expect(page.getByRole('button', { name: '開啟同步' })).toHaveCount(0)
})

test('一直忘的字列在統計頁,點進去直接編輯那個字', async ({ app }) => {
  const page = await app.open()
  await addTemplate(page, '家人與稱呼')
  // 忘很多次要背好幾天:直接把一張卡改成忘過 5 次
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('anki-pwa')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction(['cards', 'review_logs'], 'readwrite')
      const cards = tx.objectStore('cards')
      cards.getAll().onsuccess = (e) => {
        const card = (e.target as IDBRequest<Record<string, unknown>[]>).result[0]
        cards.put({ ...card, lapses: 5, reps: 12, state: 2, stability: 2, difficulty: 8, last_review: Date.now() - 86_400_000, due: Date.now() + 86_400_000 })
        tx.objectStore('review_logs').put({
          id: crypto.randomUUID(), card_id: card.id, rating: 1, state: 2, due: Date.now(), stability: 2, difficulty: 8,
          elapsed_days: 1, last_elapsed_days: 1, scheduled_days: 1, reviewed_at: Date.now() - 86_400_000, dirty: 1,
        })
      }
      tx.oncomplete = () => { open.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  }))
  await page.goto('/stats')
  const row = page.getByRole('link', { name: /忘了 5 次/ })
  const word = await row.locator('.hard-word > span').innerText()
  await row.click()
  const sheet = page.getByRole('dialog', { name: '編輯卡片' })
  await expect(sheet.getByLabel('單字')).toHaveValue(word)
  await sheet.getByLabel('意思').fill('好記的說法')
  await sheet.getByRole('button', { name: '儲存' }).click()
  await expect(sheet).toBeHidden()
  await expect(page.getByText('好記的說法')).toBeVisible()
  // 重新整理不會再打開
  await page.reload()
  await expect(page.getByText('好記的說法')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('誤刪牌組:馬上復原,或之後到設定復原', async ({ app }) => {
  const page = await app.open()
  await addTemplate(page, '家人與稱呼')
  const remove = async () => {
    await menu(page, '刪除牌組')
    await confirm(page, '刪除')
    await expect(toast(page, '已刪除「家人與稱呼」')).toBeVisible()
  }
  const deck = page.getByRole('link', { name: /家人與稱呼.*36 個字/ })

  await remove()
  await page.getByRole('button', { name: '復原' }).click()
  await deck.click()
  await remove()
  await page.getByRole('link', { name: '設定' }).click()
  await page.getByRole('button', { name: /最近刪除的牌組/ }).click()
  await page.getByRole('button', { name: '復原「家人與稱呼」' }).click()
  await expect(page.getByText('已復原「家人與稱呼」，36 個字都回來了')).toBeVisible()
  await page.getByRole('button', { name: '完成' }).click()
  await page.getByRole('link', { name: '牌組' }).click()
  await expect(deck).toBeVisible()
})

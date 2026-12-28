import type { Locator } from '@playwright/test'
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

test('加入範本時選每天幾個新字:首頁照選的出;再加一副會提醒加起來多少', async ({ app }) => {
  const page = await app.open('/import?mode=templates')
  await page.getByRole('button', { name: /^家人與稱呼/ }).click()
  const sheet = page.getByRole('dialog', { name: '家人與稱呼' })
  await expect(sheet.getByText('36 個字，每天 10 個新字，約 4 天學完新字')).toBeVisible()
  await sheet.getByRole('radio', { name: '5', exact: true }).click()
  await expect(sheet.getByText('36 個字，每天 5 個新字，約 8 天學完新字')).toBeVisible()
  await expect(sheet.getByText(/一個月後連複習每天大約 20 張/)).toBeVisible()
  await sheet.getByRole('button', { name: '加入這副牌組' }).click()
  await sheet.getByRole('button', { name: '完成' }).click()

  await page.getByRole('button', { name: /^N5 動詞/ }).click()
  const second = page.getByRole('dialog', { name: 'N5 動詞' })
  await second.getByRole('radio', { name: '20', exact: true }).click()
  await expect(second.getByText(/加上其他牌組，一天共 25 個新字。.*大約 110 張/)).toBeVisible()
  await second.getByRole('button', { name: '加入這副牌組' }).click()
  await second.getByRole('button', { name: '完成' }).click()
  // 加過的那副不再問,之後在牌組設定改
  await page.reload()
  await page.getByRole('button', { name: /^家人與稱呼/ }).click()
  await expect(page.getByRole('dialog', { name: '家人與稱呼' }).getByText('已經加入過了')).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: '每天學幾個新字' })).toHaveCount(0)

  await page.goto('/')
  await expect(page.getByText('今天還有 25 張')).toBeVisible()
  await expect(page.getByRole('link', { name: '複習「家人與稱呼」，5 張' })).toBeVisible()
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
  // 左上的返回是回統計頁,接著改下一個
  await page.locator('.back-btn', { hasText: '統計' }).click()
  await expect(page.getByRole('heading', { level: 1, name: '統計' })).toBeVisible()
  await expect(page.getByRole('link', { name: /忘了 5 次/ })).toContainText('好記的說法')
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

test('例句的漢字標上假名:唸的時候不含讀音;在設定關掉就不標', async ({ app }) => {
  const page = await app.open('/', (context) => context.addInitScript(() => {
    const voice = { lang: 'ja-JP', name: 'Kyoko', localService: true, default: true, voiceURI: 'ja' }
    speechSynthesis.getVoices = () => [voice as SpeechSynthesisVoice]
    // 記下要唸的字就好。這個假的語音不是真的 SpeechSynthesisVoice,不能塞給 utterance
    Object.defineProperty(SpeechSynthesisUtterance.prototype, 'voice', { set: () => {} })
    speechSynthesis.speak = (u) => { document.documentElement.dataset.spoken = u.text }
  }))
  await page.goto('/import?mode=templates')
  await page.getByRole('button', { name: /^N5 動詞 / }).click()
  await page.getByRole('button', { name: '加入這副牌組' }).click()
  await page.getByRole('link', { name: '開始複習' }).click()
  const flip = async () => {
    await expect(async () => {
      await page.getByRole('button', { name: '顯示答案' }).click({ timeout: 500 })
      await expect(page.getByRole('button', { name: /^普通/ })).toBeVisible({ timeout: 300 })
    }).toPass()
  }
  await flip()
  const example = page.locator('.example-ja')
  await expect(example.locator('rt')).toHaveText(['まいあさ', 'た'])
  await expect(example.locator('b')).toHaveText(['食た', 'べます'])
  await page.getByRole('button', { name: '播放例句' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-spoken', '毎朝パンを食べます。')

  // 自己寫的例句也一樣
  await menu(page, '編輯這張')
  const sheet = page.getByRole('dialog', { name: '編輯卡片' })
  await expect(sheet.getByLabel('例句')).toHaveValue('毎朝[まいあさ]パンを 食[た]べます。\n每天早上吃麵包。')
  await sheet.getByLabel('例句').fill('朝[あさ]ごはんを食[た]べた。')
  await sheet.getByRole('button', { name: '儲存' }).click()
  await expect(example.locator('rt')).toHaveText(['あさ', 'た'])
  await expect(example).toHaveText('朝あさごはんを食たべた。')

  await page.goto('/settings')
  await page.getByRole('switch', { name: '例句的漢字標上假名' }).uncheck()
  await page.goto('/review/all')
  await flip()
  await expect(example).toHaveText('朝ごはんを食べた。')
  await expect(example.locator('b')).toHaveText('食べた')
})

test('裝置沒有日文語音:按喇叭說原因,不是沒反應', async ({ app }) => {
  const page = await app.open('/', (context) => context.addInitScript(() => {
    // 只有中文語音的手機。真的唸不唸得出來要看裝置,這裡只看畫面怎麼說
    const voice = { lang: 'zh-TW', name: '國語', localService: true, default: true, voiceURI: 'zh' }
    speechSynthesis.getVoices = () => [voice as SpeechSynthesisVoice]
    speechSynthesis.speak = () => {}
  }))
  await addTemplate(page, '家人與稱呼')
  const why = '這台裝置沒有日文語音'
  // 編輯面板蓋住整頁:原因要寫在面板裡
  await page.getByRole('button', { name: /^家族/ }).click()
  const sheet = page.getByRole('dialog', { name: '編輯卡片' })
  await sheet.getByRole('button', { name: '播放發音' }).click()
  await expect(sheet.getByRole('alert')).toContainText(why)
  await sheet.getByRole('button', { name: '取消' }).click()

  await page.getByRole('link', { name: '開始複習' }).click()
  await expect(async () => {
    await page.getByRole('button', { name: '顯示答案' }).click({ timeout: 500 })
    await expect(page.getByRole('button', { name: /^普通/ })).toBeVisible({ timeout: 300 })
  }).toPass()
  await page.getByRole('button', { name: '播放例句' }).click()
  await expect(toast(page, why)).toBeVisible()

  await page.goto('/settings')
  await expect(page.getByText(why)).toHaveCount(0)
  await page.getByRole('switch', { name: '翻面自動唸讀音' }).check()
  await expect(page.getByText(why)).toBeVisible()
})

test('一次選好幾個字:標成已經會了、馬上復原;列表底部和提示都不會被底下那排按鈕蓋住', async ({ app }) => {
  const page = await app.open()
  await addTemplate(page, '招呼與常用句')
  await menu(page, '選取多個字')
  const bar = page.getByRole('region', { name: '批次操作' })
  const rows = page.locator('.note-row')
  const last = rows.last()
  await page.locator('.scroller').evaluate((el) => { el.scrollTop = el.scrollHeight })
  const top = async () => (await bar.boundingBox())!.y
  const bottom = async (el: Locator) => { const box = (await el.boundingBox())!; return box.y + box.height }
  expect(await bottom(page.locator('.list-count'))).toBeLessThanOrEqual(await top())
  await last.click()
  await rows.nth(-2).click()
  await expect(bar).toContainText('已選 2 個字')
  await expect(last).toHaveAttribute('aria-pressed', 'true')

  await bar.getByRole('button', { name: '已經會了' }).click()
  const said = toast(page, '已把 2 個字標為「已經會了」')
  await expect(said).toBeVisible()
  await expect(last).toContainText('已會')
  await expect.poll(async () => await top() - await bottom(said)).toBeGreaterThan(0)
  await said.getByRole('button', { name: '復原' }).click()
  await expect(last).not.toContainText('已會')

  // 離開選取模式,底下多讓出來的空白就收掉
  await page.getByRole('button', { name: '完成' }).first().click()
  await expect(bar).toBeHidden()
  await expect(page.locator('main.page')).toHaveClass('page')
})

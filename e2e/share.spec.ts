import { addTemplate, confirm, expect, menu, test } from './app'

test('分享牌組:朋友點連結就能加入,收回之後打不開', async ({ app }) => {
  const mine = await app.open()
  await addTemplate(mine, '家人與稱呼')
  await menu(mine, '分享牌組')
  const link = await mine.getByLabel('分享連結').inputValue()
  await mine.getByRole('button', { name: '完成' }).click()

  // 貼到 LINE 的預覽看得到是哪副牌組;搜尋引擎不收錄(拿到連結的人才看得到),App 本身照樣找得到
  const preview = await mine.request.get(link)
  expect(await preview.text()).toContain('<meta property="og:title" content="家人與稱呼 — 字卡牌組分享"')
  expect(preview.headers()).toMatchObject({ 'x-robots-tag': 'noindex', 'cross-origin-opener-policy': 'same-origin' })
  expect((await mine.request.get('/import')).headers()).not.toHaveProperty('x-robots-tag')
  expect(await (await mine.request.get('/robots.txt')).text()).toMatch(/^User-agent: \*\n/)

  const friend = await app.open(link)
  await expect(friend.getByText('朋友分享的牌組 · 36 個字')).toBeVisible()
  await friend.getByRole('button', { name: /匯入 36 個字/ }).click()
  await friend.getByRole('link', { name: '查看牌組' }).click()
  await expect(friend.getByRole('heading', { level: 1, name: '家人與稱呼' })).toBeVisible()
  // 例句也一起過去
  await friend.getByRole('button', { name: /^家族/ }).click()
  await expect(friend.getByLabel('例句（可空）')).not.toHaveValue('')

  await mine.getByRole('link', { name: '設定' }).click()
  await mine.getByRole('button', { name: /分享過的牌組/ }).click()
  await mine.getByRole('button', { name: /收回/ }).click()
  await confirm(mine, '收回')
  await expect(mine.getByText('已收回連結')).toBeVisible()

  app.expectErrors(/404/)
  const late = await app.open(link)
  await expect(late.getByText(/找不到這個分享/)).toBeVisible()
})

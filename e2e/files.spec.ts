import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { devices } from '@playwright/test'
import { zipSync } from 'fflate'
import initSqlJs from 'sql.js'
import { addTemplate, confirm, expect, menu, rate, test } from './app'

// 檔案進出多半在電腦上做;手機是另一條路(分享面板),那一步瀏覽器自動化叫不出來
test.use({ ...devices['Desktop Chrome'] })

const file = (name: string, mimeType: string, content: string | Uint8Array) =>
  ({ name, mimeType, buffer: Buffer.from(content) })

test('匯入 CSV:欄位自動對應,同一份再匯一次不會多出重複的字', async ({ app }) => {
  const page = await app.open('/import?mode=csv')
  const csv = file('旅行單字.csv', 'text/csv',
    '単語,読み方,意味,アクセント,例文\n切符,きっぷ,車票,0,"切符を買う。\n買車票。"\n荷物,にもつ,行李,1,\n')
  await page.locator('input[type=file]').setInputFiles(csv)
  await page.getByRole('button', { name: '匯入 2 個字到「旅行單字」' }).click()
  await expect(page.locator('.summary-title')).toHaveText('匯入 2 個字')
  await page.locator('input[type=file]').setInputFiles(csv)
  await page.getByRole('button', { name: '匯入 2 個字到「旅行單字」' }).click()
  await expect(page.locator('.summary-title')).toHaveText('沒有新的字，2 個都已經在牌組裡了')
  await page.getByRole('link', { name: '查看牌組' }).click()
  await expect(page.getByText('2 個字', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^切符/ }).click()
  await expect(page.getByLabel('例句（可空）')).toHaveValue('切符を買う。\n買車票。')
})

test('匯入 Anki 牌組(.apkg)', async ({ app }) => {
  const page = await app.open('/import?mode=apkg')
  await page.locator('input[type=file]').setInputFiles(file('anime.apkg', 'application/octet-stream', await apkg()))
  await page.getByRole('button', { name: /匯入 3 個字/ }).click()
  await page.getByRole('link', { name: '查看牌組' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'アニメ単語' })).toBeVisible()
  await expect(page.getByRole('button', { name: /約束.*やくそく.*約定/ })).toBeVisible()
})

test('匯出 CSV、下載完整備份,換一台還原回來', async ({ app }) => {
  const page = await app.open()
  await addTemplate(page, '家人與稱呼')
  const csv = page.waitForEvent('download')
  await menu(page, '匯出 CSV')
  expect((await csv).suggestedFilename()).toBe('家人與稱呼.csv')

  await page.getByRole('link', { name: '開始複習' }).click()
  await rate(page, '簡單')
  await page.goto('/settings')
  const backup = page.waitForEvent('download')
  await page.getByRole('button', { name: '下載完整備份' }).click()
  const saved = await backup
  expect(saved.suggestedFilename()).toMatch(/^字卡備份-\d{4}-\d{2}-\d{2}\.json$/)

  const other = await app.open('/settings')
  await other.locator('input[type=file]').setInputFiles(
    file(saved.suggestedFilename(), 'application/json', await readFile(await saved.path())))
  await expect(other.getByRole('alertdialog')).toContainText('1 副牌組、36 個字、1 次複習紀錄')
  await confirm(other, '還原')
  await expect(other.getByText('還原完成').first()).toBeVisible()
  await other.getByRole('link', { name: '牌組' }).click()
  await expect(other.getByText('已複習 1 次')).toBeVisible()
  await expect(other.getByRole('link', { name: /家人與稱呼.*36 個字/ })).toBeVisible()
})

/** 一份最小的 Anki 牌組(舊格式):SQLite 包在 zip 裡 */
async function apkg(): Promise<Uint8Array> {
  const dist = dirname(createRequire(import.meta.url).resolve('sql.js'))
  const SQL = await initSqlJs({ locateFile: (f) => join(dist, f) })
  const db = new SQL.Database()
  db.run(`CREATE TABLE col (id integer primary key, crt integer, models text, decks text);
    CREATE TABLE notes (id integer primary key, mid integer, flds text, sfld text);
    CREATE TABLE cards (id integer primary key, nid integer, did integer, odid integer);`)
  const flds = ['Expression', 'Reading', 'Meaning'].map((name, ord) => ({ name, ord }))
  db.run('INSERT INTO col VALUES (1, 0, ?, ?)', [
    JSON.stringify({ 1500000000000: { name: '日本語', flds } }),
    JSON.stringify({ 1600000000000: { name: 'アニメ単語' } }),
  ])
  const words = [['約束', 'やくそく', '約定'], ['秘密', 'ひみつ', '秘密'], ['仲間', 'なかま', '夥伴']]
  words.forEach((f, i) => {
    db.run('INSERT INTO notes VALUES (?, 1500000000000, ?, ?)', [i + 1, f.join('\u001f'), f[0]])
    db.run('INSERT INTO cards VALUES (?, ?, 1600000000000, 0)', [i + 1, i + 1])
  })
  return zipSync({ 'collection.anki2': db.export(), media: new TextEncoder().encode('{}') })
}

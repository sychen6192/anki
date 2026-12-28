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

test('匯入 Excel 檔:跳過標題列對應欄位,一張工作表接一張,都進同一副牌組', async ({ app }) => {
  const page = await app.open('/import?mode=csv')
  const pick = (name: string, content: string | Uint8Array) => page.locator('input[type=file]').setInputFiles(file(name, 'application/octet-stream', content))
  await pick('みんなの日本語.xlsx', await readFile(new URL('../test/fixtures/words.xlsx', import.meta.url)))
  // 第一張是「說明」,自己跳到有表頭的那一張
  const sheet = page.getByLabel('要匯入的工作表')
  await expect(sheet.locator('option:checked')).toHaveText('第1課（5 列）')
  await expect(page.getByRole('switch', { name: '第一列是表頭' })).toBeChecked()
  await expect(page.locator('.preview tbody tr').first()).toHaveText('切符きっぷ車票0切符を買う。')
  await page.getByRole('button', { name: '匯入 3 個字到「みんなの日本語」' }).click()
  await expect(page.locator('.summary-title')).toHaveText('匯入 3 個字')
  await sheet.selectOption('第2課（3 列）')
  await page.getByRole('button', { name: '匯入 2 個字到「みんなの日本語」' }).click()
  await expect(page.locator('.summary-title')).toHaveText('匯入 2 個字')

  // 選到讀不了的檔案:說怎麼辦,原本那份還在
  await pick('舊的.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, ...new Array<number>(600).fill(0)]))
  await expect(page.getByRole('alert')).toContainText('這是舊版的 Excel 檔')
  await expect(page.locator('.file-name')).toHaveText('みんなの日本語.xlsx')
  await pick('照片.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]))
  await expect(page.getByRole('alert')).toContainText('讀不懂這個檔案')
  // 改成貼上:換個分頁再回來就是空的。從試算表複製出來的是用 Tab 分開
  await expect(page.getByLabel('貼上單字表')).toHaveCount(0)
  await page.getByRole('radio', { name: '範本' }).click()
  await page.getByRole('radio', { name: 'Excel' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByLabel('貼上單字表').fill('単語\t意味\n犬\t狗')
  await expect(sheet).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^匯入 1 個字到/ })).toBeVisible()

  await page.goto('/')
  await expect(page.getByRole('link', { name: /みんなの日本語.*5 個字/ })).toBeVisible()
})

test('匯入 Anki 牌組(.apkg)', async ({ app }) => {
  const page = await app.open('/import?mode=apkg')
  await page.locator('input[type=file]').setInputFiles(file('anime.apkg', 'application/octet-stream', await apkg()))
  await page.getByRole('button', { name: /匯入 3 個字/ }).click()
  await page.getByRole('link', { name: '查看牌組' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'アニメ単語' })).toBeVisible()
  await expect(page.getByRole('button', { name: /約束.*やくそく.*約定/ })).toBeVisible()
})

test('從 Anki 搬過來:在整個收藏裡選一副,背過的字接著背', async ({ app }) => {
  // 檔案裡的到期日是固定的,把今天定在 2027-01-25:「鳥」昨天到期,其他背過的還沒到
  const page = await app.open('/import?mode=apkg', (context) => context.clock.install({ time: new Date(2027, 0, 25, 10) }))
  const collection = await readFile(new URL('../test/fixtures/anki.colpkg', import.meta.url))
  const pick = (name: string) => page.locator('input[type=file]').setInputFiles(file(name, 'application/octet-stream', collection))
  const keep = page.getByRole('switch', { name: '接著 Anki 的進度背' })
  const deck = page.getByLabel('要匯入的牌組')
  // 整個收藏一定是自己的,預設接著;單一副的可能是別人給的,就算剛剛打開過也要重新問
  await pick('collection.colpkg')
  await expect(deck).toHaveValue('日文')
  await expect(keep).toBeChecked()
  await pick('friend.apkg')
  await expect(keep).not.toBeChecked()
  await pick('collection.colpkg')
  await expect(keep).toBeChecked()
  await page.getByRole('button', { name: '匯入 6 個字到「日文」' }).click()
  await expect(page.locator('.summary')).toContainText('接上了 4 個字的 Anki 進度')
  // 換一副接著匯:名稱跟著換,不會混進剛剛那副
  await deck.selectOption('英文')
  await page.getByRole('button', { name: '匯入 1 個字到「英文」' }).click()
  await expect(page.locator('.summary-title')).toHaveText('匯入 1 個字')

  await page.goto('/')
  await expect(page.getByRole('link', { name: /英文.*1 個字/ })).toBeVisible()
  await page.getByRole('link', { name: /日文.*新卡 2.*待複習 1.*6 個字/ }).click()
  await page.getByRole('link', { name: '開始複習' }).click()
  // 到期的「鳥」先出來,間隔接著原本的 30 天往上加,不是從幾分鐘重來
  await expect(page.locator('.flashcard .expression')).toHaveText('鳥')
  const good = page.getByRole('button', { name: /^普通，/ })
  await expect(async () => {
    await page.getByRole('button', { name: '顯示答案' }).click({ timeout: 300 })
    await expect(good).toBeVisible({ timeout: 300 })
  }).toPass()
  await expect(good).toHaveAccessibleName(/個月/)
})

test('Anki 裡暫停的字:說清楚為什麼沒出現;整副都還沒背過的,暫停不帶過來', async ({ app }) => {
  const page = await app.open('/import?mode=apkg')
  // 三個字:[type, queue, 間隔]
  const pick = async (name: string, cards: [number, number, number][]) =>
    page.locator('input[type=file]').setInputFiles(file(name, 'application/octet-stream', await apkg(cards)))
  await pick('整副暫停.apkg', [[0, -1, 0], [0, -1, 0], [0, -1, 0]])
  await expect(page.getByRole('switch', { name: '接著 Anki 的進度背' })).toHaveCount(0)
  await page.getByRole('button', { name: /匯入 3 個字/ }).click()
  await expect(page.locator('.summary-title')).toHaveText('匯入 3 個字')
  await expect(page.locator('.summary')).not.toContainText('暫停')
  await page.goto('/')
  await expect(page.getByRole('link', { name: /アニメ単語.*新卡 3.*3 個字/ })).toBeVisible()

  await page.goto('/import?mode=apkg')
  await pick('背過一個.apkg', [[2, 2, 10], [0, -1, 0], [0, 0, 0]])
  await page.getByRole('switch', { name: '接著 Anki 的進度背' }).click()
  await page.getByLabel('目標牌組').selectOption('new')
  await page.getByRole('button', { name: /匯入 3 個字/ }).click()
  await expect(page.locator('.summary')).toContainText('接上了 1 個字的 Anki 進度')
  await expect(page.locator('.summary')).toContainText('1 個字在 Anki 是暫停的')
  // 照說的到牌組頁的「先不學」就找得到
  await page.getByRole('link', { name: '查看牌組' }).click()
  await page.getByRole('radio', { name: /^先不學/ }).click()
  await expect(page.locator('.note-row')).toHaveText(/^秘密/)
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
async function apkg(cards: [type: number, queue: number, interval: number][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]): Promise<Uint8Array> {
  const dist = dirname(createRequire(import.meta.url).resolve('sql.js'))
  const SQL = await initSqlJs({ locateFile: (f) => join(dist, f) })
  const db = new SQL.Database()
  db.run(`CREATE TABLE col (id integer primary key, crt integer, conf text, models text, decks text);
    CREATE TABLE notes (id integer primary key, mid integer, flds text, sfld text);
    CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, type integer, queue integer, due integer,
      ivl integer, factor integer, reps integer, lapses integer, odue integer, odid integer, data text);`)
  const flds = ['Expression', 'Reading', 'Meaning'].map((name, ord) => ({ name, ord }))
  // 牌組是 100 天前建的,到期日從那天算起
  db.run('INSERT INTO col VALUES (1, ?, ?, ?, ?)', [
    Math.floor(Date.now() / 1000) - 100 * 86_400, '{}',
    JSON.stringify({ 1500000000000: { name: '日本語', flds } }),
    JSON.stringify({ 1600000000000: { name: 'アニメ単語' } }),
  ])
  const words = [['約束', 'やくそく', '約定'], ['秘密', 'ひみつ', '秘密'], ['仲間', 'なかま', '夥伴']]
  words.forEach((f, i) => {
    db.run('INSERT INTO notes VALUES (?, 1500000000000, ?, ?)', [i + 1, f.join('\u001f'), f[0]])
    const [type, queue, interval] = cards[i]
    db.run("INSERT INTO cards VALUES (?, ?, 1600000000000, 0, ?, ?, ?, ?, 2500, ?, 0, 0, 0, '')", [i + 1, i + 1, type, queue, type === 2 ? 100 + interval : i, interval, type === 2 ? 5 : 0])
  })
  return zipSync({ 'collection.anki2': db.export(), media: new TextEncoder().encode('{}') })
}

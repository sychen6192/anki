// 產生安裝畫面(Chrome 的安裝視窗)與商店頁用的截圖:public/screenshots/*.png,清單在 vite.config.ts 的 manifest。
// 畫面改了就重跑。用法:npm run build && npx wrangler dev(另一個終端機),然後 node scripts/screenshots.mjs [網址]
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import sharp from 'sharp'

const base = (process.argv[2] ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const out = new URL('../public/screenshots/', import.meta.url)
const common = { locale: 'zh-TW', timezoneId: 'Asia/Taipei', serviceWorkers: 'block' }
// Google Play 要 9:16、短邊至少 1080
const phone = { ...common, viewport: { width: 405, height: 720 }, deviceScaleFactor: 8 / 3, isMobile: true, hasTouch: true }
const desktop = { ...common, viewport: { width: 1040, height: 600 }, deviceScaleFactor: 2 }

/** 三副範本 + 看起來像用了兩個月的紀錄(固定的亂數,每次重跑都一樣) */
async function seed(page) {
  for (const name of ['食物與飲料', '家人與稱呼', 'N5 動詞']) {
    await page.goto(`${base}/import?mode=templates`)
    await page.getByRole('button', { name: new RegExp(`^${name} `) }).click()
    await page.getByRole('button', { name: '加入這副牌組' }).click()
    await page.getByRole('link', { name: '查看牌組' }).waitFor()
  }
  await page.evaluate(async () => {
    localStorage.setItem('key-hint-dismissed', '1')
    const DAY = 86_400_000
    const idb = await new Promise((resolve, reject) => {
      const r = indexedDB.open('anki-pwa')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    const all = (store) => new Promise((resolve) => {
      idb.transaction(store).objectStore(store).getAll().onsuccess = (e) => resolve(e.target.result)
    })
    let seed = 7
    const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
    const [notes, cards] = [await all('notes'), await all('cards')]
    const order = new Map(notes.map((n) => [n.id, n.updated_at]))
    cards.sort((a, b) => order.get(a.note_id) - order.get(b.note_id))
    const now = Date.now()
    const tonight = new Date(now).setHours(0, 0, 0, 0)
    const learned = cards.slice(0, Math.round(cards.length * 0.75))
    const tx = idb.transaction(['cards', 'review_logs'], 'readwrite')
    // 每天晚上背二、三十張,前幾週偶爾漏一天
    for (let d = 60; d >= 0; d--) {
      if (d > 23 && rand() < 0.25) continue
      const count = d === 0 ? 12 : 16 + Math.floor(rand() * 26)
      for (let i = 0; i < count; i++) {
        const at = (d === 0 ? now - 3_600_000 : tonight - d * DAY + 21 * 3_600_000) + i * 15_000
        const x = rand()
        tx.objectStore('review_logs').put({
          id: crypto.randomUUID(), card_id: learned[Math.floor(rand() * learned.length)].id,
          rating: x < 0.075 ? 1 : x < 0.2 ? 2 : x < 0.85 ? 3 : 4, state: 2, due: at, stability: 9, difficulty: 5,
          elapsed_days: 6, last_elapsed_days: 3, scheduled_days: 6, reviewed_at: at, dirty: 0,
        })
      }
    }
    const taberu = notes.find((n) => n.expression === '食べる')
    learned.forEach((c, i) => {
      // 「食べる」排第一張;其他有十幾張今天到期,剩下的往後排
      const due = c.note_id === taberu?.id ? now - 5 * DAY : i % 9 === 0 ? now - DAY - i * 60_000 : now + (0.6 + rand() ** 2 * 28) * DAY
      tx.objectStore('cards').put({
        ...c, state: 2, reps: 6, lapses: 0, stability: 6 + rand() * 50, difficulty: 5, scheduled_days: 9,
        last_review: now - 6 * DAY, due, dirty: 0,
      })
    })
    await new Promise((resolve) => { tx.oncomplete = resolve })
    idb.close()
  })
}

const save = async (page, name) => {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))))
  await page.mouse.move(0, 0)
  // 畫面都是色塊和字:減色之後小很多,看不出差別
  await sharp(await page.screenshot()).png({ palette: true, quality: 92, effort: 10 }).toFile(new URL(name, out).pathname)
  console.log(name)
}

/** 複習「食べる」那一副,翻到背面 */
async function flip(page) {
  await page.goto(base)
  await page.getByRole('link', { name: /複習「N5 動詞」/ }).click()
  const show = page.getByRole('button', { name: '顯示答案' })
  await show.waitFor()
  // 剛換卡的 0.3 秒內點擊不算
  while (await show.isVisible()) { await show.click(); await page.waitForTimeout(100) }
}

await mkdir(out, { recursive: true })
const browser = await chromium.launch()
const page = await (await browser.newContext(phone)).newPage()
await seed(page)
await page.goto(base)
await page.getByText('我的牌組').waitFor()
await save(page, 'home.png')
await flip(page)
await save(page, 'review.png')
await page.goto(`${base}/stats`)
await page.getByRole('heading', { name: '每天複習量' }).waitFor()
await save(page, 'stats.png')

const wide = await (await browser.newContext(desktop)).newPage()
await seed(wide)
await flip(wide)
await save(wide, 'wide.png')
await browser.close()

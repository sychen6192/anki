import { execFileSync } from 'node:child_process'
import { addTemplate, expect, rate, startSync, syncNow, test } from './app'
import { ROOT, STATE } from './server'

// 從外面直接改資料庫的檔案,同時在同步的測試會拿到「資料庫被鎖住」的 500:所以其他測試都跑完才跑這個檔案(見 playwright.config.ts)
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

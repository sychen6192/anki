import { defineConfig, devices } from '@playwright/test'
import { PORT, ROOT, STATE } from './server'

/**
 * 端對端測試:打包好的 App 跑在 wrangler dev 上(真的 Worker、D1、標頭、service worker),用瀏覽器走一遍使用者會走的路。
 * 先 `npm run build` 再跑;`npm run e2e` 兩件事一起做
 */
export default defineConfig({
  testDir: '.',
  outputDir: `${ROOT}/node_modules/.e2e`,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  // restore.spec.ts 會從外面改資料庫的檔案,和別的測試同時跑會互相干擾:等其他的都跑完
  projects: [
    { name: 'app', testIgnore: 'restore.spec.ts' },
    { name: 'restore', testMatch: 'restore.spec.ts', dependencies: ['app'] },
  ],
  use: {
    ...devices['Pixel 7'],
    // 完整的 Chromium(新的 headless 模式):精簡版的 headless shell 永遠不給通知權限,每天的提醒測不了
    channel: 'chromium',
    baseURL: `http://127.0.0.1:${PORT}`,
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    trace: 'retain-on-failure',
    actionTimeout: 10_000,
    // 淡入到一半的字對比不足,自動檢查會誤判;測試也不必等動畫
    contextOptions: { reducedMotion: 'reduce' },
    // 下載的中文檔名:瀏覽器的語系不是 UTF-8 時會變成「download」
    launchOptions: { env: { ...process.env, LC_ALL: 'C.UTF-8' } as Record<string, string> },
  },
  webServer: {
    cwd: ROOT,
    // 有 CI 這個變數,wrangler 就不會停下來問「要不要套用 migration」
    env: { CI: '1', WRANGLER_SEND_METRICS: 'false' },
    // wrangler dev 偶爾一啟動就自己結束(試過約六十次一次,沒有訊息),重來就好;不重試的話 CI 會無緣無故紅燈、擋住部署
    command: `npx wrangler d1 migrations apply anki-pwa --local --persist-to ${STATE} && for i in 1 2 3; do`
      + ` npx wrangler dev --ip 127.0.0.1 --port ${PORT} --persist-to ${STATE} && break; done`,
    url: `http://127.0.0.1:${PORT}/api/health`,
    timeout: 90_000,
    reuseExistingServer: !process.env.CI,
  },
})

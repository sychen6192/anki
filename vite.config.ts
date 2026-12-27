import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { swScript } from './vite-plugins/swScript'
import { thirdPartyLicenses } from './vite-plugins/thirdPartyLicenses'
import { LICENSES_FILE } from './src/lib/licenses'

// 版本 = 最後一個 commit 的日期與短碼:每次上線都不一樣,不必記得手動改號碼,
// 使用者回報問題時也對得出是哪一版。設定頁顯示它(見 src/lib/about.ts)
function appVersion(): string {
  try {
    const [date, hash] = execFileSync('git', ['log', '-1', '--format=%cs %h', '--abbrev=7'], { encoding: 'utf8' }).trim().split(' ')
    return `${date.replaceAll('-', '.')}（${hash}）`
  } catch {
    return '' // 不是從 git 打包的(例如下載的 zip):不顯示版本
  }
}
process.env.VITE_APP_VERSION ??= appVersion()

// 支援到多舊的瀏覽器(README「支援的瀏覽器」)。更舊的由 public/boot.js 說不能用,條件要和這裡一致
const TARGET = ['chrome92', 'edge92', 'firefox98', 'safari15.4', 'ios15.4']

// 「授權與資料來源」頁的套件清單:照主程式、web worker 實際打包的模組產生(見 vite-plugins/thirdPartyLicenses.ts)
const licenses = thirdPartyLicenses()

export default defineConfig(async ({ command }) => {
  // 每天提醒的推播處理(src/sw/reminder.ts)。開發伺服器沒有 service worker,不用打包
  const reminder = command === 'build' ? await swScript('src/sw/reminder.ts', TARGET, [licenses.worker()]) : null
  return {
    build: {
      target: TARGET,
      // 錯誤回報裡的位置靠它對回原始碼(scripts/trace.mjs)。上線那次由 CI 打開、另外留著;public/.assetsignore 不讓它傳上網站
      sourcemap: process.env.SOURCEMAPS === '1' ? 'hidden' : false,
    },
    plugins: [
      react(),
      licenses.main,
      reminder?.plugin,
      VitePWA({
        // prompt:新版不自動接管,而是等使用者按「更新」才 skipWaiting。
        // 這也順帶解掉分割 chunk 的問題 —— 更新前舊 SW 一直供舊 chunk,
        // 不會出現「舊 HTML 配新 precache、chunk 抓不到」的情況。
        registerType: 'prompt',
        // 註冊與更新提示由 src/lib/sw.ts 自己做
        injectRegister: null,
        // 預設只預先快取 js/css/html 與 manifest 的圖示:歡迎畫面的圖示、網頁小圖示也要,離線打開才不會破圖
        includeAssets: ['favicon-48.png', 'apple-touch-icon-180x180.png'],
        manifest: {
          // id 固定住已安裝 app 的身分,之後改 start_url 或圖示也不會被當成另一個 app
          id: '/',
          name: '字卡',
          short_name: '字卡',
          description: '日文單字卡：在快忘記的時候再複習一次。有重音和例句，離線也能背，手機和電腦同步，不用註冊。',
          lang: 'zh-TW',
          start_url: '/',
          scope: '/',
          display: 'standalone',
          categories: ['education', 'productivity'],
          // 長按 App 圖示(Android)、在工作列圖示按右鍵(Windows)直接到這幾個地方
          shortcuts: [
            { name: '開始複習', url: '/review/all', icons: [{ src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' }] },
            { name: '統計', url: '/stats', icons: [{ src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' }] },
          ],
          // Chrome 的安裝視窗會列出來(像商店頁);PWABuilder 打包上架也用這幾張。畫面改了重跑 scripts/screenshots.mjs
          screenshots: [
            { src: 'screenshots/review.png', sizes: '1080x1920', type: 'image/png', form_factor: 'narrow', label: '翻面就看到重音、意思和例句' },
            { src: 'screenshots/home.png', sizes: '1080x1920', type: 'image/png', form_factor: 'narrow', label: '每天打開就知道今天要背幾張' },
            { src: 'screenshots/stats.png', sizes: '1080x1920', type: 'image/png', form_factor: 'narrow', label: '記得住幾成、每天背多少，都看得到' },
            { src: 'screenshots/wide.png', sizes: '2080x1200', type: 'image/png', form_factor: 'wide', label: '電腦上用鍵盤就能一張一張背' },
          ],
          theme_color: '#1a66e8',
          background_color: '#f2f2f7',
          icons: [
            { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
            { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
            { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        workbox: {
          // 關鍵:API 請求不可被 SPA fallback 攔截,否則離線時 sync 錯誤會被 sw 吃掉
          navigateFallbackDenylist: [/^\/api\//],
          // 預設的 js/css/html 之外,授權頁讀的套件清單也要預先快取,離線打開授權頁才看得到
          globPatterns: ['**/*.{js,css,html}', LICENSES_FILE],
          // sql.js 的 wasm 約 1.2MB,只有匯入 .apkg 才用得到 — 不進 precache,
          // 改成第一次用到時才抓、抓過就留著(之後離線也能匯入)。sw-reminder 由瀏覽器跟著 sw.js 一起存
          globIgnores: ['**/*.wasm', 'sw-reminder-*.js'],
          importScripts: reminder === null ? [] : [reminder.fileName],
          sourcemap: false,
          runtimeCaching: [{
            urlPattern: /\.wasm$/,
            handler: 'CacheFirst',
            options: { cacheName: 'wasm-cache', expiration: { maxEntries: 4 } },
          }],
        },
      }),
    ],
    server: { proxy: { '/api': 'http://localhost:8787' } },
    // fsrs-browser 的 worker 裡有動態 import 與 new Worker(new URL(..., import.meta.url)):
    // 只有 ES 格式的 worker 輸出撐得住;dev 時也別讓 esbuild 預打包它(會弄壞 import.meta.url)
    // worker 另外打包,主程式的外掛管不到:套件清單要另外收它用到的模組
    worker: { format: 'es', plugins: () => [licenses.worker()] },
    optimizeDeps: { exclude: ['fsrs-browser'] },
  }
})

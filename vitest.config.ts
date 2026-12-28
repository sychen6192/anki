import { defineConfig } from 'vitest/config'

export default defineConfig({
  // fsrs-browser 的 package.json 只有 module 欄位,vitest 不看它,要直接指到檔案
  resolve: { alias: [{ find: /^fsrs-browser$/, replacement: 'fsrs-browser/fsrs_browser.js' }] },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // 模擬好幾台裝置同步的測試平常要兩秒,機器忙的時候會超過預設的 5 秒
    testTimeout: 20_000,
  },
})

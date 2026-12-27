import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // 模擬好幾台裝置同步的測試平常要兩秒,機器忙的時候會超過預設的 5 秒
    testTimeout: 20_000,
  },
})

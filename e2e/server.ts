import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const PORT = 8799
/** 自己的本機資料庫,不碰 `npm run dev:worker` 用的那份 */
export const STATE = '.wrangler/e2e'

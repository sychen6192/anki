/**
 * 瀏覽器的「連不上」:Chrome 是 Failed to fetch,Safari 是 Load failed,Firefox 是 NetworkError…,傳到一半斷掉是 network error;
 * 後兩個是分割出去的頁面下載不到
 */
const NETWORK_ERROR = /load failed|failed to fetch|network ?error|network request failed|(?:network|internet) connection|importing a module script failed|error loading dynamically imported/i
export const isNetworkError = (message: string): boolean => NETWORK_ERROR.test(message)

/** 遇到 429 最多再送幾次 */
const MAX_RETRIES = 3
/** Retry-After 沒給或亂給時等多久;給了也不等超過上限(畫面上的「同步中…」不能一直掛著) */
const DEFAULT_WAIT_SEC = 10
const MAX_WAIT_SEC = 30
/** 叫這台等這麼久的是一天的上傳額度用完了(見 worker/budget.ts),等幾十秒沒有用,直接回報 */
const LONG_WAIT_SEC = 600

/**
 * 伺服器依 IP 限流(見 worker/index.ts 的 limit),超過回 429 + Retry-After。
 * 正常使用碰不到;碰到的多半是一次推很多(例如還原幾萬筆紀錄的備份):照它說的等一下再送同一個請求,
 * 而不是整個同步失敗、掛一個紅點。重送 body 是同一個字串,可以安全重送。
 */
export async function fetchWithRetry(
  fetchFn: typeof fetch, input: RequestInfo | URL, init?: RequestInit,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(input, init)
    if (res.status !== 429 || attempt >= MAX_RETRIES) return res
    const asked = Number(res.headers.get('retry-after'))
    if (asked > LONG_WAIT_SEC) return res
    const wait = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_WAIT_SEC) : DEFAULT_WAIT_SEC
    await sleep(wait * 1000)
  }
}

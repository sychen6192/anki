/**
 * 請瀏覽器不要自動清掉這裡的資料。預設的網站資料在裝置空間不足時可能整份被清掉,沒開同步的人就什麼都沒了。
 * Chrome、Edge、Safari 不會跳出詢問(常用的、裝成 App 的網站直接給);Firefox 會跳視窗問人,
 * 沒頭沒尾的只會嚇到人,那裡就不問。給不給都不影響使用
 */
export async function keepStorage(ua: string = navigator.userAgent): Promise<void> {
  try {
    const s = navigator.storage
    if (typeof s?.persist !== 'function' || /Firefox\//.test(ua) || await s.persisted()) return
    await s.persist()
  } catch {
    // 不支援或被擋:照舊
  }
}

/** 裝置(或瀏覽器分給這個網站)的空間滿了,寫不進去。Dexie 會把瀏覽器原本的錯誤包在 inner 裡 */
export function isStorageFull(e: unknown): boolean {
  let x = e as { name?: unknown; inner?: unknown } | null | undefined
  for (let depth = 0; x !== null && typeof x === 'object' && depth < 5; depth++) {
    if (x.name === 'QuotaExceededError') return true
    x = x.inner as typeof x
  }
  return false
}

/** 資料庫打不開:瀏覽器封鎖了網站資料、不能存資料的隱私模式、空間滿到開不起來(見 App.tsx 的 DatabaseCheck) */
export class StorageBlockedError extends Error {}

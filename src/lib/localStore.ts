/**
 * 這台裝置自己的小設定(深淺色、自動唸、上次看的牌組…):不同步,丟了也沒關係。
 * 瀏覽器擋下網站資料時(封鎖 cookie、有些隱私模式)連讀 localStorage 都會丟錯 ——
 * 當作沒存過,不能因為讀不到偏好就整頁空白
 */
export function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/** null = 拿掉。存不起來就只在這次有效 */
export function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // 見上面的說明
  }
}

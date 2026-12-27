import { useSyncExternalStore } from 'react'

/** Chrome、Edge、三星瀏覽器覺得這個網站可以裝成 App 時給的事件;iPhone、Mac 的 Safari 和 Firefox 沒有 */
interface InstallPromptEvent extends Event { prompt: () => Promise<unknown> }

let saved: InstallPromptEvent | null = null
const listeners = new Set<() => void>()
const change = (e: InstallPromptEvent | null) => {
  saved = e
  for (const fn of listeners) fn()
}

/**
 * 事件在載入後不久就來,要一開始就接。preventDefault 擋掉 Android Chrome 自己從底部冒出來的那一條
 * (會蓋住評分鍵),改由首頁、設定、使用說明裡的「安裝」來叫
 */
export function captureInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    change(e as InstallPromptEvent)
  })
  window.addEventListener('appinstalled', () => change(null))
}

const install = async (): Promise<void> => {
  const e = saved
  // 一個事件只能用一次;按了取消之後,瀏覽器覺得適合時會再給一個新的
  change(null)
  await e?.prompt()
}

/** 現在可以直接安裝就回傳「安裝」這個動作,不行是 null */
export function useInstall(): (() => Promise<void>) | null {
  const event = useSyncExternalStore((fn) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }, () => saved)
  return event === null ? null : install
}

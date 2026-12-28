import { isNetworkError } from './http'
import { readLocal, writeLocal } from './localStore'
import { isStorageFull, StorageBlockedError } from './storage'

/**
 * App 在使用者的裝置上出錯時自動回報,在 Cloudflare 的紀錄看得到(見 README「上線之後要看的地方」)。
 * 沒有這個的話,只有剛好願意寫信的人遇到的問題才會被知道。
 *
 * 只送哪一種錯誤、發生在程式的哪一行、在哪一頁、哪個版本。單字、牌組名稱、同步金鑰都不送。
 * 送什麼、不送什麼寫在隱私權政策(src/pages/PrivacyPage.tsx),改了要一起改;使用者可以在那一頁關掉。
 * App 根本沒跑起來時由 public/boot.js 回報
 */
export interface ErrorReport {
  /** crash:跳出錯誤畫面;uncaught:沒有接住,使用者不一定看得到;shown:接住了,畫面上說「儲存失敗:…」 */
  kind: 'crash' | 'uncaught' | 'shown'
  page: string
  name: string
  message: string
  /** 程式裡的位置,最靠近出錯的在前面,寫成 檔名:行:欄。用 scripts/trace.mjs 對回原始碼 */
  stack: string[]
  /** 出錯的是哪個元件,由內往外(只有 crash 有)。資料的形狀不對時,stack 整串都在 React 裡面,看不出是哪裡 */
  component: string[]
  version: string
  standalone: boolean
}

const MAX_MESSAGE = 300
const MAX_FRAMES = 10
const MAX_COMPONENTS = 5

/**
 * 錯誤訊息裡可能夾著使用者的內容:讀 JSON 失敗時瀏覽器會把那段文字放進訊息,我們自己丟的錯誤會寫牌組名稱。
 * 拿掉中文、日文、網址、同步金鑰,和引號裡的文字 —— 引號前面是這幾個字的,裡面是程式自己的名稱,留著才找得到原因
 */
export function scrub(message: string): string {
  if (/JSON/.test(message)) return 'JSON'
  return message
    .replace(/https?:\/\/[^\s'")]+/g, (url) => /\/assets\/([\w.-]+)$/.exec(url)?.[1] ?? '…')
    .replace(/(\b(?:reading|setting|property|execute|on|evaluating) )?(['"`])([^'"`]*)\2/g, (all, word: string | undefined, q: string, text: string) =>
      (word !== undefined && /^[\w$.[\]()]+$/.test(text) ? all : `${word ?? ''}${q}…${q}`))
    .replace(/( operator to search for .*? in ).*/, '$1…')
    .replace(/\b[a-z0-9]{4}(?:-[a-z0-9]{4}){2}\b/gi, '…')
    .replace(/[^\x20-\x7e]+/g, '…')
    .slice(0, MAX_MESSAGE)
}

/** 呼叫堆疊裡屬於這個 App 的位置。只留檔名:頁面的網址裡有牌組代號、分享代碼 */
function framesOf(stack: string, origin: string): string[] {
  return [...stack.matchAll(/(https?:\/\/[^\s()]+?):(\d+):(\d+)/g)].flatMap(([, url, line, column]) => {
    const file = url.startsWith(`${origin}/`) ? /\/([\w.-]+\.js)$/.exec(url) : null
    return file === null ? [] : [`${file[1]}:${line}:${column}`]
  })
}

/** 不是程式的問題,畫面上也各有說明:沒有網路、裝置空間滿了、瀏覽器不讓網站存資料、使用者取消或不允許 */
const isExpected = (e: Error): boolean =>
  isStorageFull(e) || e instanceof StorageBlockedError || isNetworkError(e.message)
  || (typeof DOMException !== 'undefined' && e instanceof DOMException && /^(Abort|NotAllowed)Error$/.test(e.name))

/** 整理成要送的內容;不必回報的回 null。componentStack:React 給的元件位置 */
export function describeError(
  e: unknown, kind: ErrorReport['kind'], at: { origin: string; pathname: string }, componentStack = '',
): Omit<ErrorReport, 'version' | 'standalone'> | null {
  if (!(e instanceof Error) || isExpected(e)) return null
  // 畫面上已經說了的:我們自己丟的(new Error)就是要說給使用者聽的話,瀏覽器和套件丟的(TypeError、DataError…)才是程式的問題
  if (kind === 'shown' && e.name === 'Error') return null
  const stack = e.stack ?? ''
  const frames = framesOf(stack, at.origin)
  // 有位置,但沒有一個是我們的檔案:瀏覽器外掛、LINE 之類的內建瀏覽器自己塞進頁面的程式
  if (frames.length === 0 && /:\d+:\d+/.test(stack)) return null
  return {
    kind, name: e.name.slice(0, 60), message: scrub(e.message), stack: frames.slice(0, MAX_FRAMES),
    component: framesOf(componentStack, at.origin).slice(0, MAX_COMPONENTS),
    // 只留第一段:後面是牌組的代號
    page: /^\/[a-z]*/.exec(at.pathname)?.[0] ?? '/',
  }
}

const OFF = 'error-reports'
export const errorReportsOn = (): boolean => readLocal(OFF) !== 'off'
export const setErrorReports = (on: boolean): void => writeLocal(OFF, on ? null : 'off')

/** 打開一次 App 最多送幾份:同一個錯誤只送一次,不同的也不洗版 */
const MAX_PER_VISIT = 5
const sent = new Set<string>()

function send(e: unknown, kind: ErrorReport['kind'], componentStack?: string): boolean {
  // 開發時直接看 console
  if (import.meta.env.DEV || typeof window === 'undefined' || !navigator.onLine || !errorReportsOn()) return false
  const what = describeError(e, kind, window.location, componentStack)
  if (what === null) return false
  const key = JSON.stringify([what.name, what.message, what.stack[0]])
  if (sent.has(key)) return true
  if (sent.size >= MAX_PER_VISIT) return false
  sent.add(key)
  const report: ErrorReport = {
    ...what, version: import.meta.env.VITE_APP_VERSION ?? '', standalone: window.matchMedia('(display-mode: standalone)').matches,
  }
  // keepalive:馬上按「重新載入」也送得完。送不出去就算了,不能因為回報又多一個錯誤。
  // no-referrer:不然瀏覽器會自己附上整個網址,牌組代號、分享代碼都在裡面
  void fetch('/api/errors', {
    method: 'POST', keepalive: true, referrerPolicy: 'no-referrer',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(report),
  }).catch(() => {})
  return true
}

/** 回傳有沒有送出去(同一個錯誤之前送過的也算):錯誤畫面會說「已經自動回報」 */
export function reportProblem(e: unknown, kind: ErrorReport['kind'], componentStack?: string): boolean {
  try {
    return send(e, kind, componentStack)
  } catch {
    return false // 回報自己出錯的話,不能連錯誤畫面也弄壞
  }
}

/** 沒有人接住的錯誤。要在其他東西之前裝好,一開始就出錯的才收得到 */
export function setupErrorReports(): void {
  // 整個 App 掛掉時,React 會先把畫面清空再丟出來(空白的畫面由 public/boot.js 說明)
  const seen = () => (document.querySelector('#root > *') === null ? 'crash' : 'uncaught')
  window.addEventListener('error', (e) => { reportProblem(e.error, seen()) })
  window.addEventListener('unhandledrejection', (e) => { reportProblem(e.reason, seen()) })
  // 跟 public/boot.js 說:之後的由這裡回報
  document.documentElement.dataset.boot = 'reporting'
}

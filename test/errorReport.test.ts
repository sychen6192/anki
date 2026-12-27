import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeError, errorReportsOn, scrub, setErrorReports, type ErrorReport } from '../src/lib/errorReport'
import { StorageBlockedError } from '../src/lib/storage'
import { errorText } from '../src/lib/syncText'

const ORIGIN = 'https://cards.example'
const at = { origin: ORIGIN, pathname: '/deck/8a1f0c0e-1111-4222-8333-444455556666' }
const withStack = (e: Error, stack: string) => Object.assign(e, { stack })
const CHROME = `TypeError: x
    at Xe (${ORIGIN}/assets/DeckDetail-C90jsJOC.js:1:2345)
    at async ${ORIGIN}/assets/index-DKFQpLI9.js:9:12345`
const SAFARI = `Xe@${ORIGIN}/assets/DeckDetail-C90jsJOC.js:1:2345
@${ORIGIN}/assets/index-DKFQpLI9.js:9:12345
[native code]`

/** 從我們的程式丟出來的 */
const bug = (message: string, E: new (m: string) => Error = TypeError) => withStack(new E(message), CHROME)

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('送出去的錯誤訊息', () => {
  it('使用者的內容都拿掉:引號裡的字、中文日文、讀壞的 JSON、網址、同步金鑰', () => {
    for (const [raw, clean] of [
      ['Unexpected token \'食\', "食べる,to eat"... is not valid JSON', 'JSON'],
      ['JSON Parse error: Unexpected identifier "apple"', 'JSON'],
      ['找不到牌組「N5 動詞」', '…N5 …'],
      ["Cannot create property 'due' on string 'apple'", "Cannot create property 'due' on string '…'"],
      ["Cannot use 'in' operator to search for 'due' in apple pie", "Cannot use '…' operator to search for '…' in …"],
      [`Failed to parse ${ORIGIN}/import?share=ab12cd34 now`, 'Failed to parse … now'],
      ['bad key bvj6-am4p-ad9q', 'bad key …'],
      ['"食べる" is not a function', '"…" is not a function'],
    ]) expect(scrub(raw)).toBe(clean)
    expect(scrub('x'.repeat(1000))).toHaveLength(300)
  })

  it('程式自己的名稱留著,才找得到原因(三種瀏覽器的說法)', () => {
    for (const m of [
      "Cannot read properties of undefined (reading 'expression')",
      "undefined is not an object (evaluating 'e.note.expression')",
      'can\'t access property "expression", e is undefined',
      "Failed to execute 'put' on 'IDBObjectStore': Evaluating the object store's key path did not yield a value.",
      'Maximum call stack size exceeded',
    ]) expect(scrub(m)).toBe(m)
    expect(scrub(`error in ${ORIGIN}/assets/StatsPage-ab12.js`)).toBe('error in StatsPage-ab12.js')
  })
})

describe('整理成回報', () => {
  it('位置只留檔名、行、欄,頁面只留是哪一種:牌組代號、分享代碼不送', () => {
    for (const stack of [CHROME, SAFARI]) {
      const r = describeError(withStack(new TypeError('boom'), `${stack}\n    at ${ORIGIN}/import?share=ab12cd34:1:5`), 'crash', at, `\n    at Pe (${ORIGIN}/assets/DeckDetail-C90jsJOC.js:1:99)\n    at div`)
      expect(r).toEqual({
        kind: 'crash', page: '/deck', name: 'TypeError', message: 'boom', component: ['DeckDetail-C90jsJOC.js:1:99'],
        stack: ['DeckDetail-C90jsJOC.js:1:2345', 'index-DKFQpLI9.js:9:12345'],
      })
    }
    expect(describeError(bug('boom'), 'crash', { ...at, pathname: '/' })?.page).toBe('/')
    const deep = Array.from({ length: 50 }, (_, i) => `at f (${ORIGIN}/assets/a.js:1:${i})`).join('\n')
    expect(describeError(withStack(new RangeError('deep'), deep), 'crash', at, deep)).toMatchObject({ stack: { length: 10 }, component: { length: 5 } })
  })

  it('不是程式的問題不送:沒網路、空間滿了、瀏覽器擋資料、使用者取消、瀏覽器外掛、不是錯誤的東西', () => {
    for (const e of [
      new TypeError('Failed to fetch'), new TypeError('Load failed'), new TypeError('Importing a module script failed.'),
      new DOMException('full', 'QuotaExceededError'), new StorageBlockedError('blocked'),
      new DOMException('cancelled', 'AbortError'), new DOMException('no', 'NotAllowedError'),
      withStack(new TypeError('x'), 'TypeError: x\n    at inject (chrome-extension://abcdef/content.js:2:3)'),
      withStack(new TypeError('x'), 'inject@safari-web-extension://1234/content.js:2:3'),
      withStack(new TypeError('x'), 'global code@user-script:2:1:5'), withStack(new TypeError('x'), `f@${ORIGIN}/deck/123:12:3`),
      undefined, null, 'oops', { message: 'x' },
    ]) expect(describeError(e, 'uncaught', at)).toBeNull()
    // 外掛包住了我們的程式:還是我們的錯誤
    expect(describeError(withStack(new TypeError('x'), `${CHROME}\n at w (chrome-extension://abc/c.js:1:1)`), 'uncaught', at)?.stack).toHaveLength(2)
    // 完全沒有位置(Safari 的資料庫錯誤):訊息本身就有用
    expect(describeError(withStack(new TypeError('Connection to Indexed Database server lost'), ''), 'uncaught', at)).toMatchObject({ stack: [] })
  })

  it('畫面上已經說了的:我們自己丟的話不送,瀏覽器和套件丟的才送;沒接住的、跳出錯誤畫面的都送', () => {
    const ours = bug('這個檔案沒有單字', Error)
    expect(describeError(ours, 'shown', at)).toBeNull()
    expect(describeError(ours, 'uncaught', at)).toMatchObject({ name: 'Error', message: '…' })
    expect(describeError(bug('x is undefined'), 'shown', at)?.name).toBe('TypeError')
    expect(describeError(withStack(new DOMException('No such store', 'NotFoundError'), ''), 'shown', at)?.name).toBe('NotFoundError')
  })
})

describe('送出', () => {
  /** 新的一次打開 App(每次重新載入模組,前一個測試送過的不算) */
  async function visit(opts: { off?: boolean; offline?: boolean } = {}) {
    vi.resetModules()
    vi.stubEnv('DEV', false)
    vi.stubEnv('VITE_APP_VERSION', '2026.12.27（abc1234）')
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) }, removeItem: (k: string) => { store.delete(k) } })
    vi.stubGlobal('window', { location: { origin: ORIGIN, pathname: '/stats' }, matchMedia: () => ({ matches: true }) })
    vi.stubGlobal('navigator', { onLine: opts.offline !== true })
    const sent: ErrorReport[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      // no-referrer:不附上網址(裡面有牌組代號、分享代碼)
      expect([url, init.method, init.keepalive, init.referrerPolicy]).toEqual(['/api/errors', 'POST', true, 'no-referrer'])
      sent.push(JSON.parse(init.body as string) as ErrorReport)
      throw new TypeError('Failed to fetch') // 送不出去也不能再冒出一個錯誤
    })
    const m = await import('../src/lib/errorReport')
    if (opts.off) m.setErrorReports(false)
    return { ...m, sent }
  }

  it('帶版本和是不是主畫面的 App;同一個錯誤只送一次,打開一次最多五份', async () => {
    const { reportProblem, sent } = await visit()
    expect(reportProblem(bug('a'), 'crash')).toBe(true)
    expect(reportProblem(bug('a'), 'crash')).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ kind: 'crash', page: '/stats', version: '2026.12.27（abc1234）', standalone: true })
    for (const m of 'bcdefgh') reportProblem(bug(m), 'uncaught')
    expect(sent.map((r) => r.message)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(reportProblem(bug('z'), 'crash')).toBe(false)
  })

  it('關掉了、離線、開發中都不送,錯誤畫面也不會說「已經自動回報」', async () => {
    const off = await visit({ off: true })
    expect(off.errorReportsOn()).toBe(false)
    expect(off.reportProblem(bug('a'), 'crash')).toBe(false)
    off.setErrorReports(true)
    expect(off.reportProblem(bug('a'), 'crash')).toBe(true)
    const offline = await visit({ offline: true })
    expect(offline.reportProblem(bug('a'), 'crash')).toBe(false)
    const dev = await visit()
    vi.stubEnv('DEV', true)
    expect(dev.reportProblem(bug('a'), 'crash')).toBe(false)
    expect([...off.sent, ...offline.sent, ...dev.sent]).toHaveLength(1)
  })

  it('讀不到設定當作沒關;畫面上的錯誤訊息照舊', () => {
    expect(errorReportsOn()).toBe(true)
    expect(() => setErrorReports(false)).not.toThrow()
    expect(errorText(new TypeError('x is undefined'))).toBe('x is undefined')
  })
})

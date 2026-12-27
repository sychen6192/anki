import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, type Local } from '../src/db/db'
import { dueToday, nextBusyDay } from '../src/db/queries'
import { State } from '../src/lib/fsrs'
import { startOfToday } from '../src/lib/queue'
import {
  refreshReminder, reminderOn, reminderSupport, reminderTime, setReminderTime, turnOffReminder, turnOnReminder,
} from '../src/lib/reminder'
import { PLAIN_NOTE, reminderNote } from '../src/lib/reminderNote'
import { DAY, dayStart, nextDayStart } from '../src/lib/stats'
import type { CardRecord, ReviewLogRecord } from '../shared/types'

// 下午三點:離換日線夠遠
const NOW = new Date(2026, 6, 15, 15, 0, 0).getTime()
let seq = 0

const addDeck = (id: string, new_per_day = 20) => db.decks.put({ id, name: id, new_per_day, updated_at: NOW, deleted: 0, dirty: 0 })
const addCard = async (deck_id: string, over: Partial<CardRecord> = {}): Promise<string> => {
  const id = `c${seq++}`
  await db.cards.put({
    id, note_id: `n-${id}`, deck_id, direction: 'forward', due: NOW - DAY, stability: 3, difficulty: 5, elapsed_days: 0, scheduled_days: 0,
    learning_steps: 0, reps: 0, lapses: 0, state: State.New, last_review: null, suspended: 0, updated_at: NOW, deleted: 0, dirty: 0, ...over,
  } as Local<CardRecord>)
  return id
}
const addLog = (card_id: string, reviewed_at: number, state = State.Review) => db.review_logs.put({
  id: `l${seq++}`, card_id, rating: 3, state, due: NOW, stability: 3, difficulty: 5, elapsed_days: 1, last_elapsed_days: 1, scheduled_days: 1,
  reviewed_at, dirty: 0,
} as Local<ReviewLogRecord>)

beforeEach(async () => {
  await db.transaction('rw', db.tables, async () => { for (const t of db.tables) await t.clear() })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('通知要寫什麼', () => {
  it('還有幾張、連續幾天;背到一半說接著背', async () => {
    await addDeck('d')
    const c = await addCard('d', { state: State.Review, due: NOW - 1000 })
    await addCard('d')
    expect(await reminderNote(NOW)).toEqual({ title: '今天還有 2 張', body: '點一下就開始複習。', due: 2 })
    await addLog(c, NOW - DAY)
    // 只有昨天:連續 1 天沒什麼好說的
    expect((await reminderNote(NOW)).body).toBe('點一下就開始複習。')
    await addLog(c, NOW - 2 * DAY)
    expect((await reminderNote(NOW)).body).toBe('已經連續複習 2 天。')
    await addLog(c, NOW - 3600_000)
    expect(await reminderNote(NOW)).toEqual({ title: '今天還有 2 張', body: '今天複習了 1 次，接著把剩下的背完。', due: 2 })
  })

  it('背完了、今天本來就沒有、一副牌組都沒有', async () => {
    expect(await reminderNote(NOW)).toEqual(PLAIN_NOTE)
    await addDeck('d')
    const c = await addCard('d', { state: State.Review, due: NOW + 5 * DAY })
    expect(await reminderNote(NOW)).toMatchObject({ title: '今天沒有要複習的卡', due: 0 })
    await addLog(c, NOW - 3600_000)
    expect(await reminderNote(NOW)).toEqual({ title: '今天完成了', body: '已經連續複習 1 天。', due: 0 })
  })
})

describe('下一個有東西要背的日子', () => {
  const today = startOfToday(NOW)
  const tomorrow = nextDayStart(today)

  it('還有新卡就是明天;沒有的話看最早到期的那張;什麼都沒有是 null', async () => {
    expect(await nextBusyDay(NOW)).toBeNull()
    await addDeck('d')
    await addDeck('paused', 0)
    await addCard('paused')
    await addCard('d', { state: State.Review, due: NOW + DAY, suspended: 2 })
    // 每天 0 張新卡、已經會的,都不算
    expect(await nextBusyDay(NOW)).toBeNull()
    await addCard('d', { state: State.Review, due: tomorrow + 3 * DAY - 1 })
    expect(await nextBusyDay(NOW)).toBe(dayStart(tomorrow + 3 * DAY - 1))
    // 今天已經到期的:最早也是明天
    await addCard('d', { state: State.Relearning, due: NOW + 1000 })
    expect(await nextBusyDay(NOW)).toBe(tomorrow)
    await db.cards.clear()
    await addCard('d')
    expect(await nextBusyDay(NOW)).toBe(tomorrow)
  })

  it('和一天一天往後算張數的結果一樣', async () => {
    for (const offsets of [[2], [9, 4], [30], [1, 1], [0.5, 6]]) {
      await db.cards.clear()
      await addDeck('d')
      for (const n of offsets) await addCard('d', { state: State.Review, due: Math.round(NOW + n * DAY) })
      let day = tomorrow
      while (await dueToday(nextDayStart(day) - 1) === 0) day = nextDayStart(day)
      expect(await nextBusyDay(NOW), String(offsets)).toBe(day)
    }
  })
})

/** 瀏覽器的推播:訂閱是假的,其餘照真的行為 */
function browser(over: { permission?: string; answer?: string; subscribe?: () => Promise<unknown>; registration?: undefined | null } = {}) {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) }, removeItem: (k: string) => { store.delete(k) },
  })
  let current: { endpoint: string; options: { applicationServerKey: ArrayBuffer }; unsubscribe: () => Promise<boolean> } | null = null
  let made = 0
  const state = { subscribed: () => current?.endpoint ?? null, drop: () => { current = null }, made: () => made }
  const pushManager = {
    getSubscription: async () => current,
    subscribe: over.subscribe ?? (async (o: { applicationServerKey: Uint8Array<ArrayBuffer> }) => {
      if (current !== null) throw new Error('InvalidStateError')
      current = {
        endpoint: `https://fcm.googleapis.com/fcm/send/s${++made}`, options: { applicationServerKey: o.applicationServerKey.slice().buffer },
        unsubscribe: async () => { current = null; return true },
      }
      return current
    }),
  }
  const registration = over.registration === null ? undefined : { pushManager }
  const notification = { permission: over.permission ?? 'granted', requestPermission: async () => over.answer ?? over.permission ?? 'granted' }
  vi.stubGlobal('Notification', notification)
  vi.stubGlobal('window', { PushManager: class {}, Notification: notification })
  vi.stubGlobal('navigator', {
    userAgent: '', maxTouchPoints: 0, onLine: true,
    serviceWorker: { ready: Promise.resolve(registration), getRegistration: async () => registration },
  })
  return state
}

/** 假的伺服器:記下收到的請求 */
function server(key = 'AQID') {
  const calls: { method: string; body: { endpoint?: string; time?: string; tz?: string; after?: number } }[] = []
  const s = { calls, key, status: 200, offline: false }
  vi.stubGlobal('fetch', async (_url: string, init: { method: string; body?: string }) => {
    if (s.offline) throw new TypeError('Failed to fetch')
    calls.push({ method: init.method, body: JSON.parse(init.body ?? '{}') })
    return new Response(JSON.stringify({ ok: true, key: s.key }), { status: s.status })
  })
  return s
}
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone

describe('打開、關掉提醒', () => {
  it('問權限、訂閱、告訴伺服器時間和時區;關掉就退訂、刪除', async () => {
    const push = browser()
    const s = server()
    await addDeck('d'); await addCard('d')
    expect(reminderOn()).toBe(false)
    expect(await turnOnReminder()).toBeNull()
    expect(reminderOn()).toBe(true)
    const endpoint = push.subscribed()!
    expect(s.calls).toEqual([{ method: 'GET', body: {} }, { method: 'PUT', body: { endpoint, time: '20:00', tz } }])
    await turnOffReminder()
    expect(reminderOn()).toBe(false)
    expect(push.subscribed()).toBeNull()
    expect(s.calls.at(-1)).toEqual({ method: 'DELETE', body: { endpoint } })
    // 沒有訂閱時再關一次也沒事
    await expect(turnOffReminder()).resolves.toBeUndefined()
  })

  it('沒做成就不算打開,講得出原因', async () => {
    browser({ permission: 'default', answer: 'denied' })
    const s = server()
    expect(await turnOnReminder()).toBe('denied')
    expect(s.calls).toEqual([])
    browser({ permission: 'default', answer: 'default' }) // 把詢問關掉、沒選
    expect(await turnOnReminder()).toBe('denied')

    browser()
    s.offline = true
    expect(await turnOnReminder()).toBe('offline')
    s.offline = false
    s.status = 500
    expect(await turnOnReminder()).toBe('offline')
    s.status = 400
    expect(await turnOnReminder()).toBe('unsupported')
    s.status = 200
    browser({ subscribe: async () => { throw new Error('push service not available') } })
    expect(await turnOnReminder()).toBe('unsupported')
    browser({ registration: null })
    expect(await turnOnReminder()).toBe('unsupported')
    expect(reminderOn()).toBe(false)
  })

  it('連不到瀏覽器的推播服務:等 20 秒就放棄,不會一直轉', async () => {
    browser({ subscribe: () => new Promise(() => {}) })
    server()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = turnOnReminder()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await result).toBe('unsupported')
  })

  it('iPhone 的 Safari 要先加到主畫面;主畫面的 App 可以用', () => {
    browser()
    expect(reminderSupport()).toBe('yes')
    const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'
    vi.stubGlobal('window', {})
    vi.stubGlobal('navigator', { userAgent: iPhone, maxTouchPoints: 5, serviceWorker: {} })
    expect(reminderSupport()).toBe('install')
    // 裝好了還是沒有:iOS 太舊,說「先加到主畫面」沒有用
    vi.stubGlobal('navigator', { userAgent: iPhone, maxTouchPoints: 5, serviceWorker: {}, standalone: true })
    expect(reminderSupport()).toBe('no')
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/50.0', maxTouchPoints: 0 })
    expect(reminderSupport()).toBe('no')
  })
})

describe('打開 App、離開 App 時對一次', () => {
  it('一樣就不重複送;改了時間、今天背完了、又有新的卡,都會更新', async () => {
    browser()
    const s = server()
    await addDeck('d')
    const c = await addCard('d')
    await turnOnReminder()
    const sent = s.calls.length
    expect(await refreshReminder()).toBe(true)
    expect(s.calls).toHaveLength(sent)

    expect(reminderTime()).toBe('20:00')
    setReminderTime('07:30')
    await refreshReminder()
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', body: { time: '07:30' } })
    expect(s.calls.at(-1)!.body).not.toHaveProperty('after')

    // 背完了,下一張是後天:明天也不用提醒
    const due = nextDayStart(nextDayStart(startOfToday())) + 3600_000
    await db.cards.update(c, { state: State.Review, due })
    await refreshReminder()
    expect(s.calls.at(-1)!.body.after).toBe(dayStart(due))
    // 一張都沒有了:算不出下一天,但也不要每次離開 App 都送一次
    await db.cards.update(c, { suspended: 2 })
    await refreshReminder()
    const quiet = s.calls.length
    expect(s.calls.at(-1)!.body.after).toBeGreaterThan(Date.now() + 28 * DAY)
    await refreshReminder()
    expect(s.calls).toHaveLength(quiet)
    // 加了新的牌組:今天又有了
    await addDeck('e'); await addCard('e')
    await refreshReminder()
    expect(s.calls.at(-1)!.body).not.toHaveProperty('after')
    expect(s.calls).toHaveLength(sent + 4)
  })

  it('離線:這次沒對成,下次照樣會送', async () => {
    browser()
    const s = server()
    await turnOnReminder()
    setReminderTime('09:00')
    s.offline = true
    expect(await refreshReminder()).toBe(false)
    s.offline = false
    expect(await refreshReminder()).toBe(true)
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', body: { time: '09:00' } })
  })

  it('訂閱不見了就重新訂;伺服器換過金鑰也重新訂', async () => {
    const push = browser()
    const s = server()
    await turnOnReminder()
    push.drop()
    await refreshReminder()
    expect(push.made()).toBe(2)
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', body: { endpoint: push.subscribed() } })

    s.key = 'BAUG'
    setReminderTime('10:00')
    await refreshReminder()
    expect(push.made()).toBe(3)
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', body: { endpoint: push.subscribed(), time: '10:00' } })
  })

  it('沒打開、權限被關掉:什麼都不送', async () => {
    browser()
    const s = server()
    expect(await refreshReminder()).toBe(true)
    await turnOnReminder()
    const n = s.calls.length
    vi.stubGlobal('Notification', { permission: 'denied' })
    setReminderTime('11:00')
    await refreshReminder()
    expect(s.calls).toHaveLength(n)
  })
})

describe('service worker', () => {
  interface Shown { title: string; options: NotificationOptions & { data: { url: string } } }
  /** 假的 service worker 環境,回傳觸發事件的方法 */
  async function worker(windows: { url: string; visibilityState?: string }[] = []) {
    const listeners = new Map<string, (e: unknown) => void>()
    const shown: Shown[] = []
    const opened: string[] = []
    const badge: number[] = []
    const wins = windows.map((w) => ({
      visibilityState: 'hidden', ...w, focus: async () => { opened.push(`focus ${w.url}`) }, navigate: async (url: string) => { opened.push(`navigate ${url}`) },
    }))
    vi.stubGlobal('self', {
      addEventListener: (type: string, fn: (e: unknown) => void) => { listeners.set(type, fn) },
      registration: { showNotification: async (title: string, options: Shown['options']) => { shown.push({ title, options }) } },
      clients: { matchAll: async () => wins, openWindow: async (url: string) => { opened.push(`open ${url}`) } },
      navigator: { setAppBadge: async (n: number) => { badge.push(n) } },
    })
    vi.resetModules()
    // 重新載入的模組有自己的資料庫連線,資料是同一份
    await import('../src/sw/reminder')
    const fire = async (type: string, extra: object = {}) => {
      let done: Promise<unknown> = Promise.resolve()
      listeners.get(type)!({ ...extra, waitUntil: (p: Promise<unknown>) => { done = p } })
      await done
    }
    return { shown, opened, badge, push: () => fire('push'), click: (url: string) => fire('notificationclick', { notification: { data: { url }, close: () => {} } }) }
  }
  const dueCard = () => addCard('d', { state: State.Review, due: Date.now() - 1000 })

  it('收到推播:照這台的資料算張數,圖示上的數字一起更新;正在用 App 就不出聲', async () => {
    await addDeck('d'); await dueCard(); await dueCard()
    const sw = await worker()
    await sw.push()
    expect(sw.shown).toMatchObject([{ title: '今天還有 2 張', options: { silent: false, tag: 'daily-reminder', data: { url: '/review/all' } } }])
    expect(sw.badge).toEqual([2])
    const watching = await worker([{ url: 'https://x/', visibilityState: 'visible' }])
    await watching.push()
    expect(watching.shown[0].options.silent).toBe(true)
  })

  it('有開同步就先拉別台的進度:在電腦背完了,手機不會說還有', async () => {
    await addDeck('d')
    const id = await dueCard()
    await db.meta.put({ key: 'sync_space', value: 'aaaa-bbbb-cccc' })
    const card = await db.cards.get(id)
    const remote = { ...card!, due: Date.now() + 9 * DAY, updated_at: Date.now() + 1000 } as Partial<Local<CardRecord>>
    delete remote.dirty
    const log = { id: 'remote', card_id: id, rating: 3, state: 2, due: 1, stability: 1, difficulty: 1, elapsed_days: 1, last_elapsed_days: 1, scheduled_days: 1, reviewed_at: Date.now() - 5000 }
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ decks: [], notes: [], cards: [remote], review_logs: [log], settings: [], seq: 5 })))
    const sw = await worker()
    await sw.push()
    expect(sw.shown).toMatchObject([{ title: '今天完成了', options: { silent: true, data: { url: '/' } } }])
    expect(sw.badge).toEqual([0])
  })

  it('同步一直沒回應:等 8 秒就用這台的資料;資料庫也讀不到就說個大概。一定會跳通知', async () => {
    await addDeck('d'); await dueCard()
    await db.meta.put({ key: 'sync_space', value: 'aaaa-bbbb-cccc' })
    let syncing = () => {}
    const started = new Promise<void>((resolve) => { syncing = resolve })
    vi.stubGlobal('fetch', () => { syncing(); return new Promise(() => {}) })
    const sw = await worker()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const done = sw.push()
    await started
    await vi.advanceTimersByTimeAsync(7900)
    expect(sw.shown).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    await done
    expect(sw.shown[0].title).toBe('今天還有 1 張')
    vi.useRealTimers()

    const { db: swDb } = await import('../src/db/db')
    vi.spyOn(swDb.decks, 'filter').mockImplementation(() => { throw new Error('blocked') })
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline') })
    await sw.push()
    expect(sw.shown[1].title).toBe(PLAIN_NOTE.title)
    vi.restoreAllMocks()
  })

  it('點通知:沒開就打開複習;停在首頁就帶過去;正在做別的只切過去,不換掉畫面', async () => {
    const closed = await worker()
    await closed.click('/review/all')
    expect(closed.opened).toEqual(['open /review/all'])
    const home = await worker([{ url: 'https://x/' }])
    await home.click('/review/all')
    expect(home.opened).toEqual(['focus https://x/', 'navigate /review/all'])
    const editing = await worker([{ url: 'https://x/deck/1' }])
    await editing.click('/review/all')
    expect(editing.opened).toEqual(['focus https://x/deck/1'])
    const done = await worker([{ url: 'https://x/' }])
    await done.click('/')
    expect(done.opened).toEqual(['focus https://x/'])
  })
})

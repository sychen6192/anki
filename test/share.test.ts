import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  ShareNotFoundError, ShareTooLargeError, createShare, fetchShare, isInAppBrowser, isStandaloneApp, isTouchDevice, normalizeSharedRows,
  cannotInstallApp, parseShareCode, revokeShare, shareUrlFor, storageSeparateFromApp,
} from '../src/lib/share'

afterEach(() => vi.unstubAllGlobals())

describe('parseShareCode', () => {
  it.each([
    ['https://anki-pwa.someone.workers.dev/import?share=7zpwkhwk', '7zpwkhwk'],
    ['  https://x.dev/import?foo=1&share=AbCd2345  ', 'abcd2345'],
    ['/import?share=7zpwkhwk', '7zpwkhwk'],
    ['?share=7zpwkhwk', '7zpwkhwk'],
    ['7zpwkhwk', '7zpwkhwk'],
    ['朋友傳來:https://x.dev/import?share=k2m3n4p5 快來背', 'k2m3n4p5'],
  ])('%s → %s', (input, code) => {
    expect(parseShareCode(input)).toBe(code)
  })

  it.each(['', '   ', 'https://x.dev/import', 'hello world', 'abc', '這不是連結'])('認不出來:%s', (input) => {
    expect(parseShareCode(input)).toBeNull()
  })

  it('shareUrlFor 組出來的網址能被解析回同一個碼', () => {
    expect(parseShareCode(shareUrlFor('https://a.dev', 'q7w8e9r2'))).toBe('q7w8e9r2')
  })
})

describe('normalizeSharedRows', () => {
  it('修剪空白、缺欄補空字串、丟掉缺單字或意思的列與壞資料', () => {
    expect(normalizeSharedRows([
      { expression: ' 犬 ', reading: 'いぬ ', meaning: ' 狗', accent: '2' },
      { expression: '猫', meaning: '貓' },
      { expression: '', meaning: '空' },
      { expression: '鳥', meaning: '   ' },
      null, 'text', 42,
      { expression: 5, meaning: '數字單字' },
    ])).toEqual([
      { expression: '犬', reading: 'いぬ', meaning: '狗', accent: '2', example: '' },
      { expression: '猫', reading: '', meaning: '貓', accent: '', example: '' },
    ])
  })

  it('例句帶得過來;不是文字的當成沒有', () => {
    expect(normalizeSharedRows([
      { expression: '犬', meaning: '狗', example: ' 犬が走る。\n\n狗在跑。 ' }, { expression: '猫', meaning: '貓', example: 3 },
    ]).map((r) => r.example)).toEqual(['犬が走る。\n狗在跑。', ''])
  })

  it('不是陣列回空陣列', () => {
    expect(normalizeSharedRows(undefined)).toEqual([])
    expect(normalizeSharedRows({ rows: [] })).toEqual([])
  })
})

describe('createShare', () => {
  const rows = [{ expression: '犬', reading: 'いぬ', meaning: '狗', accent: '', example: '犬が走る。' }]

  it('gzip 上傳,帶 x-body-gzip,內容解壓回原本的 JSON', async () => {
    let seen: { url: string; method?: string; headers: Record<string, string>; json: unknown } | null = null
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      const headers = init!.headers as Record<string, string>
      const text = await new Response(
        (init!.body as Blob).stream().pipeThrough(new DecompressionStream('gzip')),
      ).text()
      seen = { url: String(url), method: init!.method, headers, json: JSON.parse(text) }
      return new Response(JSON.stringify({ code: 'abcd2345', token: 'secret' }))
    }) as typeof fetch
    expect(await createShare('日文', rows, fetchFn)).toEqual({ code: 'abcd2345', token: 'secret' })
    expect(seen!.url).toBe('/api/share')
    expect(seen!.method).toBe('POST')
    expect(seen!.headers['x-body-gzip']).toBe('1')
    expect(seen!.json).toEqual({ name: '日文', rows })
  })

  it('沒有例句的字不送空的欄位(大牌組差好幾十 KB)', async () => {
    vi.stubGlobal('CompressionStream', undefined)
    let body = ''
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      body = init!.body as string
      return new Response(JSON.stringify({ code: 'plain234' }))
    }) as typeof fetch
    await createShare('日文', [{ ...rows[0], example: '' }, rows[0]], fetchFn)
    expect(JSON.parse(body).rows).toEqual([{ expression: '犬', reading: 'いぬ', meaning: '狗', accent: '' }, rows[0]])
  })

  it('瀏覽器沒有 CompressionStream 時送未壓縮的 JSON,不帶 x-body-gzip', async () => {
    vi.stubGlobal('CompressionStream', undefined)
    let seen: { headers: Record<string, string>; body: unknown } | null = null
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      seen = { headers: init!.headers as Record<string, string>, body: init!.body }
      return new Response(JSON.stringify({ code: 'plain234' }))
    }) as typeof fetch
    // 還沒更新的伺服器沒有 token
    expect(await createShare('日文', rows, fetchFn)).toEqual({ code: 'plain234', token: '' })
    expect(seen!.headers['x-body-gzip']).toBeUndefined()
    expect(JSON.parse(seen!.body as string)).toEqual({ name: '日文', rows })
  })

  it('伺服器錯誤或沒回分享碼都丟出錯誤', async () => {
    const err = (async () => new Response('x', { status: 500 })) as typeof fetch
    await expect(createShare('A', rows, err)).rejects.toThrow('伺服器暫時有問題')
    await expect(createShare('A', rows, err)).rejects.not.toThrow('HTTP')
    const noCode = (async () => new Response('{}')) as typeof fetch
    await expect(createShare('A', rows, noCode)).rejects.toThrow('分享碼')
  })

  it('太大、太頻繁:講人話', async () => {
    const reply = (status: number, error: string) =>
      (async () => new Response(JSON.stringify({ error }), { status })) as typeof fetch
    await expect(createShare('A', rows, reply(400, 'payload too large'))).rejects.toThrow('太大')
    await expect(createShare('A', rows, reply(400, 'rows must be 1..5000'))).rejects.toThrow('太大')
    await expect(createShare('A', rows, reply(429, 'too many requests'))).rejects.toThrow('太頻繁')
    await expect(createShare('A', rows, reply(429, 'daily limit'))).rejects.toThrow('明天再試')
    await expect(createShare('A', rows, reply(400, 'name is required'))).rejects.toThrow('代碼 400')
  })

  it('只有「太大」是 ShareTooLargeError(重試也沒用),伺服器一時出錯不是', async () => {
    const reply = (status: number, error: string) =>
      (async () => new Response(JSON.stringify({ error }), { status })) as typeof fetch
    await expect(createShare('A', rows, reply(400, 'payload too large'))).rejects.toBeInstanceOf(ShareTooLargeError)
    const err = await createShare('A', rows, reply(502, '')).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ShareTooLargeError)
  })
})

describe('revokeShare', () => {
  it('帶著憑證 DELETE;失敗時講人話', async () => {
    let seen: { url: string; init?: RequestInit } | null = null
    const ok = (async (url: unknown, init?: RequestInit) => {
      seen = { url: String(url), init }
      return new Response('{"ok":true}')
    }) as typeof fetch
    await revokeShare('abcd2345', 'secret', ok)
    expect(seen!.url).toBe('/api/share/abcd2345')
    expect(seen!.init).toMatchObject({ method: 'DELETE', headers: { 'x-share-token': 'secret' } })
    const status = (n: number) => (async () => new Response('', { status: n })) as typeof fetch
    await expect(revokeShare('x', 'y', status(403))).rejects.toThrow('到期後會自動失效')
    await expect(revokeShare('x', 'y', status(429))).rejects.toThrow('太頻繁')
    await expect(revokeShare('x', 'y', status(502))).rejects.toThrow('稍後再試')
  })
})

describe('fetchShare', () => {
  it('回傳清理過的內容;名稱空白時給預設名', async () => {
    const fetchFn = (async (url: unknown) => {
      expect(String(url)).toBe('/api/share/abcd2345')
      return new Response(JSON.stringify({ name: '  ', rows: [{ expression: '犬 ', meaning: '狗' }, { expression: '' }] }))
    }) as typeof fetch
    expect(await fetchShare('abcd2345', fetchFn)).toEqual({
      name: '分享的牌組', rows: [{ expression: '犬', reading: '', meaning: '狗', accent: '', example: '' }],
    })
  })

  it('錯誤都講人話,不秀狀態碼', async () => {
    const status = (n: number) => (async () => new Response('', { status: n })) as typeof fetch
    await expect(fetchShare('x', status(404))).rejects.toThrow('找不到這個分享')
    await expect(fetchShare('x', status(503))).rejects.toThrow('伺服器暫時有問題')
    await expect(fetchShare('x', status(400))).rejects.toThrow('讀不到這個分享')
    await expect(fetchShare('x', status(503))).rejects.not.toThrow('503')
  })

  it('只有 404 是 ShareNotFoundError(重試也沒用),暫時性錯誤不是', async () => {
    await expect(fetchShare('x', (async () => new Response('', { status: 404 })) as typeof fetch)).rejects.toBeInstanceOf(ShareNotFoundError)
    const err = await fetchShare('x', (async () => new Response('', { status: 503 })) as typeof fetch).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ShareNotFoundError)
  })
})

describe('storageSeparateFromApp', () => {
  const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'
  const IPAD_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15'
  const LINE_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0 Mobile Safari/537.36 Line/14.12.0'
  const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36'
  const MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36'

  const KAKAO_WEBVIEW = 'Mozilla/5.0 (Linux; Android 14; SM-S918N Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0 Mobile Safari/537.36;KAKAOTALK 2410330'
  const MAC_EDGE = MAC_CHROME + ' Edg/128.0'
  const MAC_FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:130.0) Gecko/20100101 Firefox/130.0'
  const IOS_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0 Mobile/15E148 Safari/604.1'
  const IOS_INSTAGRAM = IPHONE_SAFARI.replace(' Safari/604.1', ' Instagram 350.0.0.0')
  // Threads、TikTok 等 App 的 iOS 內建瀏覽器(WKWebView)沒有 "Safari/" 字樣,也不一定帶自家名字
  const IOS_THREADS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Barcelona 350.0.0.0'
  const IOS_GENERIC_WEBVIEW = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  const LINUX_FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0'
  const WINDOWS_FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0'
  const ANDROID_FIREFOX = 'Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0'
  // Android 版 Firefox 開「電腦版網站」(平板預設開)時送的 UA,和 Linux 桌機一模一樣
  const ANDROID_FIREFOX_DESKTOP_SITE = LINUX_FIREFOX
  // iPad 上 App 的內建瀏覽器常用電腦版 UA:Macintosh、沒有 Safari/
  const IPAD_WEBVIEW = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'

  it('iPhone(含 iOS 的 Chrome)、偽裝成 Mac 的 iPad、Mac Safari、App 內建瀏覽器:資料和 App 分開', () => {
    expect(storageSeparateFromApp(IOS_THREADS, 5)).toBe(true)
    expect(storageSeparateFromApp(IPHONE_SAFARI, 5)).toBe(true)
    expect(storageSeparateFromApp(IOS_CHROME, 5)).toBe(true)
    expect(storageSeparateFromApp(IPAD_DESKTOP_UA, 5)).toBe(true)
    expect(storageSeparateFromApp(IPAD_DESKTOP_UA, 0)).toBe(true) // 真的 Mac Safari:加入 Dock 的網頁 App 也分開存
    expect(storageSeparateFromApp(LINE_ANDROID, 5)).toBe(true)
    expect(storageSeparateFromApp(KAKAO_WEBVIEW, 5)).toBe(true)
  })

  it('Mac / Linux 的 Firefox 裝不了網頁 App:不教人加到主畫面,只說 App 在別的瀏覽器時怎麼辦', () => {
    for (const ua of [MAC_FIREFOX, LINUX_FIREFOX]) expect([storageSeparateFromApp(ua, 0), cannotInstallApp(ua)]).toEqual([false, true])
    expect(cannotInstallApp(LINUX_FIREFOX, false)).toBe(true) // 有觸控螢幕的 Linux 筆電,主要還是用滑鼠
    // Android 版 Firefox 開電腦版網站(X11 的 UA、觸控為主)、Windows 的 Firefox 都裝得了
    expect(cannotInstallApp(ANDROID_FIREFOX_DESKTOP_SITE, true)).toBe(false)
    for (const ua of [ANDROID_FIREFOX, WINDOWS_FIREFOX, MAC_CHROME, IPHONE_SAFARI, IPAD_DESKTOP_UA]) expect(cannotInstallApp(ua)).toBe(false)
  })

  it('Android Chrome / Firefox 與桌機的 Chrome / Edge、Windows Firefox:共用資料,不必提醒', () => {
    expect(storageSeparateFromApp(ANDROID_CHROME, 5)).toBe(false)
    expect(storageSeparateFromApp(ANDROID_FIREFOX, 5)).toBe(false)
    expect(storageSeparateFromApp(MAC_CHROME, 0)).toBe(false)
    expect(storageSeparateFromApp(MAC_EDGE, 0)).toBe(false)
    expect(storageSeparateFromApp(WINDOWS_FIREFOX, 0)).toBe(false)
  })

  it('isInAppBrowser:iPad 上用電腦版 UA 的內建瀏覽器靠觸控點認出來,真的 Mac 與 iPad Safari 不算', () => {
    expect(isInAppBrowser(IPAD_WEBVIEW, 5)).toBe(true)
    expect(isInAppBrowser(IPAD_WEBVIEW, 0)).toBe(false)
    expect(isInAppBrowser(IPAD_DESKTOP_UA, 5)).toBe(false)
    expect(storageSeparateFromApp(IPAD_WEBVIEW, 5)).toBe(true)
  })

  it('isInAppBrowser:認得各家內建瀏覽器與 Android WebView,一般瀏覽器不算', () => {
    for (const ua of [LINE_ANDROID, KAKAO_WEBVIEW, IOS_INSTAGRAM, IOS_THREADS, IOS_GENERIC_WEBVIEW, IPHONE_SAFARI + ' [FBAN/FBIOS;FBAV/480.0]', ANDROID_CHROME + ' MicroMessenger/8.0']) {
      expect(isInAppBrowser(ua)).toBe(true)
    }
    for (const ua of [IPHONE_SAFARI, IOS_CHROME, ANDROID_CHROME, ANDROID_FIREFOX, MAC_CHROME, MAC_FIREFOX, IPAD_DESKTOP_UA]) {
      expect(isInAppBrowser(ua)).toBe(false)
    }
  })
})

describe('isStandaloneApp / isTouchDevice', () => {
  const media = (matching: string[]) => (q: string) => ({ matches: matching.includes(q), media: q })

  it('display-mode: standalone 或 iOS 的 navigator.standalone 都算從主畫面打開', () => {
    vi.stubGlobal('matchMedia', media(['(display-mode: standalone)']))
    vi.stubGlobal('navigator', {})
    expect(isStandaloneApp()).toBe(true)
    vi.stubGlobal('matchMedia', media([]))
    vi.stubGlobal('navigator', { standalone: true })
    expect(isStandaloneApp()).toBe(true)
    vi.stubGlobal('navigator', { standalone: false })
    expect(isStandaloneApp()).toBe(false)
  })

  it('hover: none 才算觸控裝置;沒有 matchMedia 的環境回 false', () => {
    vi.stubGlobal('matchMedia', media(['(hover: none)']))
    expect(isTouchDevice()).toBe(true)
    vi.stubGlobal('matchMedia', media([]))
    expect(isTouchDevice()).toBe(false)
    vi.stubGlobal('matchMedia', undefined)
    expect(isTouchDevice()).toBe(false)
  })
})

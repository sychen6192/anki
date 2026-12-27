import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lacksJapaneseVoice, speak } from '../src/lib/speak'

interface FakeVoice { lang: string; name: string; localService: boolean }
interface FakeUtterance { text: string; lang: string; voice?: FakeVoice; onerror?: (e: { error: string }) => void }

let voices: FakeVoice[] = []
let spoken: FakeUtterance[] = []
let online = true
const last = () => spoken[spoken.length - 1]
const voice = (lang: string, name = lang, localService = true): FakeVoice => ({ lang, name, localService })

beforeEach(() => {
  voices = []
  spoken = []
  online = true
  const speechSynthesis = { getVoices: () => voices, cancel: vi.fn(), speak: (u: FakeUtterance) => { spoken.push(u) } }
  vi.stubGlobal('window', { speechSynthesis })
  vi.stubGlobal('navigator', { get onLine() { return online } })
  vi.stubGlobal('SpeechSynthesisUtterance', class { lang = ''; constructor(public text: string) {} })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('挑哪一個語音', () => {
  it('各家的語言代碼都認得;爪哇語不是日文', () => {
    for (const lang of ['ja-JP', 'ja_JP', 'ja', 'jpn-JPN', 'JA-jp']) {
      voices = [voice('zh-TW'), voice(lang)]
      speak('たべる')
      expect(last().voice?.lang).toBe(lang)
    }
    voices = [voice('jav-IDN'), voice('zh-TW')]
    speak('たべる')
    expect(last().voice).toBeUndefined()
  })

  it('比較自然的優先', () => {
    voices = [voice('ja-JP', 'Otoya'), voice('ja-JP', 'Kyoko (Enhanced)')]
    speak('たべる')
    expect(last().voice?.name).toBe('Kyoko (Enhanced)')
  })

  it('沒有網路時用裝在這台的,線上的唸不出來', () => {
    voices = [voice('ja-JP', 'Google 日本語', false), voice('ja-JP', 'Haruka')]
    speak('たべる')
    expect(last().voice?.name).toBe('Google 日本語')
    online = false
    speak('たべる')
    expect(last().voice?.name).toBe('Haruka')
    // 只有線上的:照樣試,瀏覽器會回報網路錯誤
    voices = [voice('ja-JP', 'Google 日本語', false)]
    speak('たべる')
    expect(last().voice?.name).toBe('Google 日本語')
  })
})

describe('唸不出來要說原因', () => {
  const problems = (error?: string, after: FakeVoice[] = voices) => {
    const told: string[] = []
    speak('たべる', (m) => told.push(m))
    voices = after
    if (error !== undefined) last().onerror?.({ error })
    return told
  }

  it('有語音但沒有日文:馬上說,只說一次', () => {
    voices = [voice('zh-TW'), voice('en-US')]
    expect(lacksJapaneseVoice()).toMatch(/沒有日文語音/)
    expect(problems('synthesis-failed')).toEqual([expect.stringMatching(/沒有日文語音/)])
    expect(problems('language-unavailable')).toHaveLength(1)
  })

  it('一個語音都沒有:等瀏覽器回報失敗才說(清單可能只是還沒讀到)', () => {
    expect(lacksJapaneseVoice()).toBeNull()
    expect(problems()).toEqual([])
    expect(problems('synthesis-failed')).toEqual([expect.stringMatching(/沒有日文語音/)])
  })

  it('線上的語音斷網、一時失敗,說的不一樣', () => {
    voices = [voice('ja-JP', 'Google 日本語', false)]
    expect(lacksJapaneseVoice()).toBeNull()
    expect(problems('network')).toEqual([expect.stringMatching(/連網路/)])
    expect(problems('synthesis-failed')).toEqual([expect.stringMatching(/再按一次/)])
  })

  it('唸得出來、被下一次打斷、瀏覽器擋下自動播放都不說', () => {
    voices = [voice('ja-JP')]
    for (const e of [undefined, 'interrupted', 'canceled', 'not-allowed']) expect(problems(e)).toEqual([])
  })

  it('不支援語音、沒有字可以唸:什麼都不做', () => {
    speak('  ', () => { throw new Error('不該說') })
    expect(spoken).toEqual([])
    vi.stubGlobal('window', {})
    speak('たべる', () => { throw new Error('不該說') })
    expect(lacksJapaneseVoice()).toBeNull()
  })
})

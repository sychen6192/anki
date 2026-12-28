// 日文發音:用瀏覽器內建 Web Speech API(speechSynthesis)。
// 免後端、免費、可離線 —— 在 Apple 裝置上用的就是系統日語語音(Kyoko/加強版),
// 聽起來與 iOS 翻譯一致;其他平台用該裝置最好的日語語音。

import { readLocal, writeLocal } from './localStore'

export function isSpeechSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
}

/** 語言代碼的寫法各家不同:ja-JP、ja_JP(Android)、jpn-JPN。不能只看開頭兩個字母,爪哇語是 jav */
const japaneseVoices = (): SpeechSynthesisVoice[] =>
  window.speechSynthesis.getVoices().filter((v) => /^(ja|jpn)([-_]|$)/i.test(v.lang))

// 挑一個日語語音;getVoices() 可能非同步載入(首次為空),此時回 null,
// 交給 utterance.lang = 'ja-JP' 讓瀏覽器自行配對日語語音。
function pickJaVoice(): SpeechSynthesisVoice | null {
  const ja = japaneseVoices()
  // 沒有網路:先挑裝在這台的。線上的語音(Chrome 的「Google 日本語」)這時候唸不出來
  const local = navigator.onLine === false ? ja.filter((v) => v.localService) : []
  const usable = local.length > 0 ? local : ja
  return usable.find((v) => /kyoko|siri|enhanced|premium|neural/i.test(v.name)) ?? usable[0] ?? null
}

const NO_VOICE = '這台裝置沒有日文語音。怎麼加，看「設定」裡的使用說明'
const NEEDS_NETWORK = '這台裝置的日文語音要連網路才唸得出來'
const FAILED = '沒有唸出來，再按一次試試'

/** 有語音、但沒有一個是日文的。語音清單還沒讀到(空的)不算 */
export const lacksJapaneseVoice = (): string | null =>
  isSpeechSupported() && window.speechSynthesis.getVoices().length > 0 && japaneseVoices().length === 0 ? NO_VOICE : null

function problemText(error: string): string | null {
  // 被下一次發音打斷、還沒點過畫面不准自動播放:不是唸不出來
  if (error === 'interrupted' || error === 'canceled' || error === 'not-allowed') return null
  if (error === 'network') return NEEDS_NETWORK
  return japaneseVoices().length === 0 ? NO_VOICE : FAILED
}

// Chrome 會回收沒人拿著的 utterance,之後的事件就收不到:留著最後一個
let latest: SpeechSynthesisUtterance | null = null

/**
 * 唸出日文文字。呼叫端請傳「読音優先,沒有才傳漢字」以求發音準確。
 * 唸不出來時用 onProblem 說原因(最多一次):不說的話,按了沒聲音看起來就是壞掉
 */
export function speak(text: string, onProblem?: (message: string) => void): void {
  if (!isSpeechSupported() || text.trim() === '') return
  const synth = window.speechSynthesis
  synth.cancel() // 中斷前一段,避免疊唸
  const u = new SpeechSynthesisUtterance(text)
  u.lang = 'ja-JP'
  const voice = pickJaVoice()
  if (voice) u.voice = voice
  u.rate = 0.95
  let told = false
  const tell = (message: string | null) => {
    if (message === null || told) return
    told = true
    onProblem?.(message)
  }
  u.onerror = (e) => tell(problemText(e.error))
  latest = u
  synth.speak(latest)
  // 沒有日文語音時,有些瀏覽器拿中文的聲音來唸(假名就沒聲音)、也不報錯
  tell(lacksJapaneseVoice())
}

// 「翻面自動唸讀音」開關:設定頁與複習畫面共用。存在這台裝置(不同步)
const AUTO_SPEAK_KEY = 'auto-speak'

export const readAutoSpeak = (): boolean => readLocal(AUTO_SPEAK_KEY) === '1'
export const writeAutoSpeak = (on: boolean): void => writeLocal(AUTO_SPEAK_KEY, on ? '1' : '0')

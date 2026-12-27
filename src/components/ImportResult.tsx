import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import type { ImportSummary } from '../db/importRows'
import { annotatedText } from '../lib/accent'
import { scrollBehavior } from '../lib/motion'
import { CheckIcon, ChevronRightIcon } from './icons'

export interface Summary extends ImportSummary { otherSkipped: number }

/** 一次匯入的結果:摘要 + 匯進哪副牌組(給「開始複習/查看牌組」的連結用) */
export interface ImportResult { summary: Summary; deckId: string }

/** 匯入要查重音,可能好幾秒:按鈕上講清楚在等什麼。窄螢幕換行時括號那段整段換到下一行,不斷在「重音」中間 */
// 外面要包一層:.btn 是 flex,不包的話兩段字各自是一個 flex 子元素,排成一列不會換行
export const IMPORTING_LABEL = <span>匯入中…<span className="nowrap">（要查重音，稍等一下）</span></span>

/**
 * 摘要的標題:主句 + 灰字的補充子句;讀螢幕唸的是接起來的同一句(summaryText)。
 * 一個新字都沒有時不說「匯入 0 個字」(配上綠色勾勾像是成功了),直接講都已經有了
 */
function summaryTitle(s: Summary): { main: string; subs: string[] } {
  const nothingNew = s.imported === 0 && s.skipped.length > 0
  // 沒有新的字、但接上了進度(第二次才帶著 Anki 的進度來)、或補了例句(範本後來加了例句):主句講做了什麼,不是「沒有新的字」
  if (nothingNew && s.progress > 0) return { main: `接上 ${s.progress} 個字的 Anki 進度`, subs: ['，沒有新的字'] }
  if (nothingNew && s.examples > 0) return { main: `補上 ${s.examples} 個字的例句`, subs: ['，沒有新的字'] }
  const subs = [
    nothingNew ? `，${s.skipped.length} 個都已經在牌組裡了` : s.skipped.length > 0 ? `，${s.skipped.length} 個已經有了，跳過` : '',
    s.otherSkipped > 0 ? `，略過其他筆記類型的 ${s.otherSkipped} 個` : '',
  ].filter((t) => t !== '')
  return { main: nothingNew ? '沒有新的字' : `匯入 ${s.imported} 個字`, subs }
}
export const summaryText = (s: Summary) => { const { main, subs } = summaryTitle(s); return main + subs.join('') }

/**
 * 匯入結果:CSV/apkg 顯示在表單下方,範本的在面板裡,分享的在分享卡片裡,共用同一個樣子。
 * 不放 role=status:剛插進頁面的播報區 iOS VoiceOver 常常不唸,改由頁面上一直都在的那一塊唸(見 useAnnouncer)。
 * focusLink:用鍵盤按的「匯入」換成了這塊結果,焦點接到「開始複習」上,不讓它掉到頁首
 */
export function SummaryView({ result, reveal = true, focusLink = false }: { result: ImportResult; reveal?: boolean; focusLink?: boolean }) {
  const { summary, deckId } = result
  const ref = useRef<HTMLDivElement | null>(null)
  // 手機螢幕短,結果常常出現在分頁列後面:捲進畫面。匯入跑完時使用者已經在填下一批(reveal 是 false)就不捲,
  // 不把頁面從正在打字的地方拉走。看 summary 不看 result:result 是每次重繪時現組的
  useEffect(() => {
    if (reveal) ref.current?.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() })
    if (focusLink) ref.current?.querySelector<HTMLElement>('.btn-row a')?.focus({ preventScroll: true })
  }, [summary, reveal, focusLink])
  const { main, subs } = summaryTitle(summary)
  const nothing = summary.imported + summary.examples + summary.progress === 0
  return (
    <div className="summary" ref={ref}>
      {/* 整句包在同一個 span 裡:.summary-title 是 flex,分成好幾個子元素的話「，」前面多一段間距,窄螢幕還會被換到行首 */}
      <p className={`summary-title${nothing ? ' none' : ''}`}>
        {!nothing && <CheckIcon size={18} />}
        <span>{main}{subs.map((t) => <span className="summary-sub" key={t}>{t}</span>)}</span>
      </p>
      {summary.annotateSkipped
        ? <p className="hint">沒連上字典，重音先空著；之後在牌組頁的「⋯」→「自動標註重音」補。</p>
        : summary.annotated + summary.missed > 0 && (
          <p className="hint">{annotatedText(summary.annotated, summary.missed)}</p>
        )}
      {summary.imported > 0 && summary.progress > 0 && <p className="hint">接上了 {summary.progress} 個字的 Anki 進度，照原本的日子複習。</p>}
      {summary.paused > 0 && <p className="hint">{summary.paused} 個字在 Anki 是暫停的，在這裡也先不學；想學的時候，牌組頁的「先不學」可以恢復。</p>}
      {summary.imported + summary.progress > 0 && summary.examples > 0 && <p className="hint">也幫 {summary.examples} 個原本就有的字補上例句。</p>}
      {summary.skipped.length > 0 && (
        <details className="summary-skipped">
          {/* Safari 的 summary 不一定吃 display: flex:箭頭和字包在裡面那層排 */}
          <summary><span className="summary-toggle"><ChevronRightIcon size={14} />看跳過了哪些</span></summary>
          {/* 只列前 10 筆:整副重匯時全列出來會生出上千個節點 */}
          <ul>{summary.skipped.slice(0, 10).map((r, i) => (
            <li key={i}><span lang="ja">{r.expression}{r.reading && `（${r.reading}）`}</span> — {r.meaning}</li>
          ))}</ul>
          {summary.skipped.length > 10 && (
            <p className="hint">…還有 {summary.skipped.length - 10} 個沒列出</p>
          )}
        </details>
      )}
      <div className="btn-row">
        {/* 取代這一頁:背完按「結束複習」回到匯入之前的地方(首頁、牌組頁),不是回來看已經匯入過的表單 */}
        <Link to={`/review/${deckId}`} replace className="btn">開始複習</Link>
        <Link to={`/deck/${deckId}`} className="btn secondary">查看牌組</Link>
      </div>
    </div>
  )
}

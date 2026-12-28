import { Component, type ErrorInfo, type ReactNode } from 'react'
import { APP_VERSION, reportMail, SUPPORT_EMAIL } from '../lib/about'
import { reportProblem } from '../lib/errorReport'
import { StorageBlockedError } from '../lib/storage'

interface Props {
  children: ReactNode
  /** 這個值變了(換頁)就收掉錯誤畫面重來。不用 key:用 key 的話每次換網址整棵子樹都重建,頁面自己的狀態也跟著不見 */
  resetKey?: string
}
interface State { error: Error | null; reported: boolean }

/**
 * 最後一道防線:任何 render 期例外(例如匯入或還原塞進形狀不對的資料)
 * 都不該讓整個 app 變成白畫面。至少要讓使用者看得到錯誤並能重新載入。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, reported: false }
  // 錯誤畫面一掛上去就把焦點移到標題:不然焦點留在 body,讀螢幕什麼都不唸,不知道頁面壞了。
  // 不在 componentDidUpdate 比對前後狀態:換頁時出錯會先被 resetKey 清掉再錯一次,比對會漏掉(焦點留在 body)
  private focusHeading = (el: HTMLHeadingElement | null) => { el?.focus() }

  static getDerivedStateFromError(error: Error): State {
    return { error, reported: false }
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error !== null && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('未預期的錯誤', error, info.componentStack)
    this.setState({ reported: reportProblem(error, 'crash', info.componentStack ?? '') })
  }

  render() {
    if (!this.state.error) return this.props.children
    // 資料庫打不開時,「資料還在」不一定是真的,重新載入也沒用:講原因和辦法
    if (this.state.error instanceof StorageBlockedError) {
      return (
        <div className="crash">
          <h1 ref={this.focusHeading} tabIndex={-1}>這個瀏覽器不讓字卡存資料</h1>
          <p className="hint">字卡的牌組和進度存在瀏覽器裡，現在讀不到也存不進去。先重新載入試試；還是一樣的話，常見的原因：</p>
          <ul className="crash-causes">
            <li>瀏覽器封鎖了 cookie 或網站資料：在瀏覽器設定裡允許這個網站</li>
            <li>用的是不能存資料的隱私瀏覽視窗：換成一般視窗</li>
            <li>裝置的空間滿了：清出一點空間</li>
          </ul>
          <div className="btn-stack">
            <button className="btn" onClick={() => window.location.reload()}>重新載入</button>
          </div>
          <pre className="crash-detail">{this.state.error.message}</pre>
        </div>
      )
    }
    return (
      <div className="crash">
        <h1 ref={this.focusHeading} tabIndex={-1}>出了點問題</h1>
        <p className="hint">你的資料還在本機，沒有遺失。重新載入通常就能繼續。{this.state.reported && '這個錯誤已經自動回報給我們了。'}</p>
        <div className="btn-stack">
          <button className="btn" onClick={() => window.location.reload()}>重新載入</button>
          <button className="btn secondary" onClick={() => { window.location.href = '/' }}>回牌組</button>
          {/* 牌組頁本身就壞掉時,從這裡去設定頁用「從備份還原」「清空這台並重新下載」 */}
          <button className="btn secondary" onClick={() => { window.location.href = '/settings' }}>前往設定</button>
          {/* 這時資料庫可能也讀不到:只附版本、瀏覽器和錯誤本身 */}
          {SUPPORT_EMAIL !== '' && (
            <a className="btn plain" href={reportMail([
              `版本：${APP_VERSION}`, `瀏覽器：${navigator.userAgent}`, `頁面：${window.location.pathname}`, `錯誤：${this.state.error.message}`,
            ].join('\n'))}>回報問題</a>
          )}
        </div>
        {/* 英文的錯誤訊息是給回報問題用的:放在按鈕後面,不擋在安撫的話和「重新載入」中間 */}
        <p className="hint crash-detail-label">錯誤內容（回報問題時可以附上）：</p>
        <pre className="crash-detail">{this.state.error.message}</pre>
      </div>
    )
  }
}

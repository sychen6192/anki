import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { PageHeader } from '../components/PageHeader'
import { MoreIcon, PlayIcon, PlusIcon, SearchIcon, UndoIcon } from '../components/icons'
import { SpeakerIcon } from '../components/SpeakerIcon'
import { LEECH_LAPSES } from '../db/queries'
import { cardsPerDayInAMonth } from '../lib/fsrs'
import { useInstall } from '../lib/install'
import { isStandaloneApp } from '../lib/share'
import { TRASH_DAYS } from '../../shared/limits'
import { REMINDER_IDLE_DAYS } from '../../shared/reminder'
import './guide.css'

/** 說明頁。一句能講完的不寫兩句,寫不出具體內容的句子直接刪。 */
export default function GuidePage() {
  return (
    <>
      <PageHeader title="使用說明" back={{ to: '/settings', label: '設定' }} />

      <section className="guide-card card">
        <h2>快速開始</h2>
        <ol className="guide-steps">
          <li>
            在「牌組」按右上的 <InlineIcon label="新增牌組或匯入"><PlusIcon size={15} /></InlineIcon>，
            <Link to="/import?mode=templates" className="inline-link">挑一份範本</Link>（還不會假名就從五十音開始）、匯入自己的單字表（Excel、CSV、Anki），或貼上朋友的分享連結
          </li>
          <li>回「牌組」按「開始複習」；好幾副牌組會一起複習，也可以按每副右邊的 <InlineIcon label="複習"><PlayIcon size={10} /></InlineIcon> 單獨複習那一副</li>
          <li>先想答案 → 點卡片或「顯示答案」翻面 → 照記得的程度評分</li>
        </ol>
      </section>

      <InstallCard />

      <section className="guide-card card">
        <h2>評分怎麼按</h2>
        <ul className="guide-rates">
          <li><span className="rate-chip rating-1">重來</span>完全想不起來</li>
          <li><span className="rate-chip rating-2">困難</span>想起來了，但很勉強</li>
          <li><span className="rate-chip rating-3">普通</span>想了一下，答對了</li>
          <li><span className="rate-chip rating-4">簡單</span>秒答</li>
        </ul>
        <p className="hint">
          按鈕上的小字是下次見到的間隔。按錯了按右上的 <InlineIcon label="復原上一步"><UndoIcon size={14} /></InlineIcon> 復原，可以連續退好幾步。
        </p>
      </section>

      <section className="guide-card card">
        <h2>每天背不完</h2>
        <p>
          新字越多，之後每天要複習的也越多：一直維持每天 10 個新字，一個月後一天大約要背 {cardsPerDayInAMonth(10)} 張。在牌組頁按右上的 <InlineIcon label="更多動作"><MoreIcon size={15} /></InlineIcon> →「牌組設定」，把「每天最多幾張新卡」調少；填 0 就先不出新字。
        </p>
        <p className="hint">幾天沒背、累積了一堆的時候也一樣：先不出新字，每天背一些，不用一次補完。</p>
      </section>

      <section className="guide-card card">
        <h2>不想再看到某個字</h2>
        <p>複習時按右上的 <InlineIcon label="更多動作"><MoreIcon size={15} /></InlineIcon>：</p>
        <ul className="guide-list">
          <li><b>已經會了</b>：早就會的字，之後不再出現</li>
          <li><b>先不學這個字</b>：不會自己回來，想學時到牌組頁的「先不學」恢復</li>
          <li><b>跳過</b>：只是這次先不看，等一下還會出現</li>
        </ul>
        <p className="hint">牌組頁按右上的 <InlineIcon label="更多動作"><MoreIcon size={14} /></InlineIcon> →「選取多個字」，可以一次處理很多字，也能恢復。</p>
      </section>

      <section className="guide-card card">
        <h2>找一個字</h2>
        <p>「牌組」右上的 <InlineIcon label="搜尋所有牌組"><SearchIcon size={14} /></InlineIcon> 會在所有牌組裡找，單字、讀音、意思和例句都算，打平假名也找得到片假名的字。沒加過的字，在那裡就能直接新增。</p>
      </section>

      <section className="guide-card card">
        <h2>一直忘的字</h2>
        <p>
          忘過 {LEECH_LAPSES} 次以上的字會列在<Link to="/stats" className="inline-link">統計頁</Link>的「常忘的字」。點進去補一句例句，或把意思改成自己好記的說法，通常比多背幾次有用。
        </p>
        <p className="hint">
          例句是日文一行、翻譯寫在下一行，複習翻面後出現在意思下面，按旁邊的 <InlineIcon label="播放例句"><SpeakerIcon size={14} /></InlineIcon> 會唸出來。範本裡的字都有例句。
        </p>
        <p className="hint">
          漢字後面加上 [讀音]，像 <span lang="ja" className="nowrap">毎日[まいにち]</span>，假名就標在字的上面。看得懂之後想自己唸，到<Link to="/settings" className="inline-link">設定</Link>把「例句的漢字標上假名」關掉。
        </p>
      </section>

      <section className="guide-card card">
        <h2>匯入自己的單字表</h2>
        <ul className="guide-list">
          <li><Link to="/import?mode=csv" className="inline-link">選 Excel（.xlsx）或 CSV 檔</Link>。用 Google 試算表、Numbers 的話，先匯出成 Excel</li>
          <li>一列一個字。第一列寫「單字、讀音、意思、重音、例句」，欄位就會自動對應；順序不拘，一定要有的只有單字和意思</li>
          <li>之後在表格裡加了新的字，同一個檔案再匯一次就好：已經有的會跳過，進度不變</li>
        </ul>
      </section>

      <section className="guide-card card">
        <h2>從 Anki 搬過來</h2>
        <ol className="guide-steps">
          <li>在電腦的 Anki 按「檔案」→「匯出」。所有牌組一起（.colpkg）一定帶著進度；只匯出一副（.apkg）的話，勾「包含排程資訊」</li>
          <li>把檔案傳到這台裝置，在<Link to="/import?mode=apkg" className="inline-link">匯入 Anki 牌組</Link>選它</li>
          <li>「接著 Anki 的進度背」打開，再按匯入。背過的字照原本的日子複習，不用從頭來</li>
        </ol>
        <p className="hint">圖片、音檔和以前的複習紀錄不會帶過來，統計從匯入那天開始算。</p>
      </section>

      <section className="guide-card card">
        <h2>喇叭按了沒聲音</h2>
        <p>發音用的是裝置內建的日文語音。先看音量和靜音，再看有沒有裝日文：</p>
        <ul className="guide-list">
          <li><b>iPhone、iPad、Mac</b>：本來就有，不用裝</li>
          <li><b>Android</b>：在系統設定搜尋「文字轉語音」，下載日文的語音資料</li>
          <li><b>Windows</b>：「設定」→「時間與語言」→「語音」，新增日文；或改用 Chrome、Edge，連著網路時有線上的日文語音</li>
        </ul>
      </section>

      <section className="guide-card card">
        <h2>字太小</h2>
        <p>到「設定」的「外觀」，把文字大小改成「大」或「特大」。每台裝置分開設定。</p>
      </section>

      <section className="guide-card card kbd-only">
        <h2>鍵盤快捷鍵</h2>
        <table className="kbd-table">
          <tbody>
            <tr><td><kbd>空白鍵</kbd> / <kbd>Enter</kbd></td><td>顯示答案；翻面後等於「普通」</td></tr>
            <tr><td><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd></td><td>評分</td></tr>
            <tr><td><kbd>E</kbd> / <kbd>S</kbd></td><td>編輯 / 跳過</td></tr>
            <tr><td><kbd>U</kbd></td><td>復原上一步</td></tr>
            <tr><td><kbd>K</kbd></td><td>已經會了</td></tr>
            <tr><td><kbd>Esc</kbd></td><td>結束複習</td></tr>
          </tbody>
        </table>
      </section>

      <section className="guide-card card">
        <h2>每天提醒</h2>
        <p>在「設定」打開「每天提醒我複習」、選一個時間，到時候會跳通知說今天還有幾張。已經背完的日子不會提醒。</p>
        <p className="hint">iPhone 和 iPad 要從主畫面打開的字卡才收得到。超過 {REMINDER_IDLE_DAYS} 天沒打開字卡就不再提醒，下次打開會自己接回來。</p>
      </section>

      <section className="guide-card card">
        <h2>同步與備份</h2>
        <p>設一組同步金鑰，手機和電腦的進度就會同步；沒設就只存在這台裝置。</p>
        <p className="hint">金鑰在「設定」→「同步金鑰」，不想留在雲端也可以在那裡刪除雲端資料。設定頁也可以下載完整備份，或在 {TRASH_DAYS} 天內復原刪掉的牌組。</p>
        <Link to="/settings" className="btn secondary guide-btn">前往設定</Link>
      </section>
    </>
  )
}

/** 裝到主畫面的方法。已經是裝好的 App 就不必看;瀏覽器能直接安裝時只放一顆按鈕 */
function InstallCard() {
  const install = useInstall()
  if (isStandaloneApp()) return null
  return (
    <section className="guide-card card">
      <h2>加到主畫面</h2>
      <p>從主畫面打開就像一般的 App：沒有網址列、離線也能背，資料也比較不會被瀏覽器清掉。</p>
      {install !== null ? (
        <button className="btn secondary guide-btn" onClick={() => void install()}>安裝到這台裝置</button>
      ) : (
        <ul className="guide-list">
          <li><b>iPhone、iPad</b>：Safari 的「分享」→「加入主畫面」（沒看到「分享」就先點「⋯」）</li>
          <li><b>Android</b>：Chrome 右上的「⋮」→「加到主畫面」</li>
          <li><b>電腦</b>：Chrome、Edge 按網址列右邊的安裝圖示；Mac 的 Safari 用「檔案」→「加入 Dock」</li>
        </ul>
      )}
      <p className="hint">iPhone 和 Mac 的 Safari：瀏覽器和裝好的 App 資料分開存。已經在瀏覽器裡背過的，先開啟同步，再到 App 裡輸入同一組金鑰。</p>
    </section>
  )
}

/**
 * 句子裡畫出來的按鈕。圖示本身是 aria-hidden,不給名字 VoiceOver 會念成「按右上的 ，」,
 * 所以用畫面上那顆按鈕自己的 aria-label,說明裡聽到的和到了那一頁聽到的一樣
 */
function InlineIcon({ label, children }: { label: string; children: ReactNode }) {
  return <span className="inline-icon" role="img" aria-label={label}>{children}</span>
}

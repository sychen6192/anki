import { useState } from 'react'
import { SHARE_DAYS, TRASH_DAYS } from '../../shared/limits'
import { REMINDER_IDLE_DAYS } from '../../shared/reminder'
import { Switch } from '../components/controls'
import { ExternalLink } from '../components/ExternalLink'
import { LegalContact, LegalPage } from '../components/LegalPage'
import { errorReportsOn, setErrorReports } from '../lib/errorReport'

/**
 * 隱私權政策。寫的是 App 實際的行為:改了會傳出去的東西、保留多久、刪除的方式,這一頁要一起改,
 * 並更新日期。App 商店也會連到這一頁(/privacy)
 */
export default function PrivacyPage() {
  const [reports, setReports] = useState(errorReportsOn)
  return (
    <LegalPage title="隱私權政策" updated="2026 年 12 月 27 日">
      <section className="guide-card card">
        <h2>重點</h2>
        <ul className="guide-list">
          <li>不用註冊，不會問你的姓名、email 或電話</li>
          <li>沒有廣告，也沒有第三方的追蹤或分析工具；不會出售你的資料</li>
          <li>沒開啟同步時，牌組和複習紀錄只存在你的裝置上</li>
          <li>開啟了同步，雲端的資料隨時可以自己刪掉</li>
          <li>App 出錯時會自動回報，不含你的單字，也可以關掉</li>
        </ul>
      </section>

      <section className="guide-card card">
        <h2>存在你裝置上的資料</h2>
        <p>牌組、單字、複習紀錄和設定存在這台裝置的瀏覽器（或主畫面的 App）裡，我們看不到。字卡不使用 cookie。</p>
        <p>清除瀏覽器的網站資料或移除 App，這些資料會跟著消失；在瀏覽器裡用、又很久沒打開時，有的瀏覽器也會自動清掉。想留著，請開啟同步或下載備份。</p>
      </section>

      <section className="guide-card card">
        <h2>開啟同步之後</h2>
        <p>同步要你自己打開。打開之後，這些資料會存到伺服器：</p>
        <ul className="guide-list">
          <li>牌組名稱，每個字的讀音、意思、重音和例句</li>
          <li>每張卡的排程，每次複習的時間和評分</li>
          <li>學習設定（目標保持率、排程參數）和同步金鑰</li>
        </ul>
        <p>它們用來讓你的裝置保持一致。另外只會算總數（有幾個人在用、一共複習幾次），用來估計伺服器夠不夠，不看是誰。伺服器靠同步金鑰分辨是哪一份資料，不知道你是誰；拿到金鑰的人就能看到、改掉裡面的內容，請不要給別人。</p>
        <p>傳送的過程有加密（HTTPS），存在伺服器上的內容則沒有再用你的金鑰加密，所以請不要在卡片裡寫密碼、證件號碼這類資料。</p>
      </section>

      <section className="guide-card card">
        <h2>分享牌組</h2>
        <p>按「分享牌組」會把牌組名稱和單字上傳，產生一個連結，不包含複習進度。拿到連結的人都能看到內容、匯入自己的 App。</p>
        <p>連結可以在分享牌組的畫面或「設定」裡收回；沒收回的，{SHARE_DAYS} 天後失效。別人已經匯入的那一份不會跟著消失。</p>
      </section>

      <section className="guide-card card">
        <h2>每天的提醒</h2>
        <p>打開「每天提醒我複習」之後，伺服器會存瀏覽器給這台裝置的推播位址、你選的時間和時區，還有下一次該提醒的時間。這些和你的同步金鑰、牌組沒有連在一起。</p>
        <p>時間到了，伺服器透過瀏覽器廠商（Google、Apple、Mozilla 或 Microsoft）的推播服務送一個空的訊號到你的裝置。通知裡的張數是裝置自己算的，推播服務看不到。</p>
        <p>關掉提醒就馬上刪除。移除 App，或超過 {REMINDER_IDLE_DAYS} 天沒打開字卡，也會自動刪除。</p>
      </section>

      <section className="guide-card card">
        <h2>查重音、唸讀音</h2>
        <p>匯入單字、新增卡片或自動標註重音時，單字和讀音會送到伺服器查字典，查完不會留下來。</p>
        <p>唸日文用的是裝置內建的語音。有些瀏覽器會把要唸的文字送到瀏覽器廠商的伺服器合成，那部分依該廠商的政策。</p>
      </section>

      <section className="guide-card card">
        <h2>App 出錯的時候</h2>
        <p>App 出錯時會自動告訴伺服器：哪一種錯誤、發生在程式的哪一行、在哪一頁、App 的版本和瀏覽器種類。我們靠這個知道要修什麼。</p>
        <p>單字、牌組名稱、複習紀錄和同步金鑰都不會送，也不會和你的同步資料連在一起。幾天後就會自動刪除。不想送的話在這裡關掉，每台裝置分開設定。</p>
        <label className="switch-line">
          <span>自動回報錯誤</span>
          <Switch label="自動回報錯誤" checked={reports} onChange={(on) => { setErrorReports(on); setReports(on) }} />
        </label>
      </section>

      <section className="guide-card card">
        <h2>連線時的紀錄</h2>
        <p>
          伺服器和資料庫由 Cloudflare 代管，資料可能存放在你所在的國家以外（<ExternalLink href="https://www.cloudflare.com/privacypolicy/">Cloudflare 的隱私權政策</ExternalLink>）。
        </p>
        <p>和一般網站一樣，連線時伺服器會收到 IP 位址、時間和瀏覽器種類。IP 位址用來限制短時間內的請求次數和一天能上傳的量、擋掉濫用，不會拿來辨認你是誰。這些紀錄幾天後就會自動刪除。</p>
      </section>

      <section className="guide-card card">
        <h2>查看、匯出和刪除</h2>
        <ul className="guide-list">
          <li><b>查看、更正</b>：資料都在 App 裡，可以直接看、直接改</li>
          <li><b>匯出</b>：「設定」→「下載完整備份」，或在牌組頁匯出 CSV</li>
          <li><b>刪除牌組或單字</b>：其他裝置會跟著刪除。伺服器先留著內容（牌組 {TRASH_DAYS} 天內可以復原），刪除超過 {TRASH_DAYS} 天就清掉</li>
          <li><b>刪除雲端資料</b>：「設定」→「同步金鑰」→「刪除雲端資料」，馬上刪除。伺服器只留下金鑰的雜湊值（不能還原成金鑰），用來告訴其他裝置這份已經刪了</li>
          <li><b>刪除裝置上的資料</b>：移除 App，或在瀏覽器清除這個網站的資料</li>
        </ul>
        <p>為了在出事時救得回來，資料庫另外有還原備份，最多保留 30 天；從伺服器刪除、清掉的內容，過了這段時間就完全消失。真的用到還原備份時，之前刪除的雲端資料和收回的分享會再刪一次，不會跟著回來。</p>
      </section>

      <section className="guide-card card">
        <h2>兒童</h2>
        <p>字卡不會向任何年齡的使用者要求個人資料。開啟同步或分享牌組之前，未成年的使用者請先和家長確認。</p>
      </section>

      <section className="guide-card card">
        <h2>政策更新</h2>
        <p>內容有變時會更新這一頁和上面的日期。會影響資料怎麼被使用的改動，會先在 App 裡公告。</p>
      </section>

      <LegalContact>對這份政策有疑問，或需要協助查詢、刪除資料，請寫信到</LegalContact>
    </LegalPage>
  )
}

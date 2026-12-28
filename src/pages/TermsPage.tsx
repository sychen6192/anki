import { Link } from 'react-router-dom'
import { LegalContact, LegalPage } from '../components/LegalPage'

/** 使用條款。之後開始收費時,付費、退費、自動續訂的說明要加在這裡 */
export default function TermsPage() {
  return (
    <LegalPage title="使用條款" updated="2026 年 12 月 27 日">
      <section className="guide-card card">
        <h2>同意條款</h2>
        <p>「字卡」是用來背日文單字的工具。開始使用就表示你同意這份條款和<Link to="/privacy" className="inline-link">隱私權政策</Link>；不同意的話，請不要使用。</p>
      </section>

      <section className="guide-card card">
        <h2>你的內容</h2>
        <ul className="guide-list">
          <li>你建立、匯入的單字還是你的，我們只用來提供 App 的功能</li>
          <li>匯入或分享之前，請確認你有權使用那些內容，例如課本或別人做的牌組</li>
          <li>分享的牌組，拿到連結的人都看得到。違法或侵害別人權利的分享，我們知道後會移除</li>
        </ul>
      </section>

      <section className="guide-card card">
        <h2>同步金鑰和備份</h2>
        <ul className="guide-list">
          <li>同步金鑰就是這份資料的密碼，請自己保管，不要給別人</li>
          <li>字卡沒有帳號，忘記金鑰時，我們沒辦法幫你找回來</li>
          <li>重要的資料請定期下載備份</li>
        </ul>
      </section>

      <section className="guide-card card">
        <h2>請不要這樣使用</h2>
        <ul className="guide-list">
          <li>用程式大量送出請求，或嘗試猜別人的金鑰</li>
          <li>把同步或分享拿來存放和單字無關的檔案</li>
        </ul>
        <p>短時間內的請求太多時，伺服器會暫時擋下來。</p>
      </section>

      <section className="guide-card card">
        <h2>單字、例句和重音</h2>
        <p>內建的內容盡力做到正確，但不保證完全沒有錯，重要的場合請再查一次字典。「N5」這類標示是大約的程度，不是考試官方公布的範圍，字卡和日本語能力試驗的主辦單位沒有關係。</p>
      </section>

      <section className="guide-card card">
        <h2>服務的變動</h2>
        <p>功能會持續調整。如果要停止同步服務，會先在 App 裡公告，留時間讓你下載備份。</p>
      </section>

      <section className="guide-card card">
        <h2>責任範圍</h2>
        <p>字卡依現狀提供。在法律允許的範圍內，因為暫時無法使用、內容錯誤或資料遺失造成的損失，我們不負賠償責任。這不影響你依法享有的消費者權利。</p>
      </section>

      <section className="guide-card card">
        <h2>商標</h2>
        <p>Anki 是 Ankitects Pty Ltd 的商標。字卡可以匯入 Anki 的牌組檔，但和 Anki 沒有合作或從屬關係。文中提到的其他名稱屬於各自的擁有者。</p>
      </section>

      <section className="guide-card card">
        <h2>條款更新</h2>
        <p>內容有變時會更新這一頁和上面的日期；重大的改動會先在 App 裡公告。</p>
      </section>

      <LegalContact>對條款有疑問，或想檢舉分享的內容，請寫信到</LegalContact>
    </LegalPage>
  )
}

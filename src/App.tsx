import { Suspense, useEffect, useState } from 'react'
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom'
import { db } from './db/db'
import { setupBadge } from './lib/badge'
import { setupReminder } from './lib/reminder'
import { keepStorage, StorageBlockedError } from './lib/storage'
import { setupAutoSync } from './lib/sync'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Loading } from './components/Loading'
import { PageHeader } from './components/PageHeader'
import { TabBar, type Tab } from './components/TabBar'
import { UpdateBanner } from './components/UpdateBanner'
import { ConfirmProvider } from './components/Confirm'
import { ChartIcon, DecksIcon, GearIcon } from './components/icons'
import { lazyRoute, prefetchRoutes } from './lib/lazyRoute'
import { pageScroller, scrollPageTo } from './lib/scroller'
import DeckList from './pages/DeckList'
import Review from './pages/Review'

// 牌組列表與複習是每天都會用到的,直接打包進主 chunk。
// 其餘頁面(統計、匯入頁帶著 apkg 解析)按需載入,
// 免得每天開 app 都得先下載一份用不到的東西。
const loadDeckDetail = () => import('./pages/DeckDetail')
const loadImportPage = () => import('./pages/ImportPage')
const loadSearchPage = () => import('./pages/SearchPage')
const loadStatsPage = () => import('./pages/StatsPage')
const loadSettingsPage = () => import('./pages/SettingsPage')
const loadGuidePage = () => import('./pages/GuidePage')
const loadLicensesPage = () => import('./pages/LicensesPage')
const loadPrivacyPage = () => import('./pages/PrivacyPage')
const loadTermsPage = () => import('./pages/TermsPage')

const DeckDetail = lazyRoute(loadDeckDetail)
const ImportPage = lazyRoute(loadImportPage)
const SearchPage = lazyRoute(loadSearchPage)
const StatsPage = lazyRoute(loadStatsPage)
const SettingsPage = lazyRoute(loadSettingsPage)
const GuidePage = lazyRoute(loadGuidePage)
const LicensesPage = lazyRoute(loadLicensesPage)
const PrivacyPage = lazyRoute(loadPrivacyPage)
const TermsPage = lazyRoute(loadTermsPage)

// 三個分頁:每天用的「牌組」、偶爾看的「統計」、很少動的「設定」。
// 匯入從「牌組」右上的 + 進去,說明在設定裡 —— 一年用幾次的東西不佔分頁
const TABS: Tab[] = [
  {
    to: '/', label: '牌組', icon: <DecksIcon />,
    match: (p) => p === '/' || ['/deck/', '/import', '/search'].some((r) => p.startsWith(r)),
  },
  { to: '/stats', label: '統計', icon: <ChartIcon />, match: (p) => p.startsWith('/stats'), prefetch: loadStatsPage },
  {
    to: '/settings', label: '設定', icon: <GearIcon />,
    match: (p) => ['/settings', '/guide', '/licenses', '/privacy', '/terms'].some((r) => p.startsWith(r)),
    prefetch: loadSettingsPage,
  },
]

/** 和「找不到這副牌組」同一個樣子:有導覽列、大標題,再說一句為什麼 */
function NotFound() {
  return (
    <>
      <PageHeader title="找不到這個頁面" back={{ to: '/', label: '牌組' }} />
      <div className="empty-state">
        <p>網址可能打錯了，或這個頁面已經不在了。</p>
        <Link to="/" className="btn">回牌組</Link>
      </div>
    </>
  )
}

/**
 * 資料庫打不開時,useLiveQuery 不會報錯(Dexie 把它當成「等一下會再打開」),每一頁都停在「載入中」。
 * 所以自己開一次,開不了就交給錯誤畫面講原因
 */
function DatabaseCheck() {
  const [error, setError] = useState<StorageBlockedError | null>(null)
  useEffect(() => { db.open().catch((e: unknown) => setError(new StorageBlockedError(String(e)))) }, [])
  if (error !== null) throw error
  return null
}
/** 只有文字、不碰資料庫的頁面:瀏覽器擋下網站資料時照樣看得到(商店、使用者會直接連到隱私權政策) */
const STATIC_PAGES = ['/guide', '/licenses', '/privacy', '/terms']

/** 換頁時回到頂端(BrowserRouter 不會自己做,新頁面會停在上一頁的捲動位置) */
function ScrollToTop() {
  const { pathname } = useLocation()
  // 換頁一定先停住慣性(iOS 27 的 scrollTo 不會停),新頁面才不會接著往下滑
  useEffect(() => { scrollPageTo(0, false, true) }, [pathname])
  return null
}

/**
 * 鍵盤蓋住捲動區底部多少,寫進 --kb-inset(base.css 的 .page 底部多留這麼多)。
 * 頁面在內層捲,iPhone 跳出鍵盤時只替整個文件讓位、不替內層的捲動區讓位:
 * 不補的話,搜尋結果的最後幾行、匯入頁欄位下面的按鈕都捲不到鍵盤上面。
 * 放大(雙指縮放)時看得見的範圍也會變小,那不是鍵盤,不算。
 */
function useKeyboardInset() {
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const root = document.documentElement
    const update = () => {
      const sc = pageScroller()
      const hidden = sc === null || Math.abs(vv.scale - 1) > 0.01 ? 0
        : Math.round(sc.getBoundingClientRect().bottom - (vv.offsetTop + vv.height))
      root.style.setProperty('--kb-inset', `${hidden > 80 ? hidden : 0}px`)
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
      root.style.removeProperty('--kb-inset')
    }
  }, [])
}

/**
 * 鍵盤捲頁面(PageDown、空白鍵、方向鍵、Home/End):文件本身不捲,焦點不在頁面裡(剛打開、剛點過分頁列)時
 * 瀏覽器找不到要捲誰。按下去的當下把焦點交給捲動區、不擋預設動作 —— 瀏覽器用自己的方式捲:
 * 按住會加速、連按照樣累加、照「減少動態效果」。只接焦點在 body 或分頁列上的情況,
 * 別的按鈕(例如更新提示)上的空白鍵照舊是按下去。複習畫面的空白鍵是翻面,不插手。
 */
function useKeyboardScrollHandoff(active: boolean) {
  useEffect(() => {
    if (!active) return
    const keys = new Set([' ', 'PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End'])
    const onKey = (e: KeyboardEvent) => {
      if (!keys.has(e.key) || e.altKey || e.ctrlKey || e.metaKey) return
      const t = e.target
      const outside = t === document.body || t === document.documentElement
        || (t instanceof Element && t.closest('.tabbar') !== null)
      if (outside) pageScroller()?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [active])
}

function Shell() {
  const { pathname, search } = useLocation()
  useKeyboardInset()
  useKeyboardScrollHandoff(!pathname.startsWith('/review/'))
  // 複習是專注模式;朋友從分享連結打開的是專用頁 —— 這兩種不放分頁列
  const hideTabbar = pathname.startsWith('/review/')
    || (pathname === '/import' && new URLSearchParams(search).has('share'))
  return (
    <div className={`app${hideTabbar ? ' no-tabbar' : ''}`}>
      <ScrollToTop />
      {/* 分頁列和捲動區是上下兩列(手機:CSS 的 order 把分頁列排到下面;寬螢幕在上面)。
          頁面在 .scroller 裡捲,文件本身不捲:分頁列不疊在捲動區上,iPhone 上頁面還在慣性捲動時
          點分頁才不會被拿去停住捲動(見 lib/scroller.ts) */}
      {!hideTabbar && <TabBar tabs={TABS} />}
      {/* tabIndex -1:鍵盤捲動時把焦點交給它(見 useKeyboardScrollHandoff),不在 Tab 順序裡 */}
      <div className="scroller" tabIndex={-1}>
        <main className="page">
          {/* 換網址就收掉錯誤畫面:出錯後點分頁列換頁就重新來過(不然錯誤畫面會一直留著,設定頁的修復工具也到不了)。
              不當 key 用:複習完一副按「繼續複習其他牌組」只是換網址,復原紀錄要留著 */}
          <ErrorBoundary resetKey={pathname}>
            {!STATIC_PAGES.includes(pathname) && <DatabaseCheck />}
            <Suspense fallback={<Loading />}>
              <Routes>
                <Route path="/" element={<DeckList />} />
                <Route path="/deck/:deckId" element={<DeckDetail />} />
                <Route path="/review/:deckId" element={<Review />} />
                <Route path="/import" element={<ImportPage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/stats" element={<StatsPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/guide" element={<GuidePage />} />
                <Route path="/licenses" element={<LicensesPage />} />
                <Route path="/privacy" element={<PrivacyPage />} />
                <Route path="/terms" element={<TermsPage />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
      <UpdateBanner />
    </div>
  )
}

export default function App() {
  useEffect(() => {
    setupAutoSync()
    setupBadge()
    setupReminder()
    // 有東西了才請瀏覽器留著(只是路過看看的人不必);第一次建好牌組的人,下次打開或開始複習時再請(Review.tsx)
    void db.decks.count().then((n) => { if (n > 0) void keepStorage() }, () => {})
    // 開場閒下來後先把其他頁面抓回來,點分頁就不用等網路
    prefetchRoutes([loadDeckDetail, loadImportPage, loadSearchPage, loadStatsPage, loadSettingsPage, loadGuidePage])
  }, [])
  return (
    <BrowserRouter>
      <ConfirmProvider>
        <Shell />
      </ConfirmProvider>
    </BrowserRouter>
  )
}

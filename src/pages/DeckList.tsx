import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { sortDecks } from '../lib/deckOrder'
import { createDeck, restoreDeck } from '../db/repo'
import { countOf, currentStreak, decksToday } from '../db/queries'
import { startOfToday } from '../lib/queue'
import { useNow } from '../lib/useNow'
import { adoptSyncSpace, CLOUD_DELETED, generateSyncKey, getSyncSpace, SYNC_SINCE } from '../lib/space'
import { isStandaloneApp, isTouchDevice, storageSeparateFromApp } from '../lib/share'
import { dropDeletedLastSpace, requestSync, syncNow } from '../lib/sync'
import { errorText, humanizeSyncError, syncMessage } from '../lib/syncText'
import { readLocal, writeLocal } from '../lib/localStore'
import { NOTICE } from '../lib/about'
import { showBadge } from '../lib/badge'
import { useInstall } from '../lib/install'
import { REMINDER_PROBLEM_TEXT, reminderOn, reminderSupport, reminderTime, turnOnReminder } from '../lib/reminder'
import { useBusy } from '../lib/useBusy'
import { Loading } from '../components/Loading'
import { PageHeader } from '../components/PageHeader'
import { ActionSheet, Sheet } from '../components/Sheet'
import { JoinSpaceSheet } from '../components/JoinSpaceSheet'
import { ListSection, useToast } from '../components/controls'
import {
  CheckIcon, DecksIcon, FileIcon, FlameIcon, LayersIcon, LinkIcon, NewDeckIcon, PlayIcon, PlusIcon, SearchIcon, UploadIcon,
} from '../components/icons'
import './home.css'

// 看過的公告:記內容,不是記「看過了」,換了一則就會再出現
const NOTICE_SEEN = 'notice-seen'
const KEY_HINT_DISMISSED = 'key-hint-dismissed'
const INSTALL_HINT_DISMISSED = 'install-hint-dismissed'
const REMINDER_HINT_DISMISSED = 'reminder-hint-dismissed'

/** 牌組頁刪掉牌組之後回到首頁時帶著的:在這裡提示,可以馬上復原 */
export interface DeletedDeckState { id: string; name: string; byKeyboard: boolean }

/** 在瀏覽器裡開(不是主畫面的 App),而且這個瀏覽器的資料和裝好的 App 分開存(iPhone、Mac Safari…) */
function inSeparateBrowser(): boolean {
  if (typeof navigator === 'undefined' || isStandaloneApp()) return false
  return storageSeparateFromApp(navigator.userAgent, navigator.maxTouchPoints ?? 0, isTouchDevice())
}

/**
 * 第一次打開(還沒有牌組、也沒開同步):先讓人開始背。同步等背過一輪再問
 * (首頁的「開啟同步」提示),開啟時這台的資料會整份帶上去,晚點開不會少東西。
 * 在別台用過的人,從最下面那行直接輸入金鑰。
 */
function Welcome({ onImport, onJoin, inBrowser }: { onImport: () => void; onJoin: () => void; inBrowser: boolean }) {
  return (
    <section className="welcome card">
      <img className="welcome-icon" src="/apple-touch-icon-180x180.png" alt="" width={64} height={64} />
      <h2>歡迎使用字卡</h2>
      <p>五十音、招呼語、旅行用語，挑一份範本就能開始背，每天只會出一小批新字。</p>
      {inBrowser && (
        // 瀏覽器和裝好的 App 各存各的:先在這裡背,之後裝到主畫面會發現 App 裡是空的
        <p className="welcome-install">
          <b>打算天天用？</b>先把這頁加到主畫面（iPhone：分享 →「加入主畫面」；Mac：加入 Dock），從那裡打開再開始。在瀏覽器裡建立的牌組，裝好的 App 看不到。
        </p>
      )}
      <div className="btn-stack">
        <Link to="/import?mode=templates" className="btn lg">從範本開始</Link>
        <button className="btn lg secondary" onClick={onImport}>匯入自己的單字…</button>
      </div>
      <button className="btn plain welcome-join" onClick={onJoin}>在別台用過字卡？輸入同步金鑰</button>
    </section>
  )
}

/** 剛產生的金鑰:先抄下來,換裝置要用 */
function KeyCreated({ keyValue, onDone }: { keyValue: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  return (
    <section className="welcome card" role="status">
      <span className="welcome-check"><CheckIcon size={30} /></span>
      <h2>同步金鑰建好了</h2>
      <p>換手機或在電腦上用時要輸入它，先抄下來或複製存好。設定頁隨時查得到。</p>
      <div className="key-box">
        <code className="key-code">{keyValue}</code>
        <button className="btn sm tinted" onClick={() => {
          void navigator.clipboard?.writeText(keyValue).then(() => setCopied(true), () => {})
        }}>{copied ? '已複製' : '複製'}</button>
      </div>
      <button className="btn lg" onClick={onDone}>開始使用</button>
    </section>
  )
}

/** 新增牌組:名稱填好就進到那副牌組,馬上可以加卡片 */
function NewDeckSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState('')
  const [adding, run] = useBusy()
  const navigate = useNavigate()
  const submit = () => run(async () => {
    if (!name.trim()) return
    const deck = await createDeck(name)
    setName('')
    onClose()
    navigate(`/deck/${deck.id}`)
  })
  return (
    <Sheet open={open} onClose={() => { setName(''); onClose() }} title="新增牌組" dirty={name.trim() !== ''}
      end={<button className="btn plain strong" disabled={adding || !name.trim()} onClick={() => void submit()}>建立</button>}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); void submit() }}>
        <label className="field">
          <span className="field-label">牌組名稱</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：N3 單字" data-autofocus
            enterKeyHint="done" />
        </label>
        <p className="hint">建好之後可以一張一張加卡片，也可以從「＋」匯入 Excel、CSV 或 Anki 牌組。</p>
      </form>
    </Sheet>
  )
}

export default function DeckList() {
  const navigate = useNavigate()
  // 「現在」:回到前景、跨日、學習中的卡到期時重算,首頁的數字才不會停在昨天
  const [wakeAt, setWakeAt] = useState<number | null>(null)
  const now = useNow(wakeAt)
  const dayStart = startOfToday(now)
  // 每副牌組今天還有幾張:走索引用數的(queries.ts),不讀卡片本身
  const home = useLiveQuery(async () => {
    const decks = sortDecks(await db.decks.filter((d) => !d.deleted).toArray())
    return { decks, today: await decksToday(decks, now) }
  }, [now])
  useEffect(() => {
    const next = [...home?.today.values() ?? []].map((d) => d.wakeAt).filter((t) => t !== null)
    setWakeAt(next.length > 0 ? Math.min(...next) : null)
  }, [home])
  const reviews = useLiveQuery(async () => ({
    today: await db.review_logs.where('reviewed_at').aboveOrEqual(dayStart).count(),
    any: await db.review_logs.count() > 0,
    streak: await currentStreak(dayStart),
  }), [dayStart])
  const space = useLiveQuery(() => getSyncSpace(), [])
  const syncError = useLiveQuery(() => db.meta.get('sync_error'), [])
  const lastSyncAt = useLiveQuery(() => db.meta.get('last_sync_at'), [])
  const syncSince = useLiveQuery(() => db.meta.get(SYNC_SINCE), [])
  // 別台刪了雲端資料、這台同步時才發現(見 forgetDeletedSpace):講一聲,不然只會覺得同步默默停了
  const cloudDeleted = useLiveQuery(() => db.meta.get(CLOUD_DELETED), [])
  const [keyHintDismissed, setKeyHintDismissed] = useState(
    () => readLocal(KEY_HINT_DISMISSED) === '1',
  )
  const [noticeSeen, setNoticeSeen] = useState(() => readLocal(NOTICE_SEEN))
  const [installHintDismissed, setInstallHintDismissed] = useState(() => readLocal(INSTALL_HINT_DISMISSED) === '1')
  const [reminderHintDismissed, setReminderHintDismissed] = useState(() => readLocal(REMINDER_HINT_DISMISSED) === '1' || reminderOn())
  const install = useInstall()
  const [newKey, setNewKey] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [newDeckOpen, setNewDeckOpen] = useState(false)
  const [joinOpen, setJoinOpen] = useState(false)
  const [inBrowser] = useState(inSeparateBrowser)
  const [retrying, runRetry] = useBusy()
  const [enabling, runEnable] = useBusy()
  const toast = useToast()

  // 剛從牌組頁刪掉一副:等畫面好了再提示(焦點才放得上去)。看過就從這一頁的紀錄拿掉,重新整理不會再出現
  const { state } = useLocation() as { state: { deleted?: DeletedDeckState } | null }
  const deleted = state?.deleted
  const ready = home !== undefined && reviews !== undefined && space !== undefined
  useEffect(() => {
    if (deleted === undefined || !ready) return
    navigate('.', { replace: true, state: null })
    toast.show(`已刪除「${deleted.name}」`, {
      label: '復原',
      onClick: () => void restoreDeck(deleted.id).then(() => requestSync(), (e: unknown) => toast.show(`沒有復原：${errorText(e)}`)),
    }, { focusAction: deleted.byKeyboard })
  }, [deleted, ready])

  // App 圖示上的數字跟首頁一致(離開 App 時會再更新一次,見 lib/badge.ts)
  const dueCount = home === undefined ? undefined : [...home.today.values()].reduce((n, d) => n + countOf(d.counts), 0)
  useEffect(() => { if (dueCount !== undefined) void showBadge(dueCount) }, [dueCount])

  if (!ready) return <Loading />

  const { decks, today } = home
  const total = { news: 0, learn: 0, rev: 0 }
  let totalWords = 0
  for (const d of today.values()) {
    total.news += d.counts.news
    total.learn += d.counts.learn
    total.rev += d.counts.rev
    totalWords += d.words
  }
  const totalDue = countOf(total)
  const { streak } = reviews
  // 只有一副牌組時直接進那副;好幾副才用「全部一起」
  const reviewAllTo = decks.length === 1 ? `/review/${decks[0].id}` : '/review/all'

  // 同步的提示等真的背過(有複習紀錄)再出現:第一次打開就問金鑰只會擋路。
  // 在瀏覽器裡(資料和裝好的 App 分開存)就早點提醒,不然之後裝到主畫面會以為資料不見了
  const showCloudDeleted = cloudDeleted !== undefined && space === ''
  const showKeyHint = newKey === null && space === '' && !keyHintDismissed && decks.length > 0
    && (reviews.any || inBrowser) && !showCloudDeleted
  // 能直接安裝的瀏覽器(Chrome、Edge…):背過一輪再提,一次只出現一條提示
  const showInstallHint = install !== null && !installHintDismissed && reviews.any && newKey === null
    && !showKeyHint && !showCloudDeleted
  // 開始有固定在背了(連續兩天以上)才問要不要每天提醒;前面幾條提示都處理完才輪到它
  const showReminderHint = !reminderHintDismissed && streak > 1 && newKey === null
    && !showInstallHint && !showKeyHint && !showCloudDeleted && reminderSupport() === 'yes' && Notification.permission !== 'denied'
  const hideReminderHint = () => {
    writeLocal(REMINDER_HINT_DISMISSED, '1')
    setReminderHintDismissed(true)
  }
  // 偶爾一次同步失敗(捷運、電梯)不必嚇人:導覽列的小紅點就夠。超過一天沒同步成功才在首頁提醒
  // 從上次成功、或開始同步這組金鑰的時候算起(剛開啟同步第一次就失敗,不是「超過一天」)
  const stamp = (row: { value: number | string } | undefined) => (typeof row?.value === 'number' ? row.value : 0)
  const lastOk = Math.max(stamp(lastSyncAt), stamp(syncSince))
  const showSyncProblem = syncError !== undefined && space !== '' && now - lastOk > 24 * 3600_000

  const addActions = [
    { label: '新增牌組', icon: <NewDeckIcon />, onSelect: () => setNewDeckOpen(true) },
    { label: '從範本加入', icon: <LayersIcon />, onSelect: () => navigate('/import?mode=templates') },
    { label: '匯入 Excel 或 CSV', icon: <FileIcon />, onSelect: () => navigate('/import?mode=csv') },
    { label: '匯入 Anki 牌組', icon: <UploadIcon />, onSelect: () => navigate('/import?mode=apkg') },
    { label: '貼上分享連結', icon: <LinkIcon />, onSelect: () => navigate('/import?mode=share') },
  ]

  return (
    <>
      <PageHeader title="牌組" docTitle="" actions={
        <>
          {totalWords > 0 && <Link to="/search" className="icon-btn" aria-label="搜尋所有牌組"><SearchIcon size={20} /></Link>}
          <button className="icon-btn" aria-label="新增牌組或匯入" aria-haspopup="dialog" onClick={() => setMenuOpen(true)}><PlusIcon /></button>
        </>
      } />

      {NOTICE !== '' && noticeSeen !== NOTICE && (
        <div className="notice site-notice">
          <span className="notice-text">{NOTICE}</span>
          <span className="notice-actions">
            <button className="link" onClick={() => { writeLocal(NOTICE_SEEN, NOTICE); setNoticeSeen(NOTICE) }}>知道了</button>
          </span>
        </div>
      )}

      {newKey !== null && <KeyCreated keyValue={newKey} onDone={() => setNewKey(null)} />}

      {decks.length > 0 && totalWords === 0 && (
        <section className="today card" aria-label="今天">
          <p className="today-headline small">先幫「{decks[0].name}」加幾個字</p>
          <div className="btn-row">
            <Link to={`/deck/${decks[0].id}`} className="btn">加卡片</Link>
            <Link to="/import?mode=templates" className="btn secondary">從範本開始</Link>
          </div>
        </section>
      )}
      {decks.length > 0 && totalWords > 0 && (
        <section className="today card" aria-label="今天">
          <div className="today-top">
            {totalDue > 0 ? (
              // 數字和「張」綁在一起:三位數在 320px 寬會換行,「128 張」整段換到下一行,不會只剩一個「張」
              <p className="today-headline">今天還有 <span className="nowrap"><b className="num">{totalDue}</b> 張</span></p>
            ) : (
              <p className="today-headline done"><CheckIcon size={22} />
                {reviews.today > 0 ? '今天完成了' : '今天沒有要複習的卡'}</p>
            )}
            {streak > 0 && (
              <span className="streak" role="img" aria-label={`連續 ${streak} 天`}><FlameIcon size={15} />{streak} 天</span>
            )}
          </div>
          {totalDue > 0 && (
            <div className="counts-inline">
              <span className={`count${total.news === 0 ? ' zero' : ''}`}><span className="dot new" />新卡 <b>{total.news}</b></span>
              <span className={`count${total.learn === 0 ? ' zero' : ''}`}><span className="dot learn" />學習中 <b>{total.learn}</b></span>
              <span className={`count${total.rev === 0 ? ' zero' : ''}`}><span className="dot due" />待複習 <b>{total.rev}</b></span>
            </div>
          )}
          {reviews.today > 0 && <p className="today-sub">已複習 {reviews.today} 次</p>}
          {totalDue > 0 && (
            <Link to={reviewAllTo} className="btn lg today-cta"><PlayIcon size={14} />開始複習</Link>
          )}
        </section>
      )}

      {showSyncProblem && (
        <div className="notice" role="status">
          {/* 句號加在這裡:humanizeSyncError 的字也拿去當 toast,那邊不收句號 */}
          <span className="notice-text">超過一天沒同步成功：{humanizeSyncError(String(syncError.value))}。</span>
          <span className="notice-actions">
            {/* 一直留在畫面上的按鈕,忙碌時用 aria-disabled 不用 disabled(同設定頁的「立即同步」):
                停用正在按的那顆,鍵盤焦點會掉到頁首,失敗之後也回不到「重試」上 */}
            <button className="link" aria-disabled={retrying || undefined} aria-busy={retrying || undefined} onClick={() => {
              if (retrying) return
              void runRetry(async () => {
                const r = await syncNow() // 成功會清掉 sync_error meta,這條橫幅跟著消失
                // 還是失敗(或離線)也要有回應,不然會以為沒按到、一直按
                toast.show(syncMessage(r, '同步完成'))
              })
            }}>{retrying ? '同步中…' : '重試'}</button>
          </span>
        </div>
      )}
      {showCloudDeleted && (
        <div className="notice" role="status">
          <span className="notice-text">這組金鑰的雲端資料已經刪除了（可能是在另一台裝置刪的），這台停止同步；資料都還在這台。</span>
          <span className="notice-actions">
            <Link className="link" to="/settings?key=1">重新設定同步</Link>
            <button className="link" onClick={() => void db.meta.delete(CLOUD_DELETED)}>知道了</button>
          </span>
        </div>
      )}
      {showKeyHint && (
        <div className="notice">
          <span className="notice-text">{inBrowser
            ? '這些牌組只存在這個瀏覽器，加到主畫面的 App 看不到。先開啟同步，App 裡輸入同一組金鑰就能接上。'
            : '資料只存在這台裝置，沒有備份。開啟同步後會上傳到你的私人空間。'}</span>
          <span className="notice-actions">
            <button className="link" disabled={enabling} onClick={() => void runEnable(async () => {
              // 純本機開始同步:本機資料整份帶過去(adoptSyncSpace 不清本機)
              const key = generateSyncKey()
              await dropDeletedLastSpace()
              await adoptSyncSpace(key)
              setNewKey(key)
              await syncNow()
            })}>{enabling ? '開啟中…' : '開啟同步'}</button>
            {/* 在別台已經有金鑰的人按「開啟同步」會另開一個新空間:給他一條輸入金鑰(帶過去合併)的路 */}
            <Link className="link" to="/settings?key=1">已經有金鑰</Link>
            <button className="link" onClick={() => {
              writeLocal(KEY_HINT_DISMISSED, '1')
              setKeyHintDismissed(true)
            }}>略過</button>
          </span>
        </div>
      )}

      {showInstallHint && !showSyncProblem && (
        <div className="notice">
          <span className="notice-text">安裝成 App，打開更快、離線也能背。</span>
          <span className="notice-actions">
            <button className="link" onClick={() => void install()}>安裝</button>
            <button className="link" onClick={() => {
              writeLocal(INSTALL_HINT_DISMISSED, '1')
              setInstallHintDismissed(true)
            }}>略過</button>
          </span>
        </div>
      )}

      {showReminderHint && !showSyncProblem && (
        <div className="notice">
          <span className="notice-text">要每天提醒你複習嗎？背完的日子不會吵你。</span>
          <span className="notice-actions">
            <button className="link" onClick={() => {
              hideReminderHint()
              void turnOnReminder().then((problem) => toast.show(
                problem === null ? `設定好了，每天 ${reminderTime()} 提醒你` : REMINDER_PROBLEM_TEXT[problem],
                problem === null ? { label: '改時間', onClick: () => navigate('/settings') } : undefined,
              ))
            }}>提醒我</button>
            <button className="link" onClick={hideReminderHint}>略過</button>
          </span>
        </div>
      )}

      {decks.length > 0 ? (
        <ListSection header="我的牌組" className="deck-section">
          {decks.map((deck) => {
            const { counts: c, words } = today.get(deck.id)!
            const due = countOf(c)
            return (
              <div key={deck.id} className="row deck-row">
                <Link to={`/deck/${deck.id}`} className="deck-link">
                  <span className="row-title deck-name">{deck.name}</span>
                  <span className="row-subtitle deck-meta">
                    {words === 0 ? (
                      <span className="deck-done">還沒有卡片</span>
                    ) : due === 0 ? (
                      <span className="deck-done">今天完成了</span>
                    ) : (
                      <>
                        {/* 和今天卡片同一個順序與寫法:新卡 → 學習中 → 待複習 */}
                        {c.news > 0 && <span className="count"><span className="dot new" />新卡 {c.news}</span>}
                        {c.learn > 0 && <span className="count"><span className="dot learn" />學習中 {c.learn}</span>}
                        {c.rev > 0 && <span className="count"><span className="dot due" />待複習 {c.rev}</span>}
                      </>
                    )}
                    {words > 0 && <span className="deck-words">{words} 個字</span>}
                  </span>
                </Link>
                {due > 0 ? (
                  <Link to={`/review/${deck.id}`} className="btn sm tinted deck-review"
                    aria-label={`複習「${deck.name}」，${due} 張`}>
                    <PlayIcon size={10} />{due}
                  </Link>
                ) : words > 0 && (
                  <span className="deck-check" role="img" aria-label="今天完成了"><CheckIcon size={18} /></span>
                )}
              </div>
            )
          })}
        </ListSection>
      ) : newKey === null && space === '' ? (
        <Welcome onImport={() => setMenuOpen(true)} onJoin={() => setJoinOpen(true)} inBrowser={inBrowser} />
      ) : newKey === null && (
        <div className="empty-state">
          <span className="empty-icon"><DecksIcon size={30} /></span>
          <h2>還沒有牌組</h2>
          <p>從範本開始最快；也可以匯入自己的單字表，或建一副空白的慢慢加。</p>
          <div className="btn-stack">
            <Link to="/import?mode=templates" className="btn lg">從範本開始</Link>
            <button className="btn lg secondary" onClick={() => setMenuOpen(true)}>匯入或新增…</button>
          </div>
          <Link to="/guide" className="link">第一次用？看使用說明</Link>
        </div>
      )}

      <ActionSheet open={menuOpen} onClose={() => setMenuOpen(false)} actions={addActions} />
      <NewDeckSheet open={newDeckOpen} onClose={() => setNewDeckOpen(false)} />
      <JoinSpaceSheet open={joinOpen} onClose={() => setJoinOpen(false)}
        onJoined={(message) => { setJoinOpen(false); toast.show(message) }} />
      {toast.node}
    </>
  )
}

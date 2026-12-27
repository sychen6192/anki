import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { PitchAccent } from '../components/PitchAccent'
import { isSpeechSupported, readAutoSpeak, speak, writeAutoSpeak } from '../lib/speak'
import { ExampleBlock } from '../components/ExampleBlock'
import { EXAMPLE_PLACEHOLDER } from '../lib/example'
import { SpeakerIcon } from '../components/SpeakerIcon'
import {
  ArchiveIcon, CheckIcon, CloseIcon, MoreIcon, PencilIcon, SkipIcon, UndoIcon,
} from '../components/icons'
import { Loading } from '../components/Loading'
import { useDocTitle } from '../components/PageHeader'
import { ActionSheet, Sheet } from '../components/Sheet'
import { db } from '../db/db'
import { sortDecks } from '../lib/deckOrder'
import {
  applyReview, restoreCardsSuspended, setNoteSuspended, StaleCardError, undoReview, updateNote, type SuspendedSnapshot,
} from '../db/repo'
import { answersLeft, applyFsrsSettings, formatInterval, previewIntervals, rate, State, type RatingValue } from '../lib/fsrs'
import { getFsrsSettings } from '../lib/fsrsSettings'
import { isValidAccent, normalizeAccent } from '../lib/accent'
import {
  buildMultiDeckQueue, countKind, deckQueue, newOverLimit, splitCounts, todayCards, type QueueCounts,
} from '../lib/queue'
import {
  cardsOfLogs, countNewCards, countOf, decksToday, queueCandidates, todayReviewLogs,
} from '../db/queries'
import { reviewKeyAction, type KeyTarget } from '../lib/reviewKeys'
import { nextOnEnter } from '../lib/formKeys'
import { keepStorage } from '../lib/storage'
import { requestSync } from '../lib/sync'
import { errorText } from '../lib/syncText'
import { pageScrollTop, scrollPageTo } from '../lib/scroller'
import type { CardRecord, DeckRecord, NoteRecord } from '../../shared/types'
import './review.css'
import { MAX_FIELD_CHARS } from '../../shared/limits'

const RATING_LABELS: Record<RatingValue, string> = { 1: '重來', 2: '困難', 3: '普通', 4: '簡單' }

/** 可以復原的動作:評分(刪 log、還原排程)、已經會了/先不學(把卡片狀態寫回去)、跳過(放回佇列) */
type UndoAction =
  | { kind: 'rate'; card: CardRecord; logId: string }
  | { kind: 'suspend'; cardId: string; prev: SuspendedSnapshot[] }
  | { kind: 'skip'; cardId: string }
/** 動作之前的進度條(復原時原封不動放回去);換了一輪複習(deck)就不放 */
type UndoEntry = UndoAction & { before: { answered: number; progress: number; deck: string | undefined } }
/** 這次複習能連續復原幾步 */
const UNDO_LIMIT = 20
/** 學習中的卡片若在這段時間內到期,停在完成畫面等它,時間到自動接回去複習 */
const AUTO_RESUME_WINDOW = 10 * 60 * 1000
/** 複習中評分後多久同步一次(期間再評分就重新計時) */
const SYNC_DELAY_MS = 15_000

/** 翻面或換卡後這段時間內的點擊不算:「顯示答案」和評分鍵在同一個位置,連點會誤評分 */
const TAP_GUARD_MS = 350

/** 字數給 CSS 算字級(--n):依卡片的寬度把整個字放進一行,放不下才換行(review.css 的 .expression) */
function charCount(text: string): CSSProperties {
  return { '--n': Array.from(text).length } as CSSProperties
}

/** 卡上大字的行高與字重分級(字級本身依寬度算,見 charCount):正反面共用,翻面也不會跳 */
function sizeClass(text: string): string {
  const n = Array.from(text).length
  if (n <= 6) return ''
  if (n <= 9) return ' size-md'
  if (n <= 13) return ' size-sm'
  return ' size-xs'
}

interface EditState { noteId: string; expression: string; reading: string; meaning: string; accent: string; example: string }

/** 評分後的提示:word 會加上「」並標成日文 */
interface ToastParts { before?: string; word?: string; after?: string }

/** 翻面後的答案(給讀螢幕唸):正向卡是讀音與意思,反向卡是日文單字與讀音 */
function answerText(card: CardRecord, note: NoteRecord): string {
  const parts = card.direction === 'reverse' ? [note.expression, note.reading] : [note.reading, note.meaning]
  return parts.filter((p) => p !== '').join('，')
}

/**
 * 按鍵落在哪種元素上(規則見 reviewKeys.ts 的 KeyTarget)。keyboardNav:最近一次是用 Tab 在畫面上移動
 * (而不是滑鼠或手指點的)。點過留著焦點的按鈕不算「移到按鈕上」—— 點完 ↶ 再按空白鍵應該是翻面、
 * 點完 🔊 再按空白鍵應該是評分;用滑鼠開「⋯」再按 Esc 關掉,焦點回到「⋯」也一樣。
 * 不看 :focus-visible:Chromium 在按下任何鍵的瞬間就會把目前的焦點標成 :focus-visible。
 */
function keyTarget(t: EventTarget | null, keyboardNav: boolean): KeyTarget {
  if (!(t instanceof HTMLElement)) return null
  if (t.isContentEditable || t.closest('input, textarea, select') !== null) return 'text'
  const control = t.closest('button, a[href], summary, [role="button"], [role="switch"], [role="radio"]')
  if (control === null) return null
  return keyboardNav ? 'control' : null
}

export default function Review() {
  const { deckId } = useParams()
  const navigate = useNavigate()
  // /review/all:所有牌組合成一次。到期卡跨牌組依 due 排,新卡各牌組照自己的每日上限
  const allMode = deckId === 'all'
  useDocTitle('複習')
  const [menuOpen, setMenuOpen] = useState(false)
  const [current, setCurrent] = useState<{ card: CardRecord; note: NoteRecord; deckName: string | null } | null>(null)
  const [sessionName, setSessionName] = useState<string | null>(null)
  const [showBack, setShowBack] = useState(false)
  // 還有幾張,分新卡/學習中/待複習(和首頁的三色計數同一個算法:到期的、今天的新卡、幾分鐘內回來的學習中卡片)
  const [counts, setCounts] = useState<QueueCounts>({ news: 0, learn: 0, rev: 0 })
  const remaining = counts.news + counts.learn + counts.rev
  const countsLabel = `還有 ${remaining} 張：新卡 ${counts.news}、學習中 ${counts.learn}、待複習 ${counts.rev}`
  const [done, setDone] = useState(false)
  // 評分存好了、下一張卻沒載入:完成畫面換成「再試一次」,不能說「完成了」
  const [failed, setFailed] = useState(false)
  const [nextDue, setNextDue] = useState<number | null>(null)
  const [missing, setMissing] = useState(false)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([])
  const lastAction = undoStack.length > 0 ? undoStack[undoStack.length - 1] : null
  const [tick, setTick] = useState(() => Date.now())
  const [doneStats, setDoneStats] = useState<{ count: number; correct: number } | null>(null)
  // 單副完成時,其他牌組還有幾張到期:完成畫面直接接「繼續複習其他牌組」
  const [othersDue, setOthersDue] = useState(0)
  // 動作後短暫出現的回饋(評了什麼、多久後再見;或已標為已會/先不學),可立即復原
  // undoable:這則回饋對應復原堆疊最上面那一步,才顯示「復原」(切換設定之類的只是告知)
  // 訊息拆成前、單字、後三段:單字要標 lang="ja" 才是日文字形(跟著整句的 zh-TW,漢字會變成台版的寫法)
  const [toast, setToast] = useState<(ToastParts & { undoable: boolean }) | null>(null)
  const toastTimer = useRef(0)
  useEffect(() => () => clearTimeout(toastTimer.current), [])
  const showToast = useCallback((parts: ToastParts, undoable = true) => {
    setToast({ ...parts, undoable })
    setAnnouncement(`${parts.before ?? ''}${parts.word !== undefined ? `「${parts.word}」` : ''}${parts.after ?? ''}`)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 4500)
  }, [])
  // 編輯綁定打開當下那張卡的 noteId:存檔只寫那一筆,不管畫面後來換到哪張
  const [editing, setEditing] = useState<EditState | null>(null)
  // 編輯面板自己的錯誤:不掛到複習畫面上,關掉面板就消失
  const [editErr, setEditErr] = useState<string | null>(null)
  const answering = useRef(false)
  // 這次 session 裡跳過的卡片。只存在記憶體,離開複習畫面就重來 —— 跳過是
  // 「現在不想看」,不是 Anki 的 bury,不該寫進資料庫影響排程。
  const skipped = useRef(new Set<string>())
  // 找不到字的卡片 id(note 不見了:同步曾推出這種卡,見 sync.ts 的 holdBack)。這次複習都不再排進來,
  // 一張壞卡不該擋住整副牌組。不跟 skipped 一起清:清掉的話 loadNext 會一直繞回同一張
  const missingCards = useRef(new Set<string>())
  const [missingCount, setMissingCount] = useState(0)
  // 進度條:這次答了幾次 /(答了幾次 + 照「普通」答完還要幾次)。學習中的卡答完一步還會回來,
  // 只數張數的話會停住;數答題次數,每答一次都往前。0~1
  const answeredCount = useRef(0)
  // 這一輪複習是哪一副(完成後「繼續複習其他牌組」會在同一個畫面換網址,見下面換輪的 effect)
  const sessionDeck = useRef(deckId)
  const [progress, setProgress] = useState(0)
  const progressRef = useRef(0)
  const showProgress = useCallback((v: number) => { progressRef.current = v; setProgress(v) }, [])
  // 「再學 N 張新卡」:今日額度用完後自願加碼。只存在記憶體,離開頁面歸零,
  // 不動牌組設定 —— 明天的額度照舊。
  const bonusNew = useRef(0)
  // 要加碼一輪:下一次 loadNext 拿到今天的紀錄時才算得出要加多少(見 newOverLimit)。
  // 牌組頁「今天完成 · 再學一點」帶 ?more=1:一進來就加碼一輪新卡,不必先經過完成畫面
  const [searchParams, setSearchParams] = useSearchParams()
  const wantMore = useRef(searchParams.get('more') === '1')
  // 用過就從網址拿掉:重新載入、回上一頁再往下一頁都不該再多出一批新卡(同一個頁面換網址,不會重建)
  useEffect(() => {
    if (searchParams.has('more')) setSearchParams((p) => { p.delete('more'); return p }, { replace: true })
  }, [searchParams, setSearchParams])
  const [moreNew, setMoreNew] = useState(0)
  const newPerDayRef = useRef(20)
  // 防連點:上一次換卡、翻面的時間
  const shownAt = useRef(0)
  const flippedAt = useRef(0)
  // 讀螢幕:翻面、評分的結果寫進常駐的 live region(剛插入的 role=status 在 iOS VoiceOver 常常不唸)
  const [announcement, setAnnouncement] = useState('')
  // 剛開始用的人(複習紀錄還很少):評分鍵上方提醒一句。「困難」其實算答對,想不起來卻按它,
  // 那個字會隔更久才出現
  const [newbie, setNewbie] = useState(false)
  useEffect(() => { void db.review_logs.count().then((n) => setNewbie(n < 30)) }, [])
  // 開始背了,就請瀏覽器不要在空間不足時清掉進度
  useEffect(() => { void keepStorage() }, [])
  const wordRef = useRef<HTMLParagraphElement>(null)
  const editReadingRef = useRef<HTMLInputElement>(null)
  const editMeaningRef = useRef<HTMLInputElement>(null)
  const answerRef = useRef<HTMLDivElement>(null)
  const doneRef = useRef<HTMLHeadingElement>(null)
  // 最近一次是用 Tab 移動焦點(true),還是用滑鼠/手指點的(false),見 keyTarget
  const keyboardNav = useRef(false)
  useEffect(() => {
    // 對話框裡的 Tab 不算:在編輯面板裡按過 Tab,關掉後焦點回到「⋯」,空白鍵還是翻面
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab' && !(e.target instanceof Element && e.target.closest('dialog[open]'))) keyboardNav.current = true
    }
    const onPointer = () => { keyboardNav.current = false }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onPointer, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onPointer, true)
    }
  }, [])

  const pushUndo = useCallback((action: UndoAction) => {
    const before = { answered: answeredCount.current, progress: progressRef.current, deck: sessionDeck.current }
    setUndoStack((s) => [...s.slice(-(UNDO_LIMIT - 1)), { ...action, before }])
  }, [])

  /**
   * preferCardId:復原時用,讓剛還原的那張卡直接回到眼前,而不是排到佇列尾端。
   * keepProgress:復原已經把進度條放回動作之前的值,這裡不要再算
   */
  const loadNext = useCallback(async (preferCardId?: string, keepProgress = false): Promise<void> => {
    let decks: DeckRecord[]
    if (allMode) {
      // 依名稱排:跨牌組時新卡照這個順序一副一副出,不是照隨機 id
      decks = sortDecks(await db.decks.filter((d) => !d.deleted).toArray())
    } else {
      const deck = await db.decks.get(deckId!)
      decks = deck !== undefined && !deck.deleted ? [deck] : []
    }
    if (decks.length === 0) { setMissing(true); return }
    setSessionName(allMode ? '全部牌組' : decks[0].name)
    // 每張卡載入前都重新套一次:設定頁改了目標保持率、或同步拉到別台裝置最佳化的參數,
    // 下一張卡的按鈕與排程就用新的,不必離開複習畫面
    applyFsrsSettings(await getFsrsSettings())
    // 每答一張都會跑到這裡,只讀輪得到的卡(queries.ts):整副一萬張的牌組,全部讀出來每張要等半秒
    const now = Date.now()
    const logs = await todayReviewLogs(now)
    const answered = await cardsOfLogs(logs)
    // 「再學 N 張」的單位:單副是它的每日上限;全部時取最大的那副
    newPerDayRef.current = Math.max(...decks.map((d) => d.new_per_day))
    // 加碼一輪新卡:進度條當成新的一輪從頭算(不然加進來的份讓比例掉到上一輪的進度以下,
    // 進度條會停在原地好幾十張)
    let newRound = false
    if (wantMore.current) {
      wantMore.current = false
      newRound = true
      // 從今天已經超出上限的量往上加:今天之前加碼學過的,不能把這次的份抵掉
      const unit = newPerDayRef.current > 0 ? newPerDayRef.current : 20
      bonusNew.current = Math.max(bonusNew.current, newOverLimit(decks, answered, logs)) + unit
    }
    // 找不到字的卡在這裡就拿掉(不是只從佇列濾):新卡額度才會補下一張,完成畫面的
    // 「再學 N 張」和學習中卡片的倒數也不會等一張永遠載不出來的卡
    const cards = (await queueCandidates(decks, answered, now, bonusNew.current + missingCards.current.size))
      .filter((c) => !missingCards.current.has(c.id))
    // 單副:加碼直接加在額度上;全部:各牌組各自的額度,加碼另計(跨牌組共 N 張)
    const built = allMode
      ? buildMultiDeckQueue(decks, cards, logs, now, bonusNew.current)
      : deckQueue(deckId!, decks[0].new_per_day + bonusNew.current, cards, logs, now)
    const nextLearningDue = built.nextLearningDue
    // 「今天這一輪還要看的」(和計數同一組):到期的、新卡在前,幾分鐘內會到期的學習中卡片接在後面
    // (提前拿來複習,不讓人在完成畫面乾等)
    const today = todayCards(built)
    let queue = today.filter((c) => !skipped.current.has(c.id))
    // 「跳過,等一下再看」:其他的都做完了,跳過的還沒做的就回來(排在最後)
    if (queue.length === 0 && today.length > 0) {
      skipped.current.clear()
      queue = today
    }
    // 復原時優先回到那張卡。它可能已不在佇列裡(例如跳過之後別的都做完、額度又變了)——
    // 這種情況直接把卡撈回來顯示,不然「復原上一張」會跳到別張卡。
    let preferred = preferCardId === undefined ? undefined : queue.find((c) => c.id === preferCardId)
    if (preferred === undefined && preferCardId !== undefined && !missingCards.current.has(preferCardId)) {
      const c = await db.cards.get(preferCardId)
      if (c !== undefined && !c.deleted && decks.some((d) => d.id === c.deck_id)) preferred = c
    }
    if (queue.length === 0 && preferred === undefined) {
      // 完成畫面的今日成績:這副牌組今天複習幾張、一次就答對的比例
      const liveDeckIds = new Set(decks.map((d) => d.id))
      const cardIds = new Set(answered.filter((c) => liveDeckIds.has(c.deck_id)).map((c) => c.id))
      const deckLogs = logs.filter((l) => cardIds.has(l.card_id))
      setDoneStats({ count: deckLogs.length, correct: deckLogs.filter((l) => l.rating > 1).length })
      // 額度用完但牌組裡還有新卡 → 完成畫面給「再學一點」的選項(載不出來的壞卡不算)
      const broken = (await db.cards.bulkGet([...missingCards.current]))
        .filter((c) => c !== undefined && !c.deleted && !c.suspended && c.state === State.New && liveDeckIds.has(c.deck_id))
      setMoreNew(Math.max(0, await countNewCards(decks.map((d) => d.id)) - broken.length))
      // 單副做完:看看其他牌組還有沒有到期的,完成畫面可以直接接下去
      if (!allMode) {
        const others = await db.decks.filter((d) => !d.deleted && d.id !== deckId).toArray()
        const due = await decksToday(others, now)
        setOthersDue([...due.values()].reduce((n, d) => n + countOf(d.counts), 0))
      }
      setCurrent(null)
      setDone(true)
      setFailed(false)
      setNextDue(nextLearningDue)
      setTick(Date.now())
      // 做完了也不立刻推:完成畫面上還能「復原上一次評分」
      requestSync(SYNC_DELAY_MS)
      return
    }
    const card = preferred ?? queue[0]
    const note = await db.notes.get(card.note_id)
    if (!note || note.deleted) {
      // 每次多記一張、下一輪就不會再拿到它,所以遞迴一定會停
      missingCards.current.add(card.id)
      setMissingCount(missingCards.current.size)
      showToast({ before: '有一張卡片的資料不見了，先跳過' }, false)
      // 加碼一輪的第一張就是它:進度先在這裡歸零(遞迴進去 newRound 已經是 false)
      if (newRound) { answeredCount.current = 0; showProgress(0) }
      return loadNext(undefined, keepProgress)
    }
    setCurrent({ card, note, deckName: allMode ? decks.find((d) => d.id === card.deck_id)?.name ?? null : null })
    // 計數算「今天這一輪還要看的」全部,跳過的也算(等一下還會回來)。只算眼前這段佇列的話,
    // 到期的做完、換成提前拿的學習中卡片時,數字會從 1 跳回二三十、之後一直停在那裡 ——
    // 首頁卻因為沒算它們而說「今天完成了」
    const pending = today.some((c) => c.id === card.id) ? today : [card, ...today]
    setCounts(splitCounts(pending))
    if (newRound) answeredCount.current = 0
    if (!keepProgress) {
      const left = pending.reduce((n, c) => n + answersLeft(c), 0)
      const ratio = answeredCount.current / (answeredCount.current + left)
      // 按「重來」讓剩下的步數變多時停在原地,不倒退;只有復原會往回走
      showProgress(newRound ? ratio : Math.max(progressRef.current, ratio))
    }
    setShowBack(false)
    setDone(false)
    setFailed(false)
    setNextDue(null)
    shownAt.current = performance.now()
    scrollPageTo(0, false, true)
  }, [deckId, allMode, showProgress, showToast])

  // 換到另一個複習(例如完成後按「繼續複習其他牌組」,同一個畫面換網址):這一輪的進度、
  // 加碼、跳過都從頭算,不然進度條一開始就是 80%、上一副的加碼也會帶過來。復原紀錄保留。
  useEffect(() => {
    if (sessionDeck.current === deckId) return
    sessionDeck.current = deckId
    bonusNew.current = 0
    skipped.current.clear()
    answeredCount.current = 0
    showProgress(0)
    setDoneStats(null)
  }, [deckId])

  useEffect(() => { void loadNext() }, [loadNext])

  const flip = useCallback((fromPointer = false) => {
    // 評完一張、下一張剛出現時的第二下點擊,不該直接翻開下一張
    if (fromPointer && performance.now() - shownAt.current < TAP_GUARD_MS) return
    if (!showBack) {
      flippedAt.current = performance.now()
      if (current !== null) setAnnouncement(answerText(current.card, current.note))
    }
    setShowBack(true)
  }, [showBack, current])

  // 焦點跟著卡片走:翻面到答案、換卡到新的字、做完到完成標題。「顯示答案」換成評分鍵時
  // 焦點才不會掉回頁首,讀螢幕也會唸出新內容。選單或編輯面板開著時不搶它們的焦點。
  const cardId = current?.card.id
  useEffect(() => {
    if (menuOpen || editing !== null) return
    if (done) { doneRef.current?.focus({ preventScroll: true }); return }
    if (cardId === undefined) return
    const el = showBack ? answerRef.current : wordRef.current
    el?.focus({ preventScroll: true })
    // 只在換卡、翻面、做完時移動(menuOpen/editing 故意不列):選單關掉時由對話框把焦點還給「⋯」。
    // failed 也列:「再試一次」落到完成畫面時按鈕會消失,焦點要接到新的標題
  }, [cardId, showBack, done, failed])

  // 同步拉到別台對這張卡的改動(那邊複習過、標成已會、刪掉):畫面上的是舊資料,直接換下一張。
  // 自己的評分、復原也會改到這張卡,那段期間 answering 為 true,做完時畫面上已經是新的那份
  // 選單或編輯面板開著時先不換:不然「已經會了/先不學/跳過/編輯」會套到使用者還沒看過的下一張。關掉後再比一次
  const liveCard = useLiveQuery(() => (cardId === undefined ? undefined : db.cards.get(cardId)), [cardId])
  const dialogOpen = menuOpen || editing !== null
  useEffect(() => {
    if (dialogOpen || liveCard === undefined || current === null || liveCard.id !== current.card.id) return
    if (answering.current || liveCard.updated_at === current.card.updated_at) return
    answering.current = true
    showToast({ word: current.note.expression, after: '在其他裝置更新過了，換下一張' }, false)
    void loadNext().finally(() => { answering.current = false })
    // 只在這張卡的資料變了、或對話框關掉時檢查
  }, [liveCard, dialogOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  const answer = useCallback(async (rating: RatingValue, fromPointer = false) => {
    if (!current || answering.current) return
    // 「顯示答案」剛按下去,同一個位置冒出來的評分鍵要擋掉連點
    if (fromPointer && performance.now() - flippedAt.current < TAP_GUARD_MS) return
    answering.current = true
    const answered = current.card
    const word = current.note.expression
    try {
      const { fields, log } = rate(answered, rating)
      const logId = await applyReview(answered, fields, log)
      // 評分已儲存成功,先清掉舊錯誤——loadNext 若失敗是另一回事,不代表評分沒存到。
      setErrMsg(null)
      pushUndo({ kind: 'rate', card: answered, logId })
      answeredCount.current += 1
      // 每評一張就排一次同步(15 秒內連續評分會合併成一次):中途被打斷、改到另一台接著背,
      // 才不會又看到同一批卡,兩邊的排程也不會互相蓋掉。不立刻推:評完馬上按「復原」時,
      // 那筆紀錄多半還沒上傳 —— 上傳後就收不回來,別台會多算一次。切到背景時會補推(sync.ts)
      requestSync(SYNC_DELAY_MS)
      // 顯示實際排進去的間隔,不是再算一次的預覽
      showToast({ word, after: `${RATING_LABELS[rating]} · ${formatInterval(fields.due - log.reviewed_at)}後` })
      try {
        await loadNext()
      } catch {
        // 評分已寫入,但下一張沒載到。清掉畫面上這張已作答的卡,
        // 否則評分按鈕還掛著舊狀態,再按一次會用過期資料重複評分。
        setCurrent(null)
        setDone(true)
        setFailed(true)
      }
    } catch (e) {
      if (e instanceof StaleCardError) {
        // 畫面上這張在別台複習過(同步拉下來了):沒有評分,換成資料庫裡現在的佇列
        showToast({ word, after: '在其他裝置更新過了，換下一張' }, false)
        await loadNext().catch(() => {})
      } else {
        setErrMsg(`評分未儲存：${errorText(e)}`)
      }
    } finally {
      answering.current = false
    }
  }, [current, loadNext, showToast, pushUndo])

  const skip = useCallback(async () => {
    if (!current || answering.current) return
    answering.current = true
    try {
      skipped.current.add(current.card.id)
      pushUndo({ kind: 'skip', cardId: current.card.id })
      showToast({ before: '已跳過', word: current.note.expression })
      await loadNext()
    } finally {
      answering.current = false
    }
  }, [current, loadNext, showToast, pushUndo])

  /**
   * 已經會了(2)/ 先不學(1):整個字的正反兩張卡一起退出佇列,不評分、不寫 review_log。
   * 跟「跳過」不同,這是寫進資料庫、會同步的。存下改動前的值,按「復原」能精確寫回去。
   */
  const markSuspended = useCallback(async (value: 1 | 2) => {
    if (!current || answering.current) return
    answering.current = true
    const word = current.note.expression
    try {
      const prev = await setNoteSuspended(current.note.id, value)
      setErrMsg(null)
      pushUndo({ kind: 'suspend', cardId: current.card.id, prev })
      answeredCount.current += 1
      requestSync(SYNC_DELAY_MS)
      showToast({ word, after: value === 2 ? '已標為會了，不會再出現' : '先不學了，牌組頁的「先不學」可以恢復' })
      await loadNext()
    } catch (e) {
      setErrMsg(`標記失敗：${errorText(e)}`)
    } finally {
      answering.current = false
    }
  }, [current, loadNext, showToast, pushUndo])

  const openEdit = useCallback(() => {
    if (current === null) return
    setEditErr(null)
    const n = current.note
    setEditing({ noteId: n.id, expression: n.expression, reading: n.reading, meaning: n.meaning, accent: n.accent, example: n.example ?? '' })
  }, [current])

  const saveEdit = useCallback(async () => {
    if (!editing || answering.current) return
    answering.current = true
    try {
      // 只改文字,不動「反向卡」—— 複習到一半增刪卡片會讓當下的佇列對不上
      const { noteId, ...fields } = editing
      if (!fields.expression.trim() || !fields.meaning.trim()) {
        setEditErr('單字與意思為必填')
        return
      }
      const accent = normalizeAccent(fields.accent)
      if (!isValidAccent(accent)) {
        setEditErr('重音格式錯誤（只能是數字，多重音用逗號分隔，如 0 或 0,3）')
        return
      }
      // 另一個分頁或裝置已經把這個字刪了(或換了空間):一個字都不寫,也不假裝存好了
      const fresh = await updateNote(noteId, { ...fields, accent }) ? await db.notes.get(noteId) : undefined
      if (fresh === undefined || fresh.deleted) {
        setEditErr('這個字已經不在了（可能在另一個分頁或裝置刪掉了），沒有存到')
        return
      }
      setCurrent((c) => (c !== null && c.note.id === noteId ? { ...c, note: fresh } : c))
      setEditing(null)
      setEditErr(null)
    } catch (e) {
      setEditErr(`儲存失敗：${errorText(e)}`)
    } finally {
      answering.current = false
    }
  }, [editing])

  const undo = useCallback(async () => {
    const entry = undoStack[undoStack.length - 1]
    if (entry === undefined || answering.current) return
    answering.current = true
    try {
      if (entry.kind === 'rate') await undoReview(entry.card, entry.logId)
      else if (entry.kind === 'suspend') await restoreCardsSuspended(entry.prev)
      else skipped.current.delete(entry.cardId)
      if (entry.kind !== 'skip') requestSync(SYNC_DELAY_MS)
      // 進度條放回這個動作之前的樣子(同一輪複習才放:換過牌組的那一輪從頭算過了)
      const restore = entry.before.deck === sessionDeck.current
      if (restore) {
        answeredCount.current = entry.before.answered
        showProgress(entry.before.progress)
      }
      setUndoStack((s) => s.slice(0, -1))
      setToast(null)
      setErrMsg(null)
      await loadNext(entry.kind === 'rate' ? entry.card.id : entry.cardId, restore)
    } catch (e) {
      setErrMsg(`復原失敗：${errorText(e)}`)
    } finally {
      answering.current = false
    }
  }, [undoStack, loadNext, showProgress])

  /** 離開複習:從 App 裡點進來的就回上一頁(保留捲動與分頁),直接開網址的回牌組 */
  const exit = useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate('/', { replace: true })
  }, [navigate])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 選單開著時鍵盤交給選單(Esc 關閉由 dialog 處理),不能在背後翻面或評分;別的地方已經處理過的鍵也不接
      if (menuOpen || e.defaultPrevented) return
      // 按住不放時系統會一直重送同一個鍵:按住空白鍵會「翻面、普通、翻面、普通…」一路刷過去
      if (e.repeat) return
      // 鍵 → 動作的對照表在 reviewKeys.ts(含「帶 Cmd/Ctrl/Alt 不接」的規則),這裡只負責執行
      const action = reviewKeyAction(e, {
        editing: editing !== null, showBack, done, target: keyTarget(e.target, keyboardNav.current),
      })
      if (action === null) return
      switch (action.type) {
        case 'exit': e.preventDefault(); exit(); break
        case 'show': e.preventDefault(); flip(); break
        case 'edit': e.preventDefault(); openEdit(); break
        case 'skip': e.preventDefault(); void skip(); break
        case 'undo': e.preventDefault(); void undo(); break
        case 'known': e.preventDefault(); void markSuspended(2); break
        case 'rate': e.preventDefault(); void answer(action.rating); break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showBack, answer, editing, skip, undo, markSuspended, openEdit, menuOpen, exit, flip, done])

  // 翻面自動唸讀音(和設定頁是同一個開關;複習中也能從「⋯」切換)
  const [autoSpeak, setAutoSpeak] = useState(() => readAutoSpeak())
  const autoSpeakRef = useRef(autoSpeak)
  autoSpeakRef.current = autoSpeak
  const toggleAutoSpeak = useCallback(() => {
    const next = !autoSpeakRef.current
    setAutoSpeak(next)
    writeAutoSpeak(next)
    showToast({ before: next ? '翻面時會自動唸讀音' : '已關閉自動唸讀音' }, false)
  }, [showToast])
  // 按喇叭每次都說為什麼唸不出來;自動唸的只說第一次,不必每張卡都跳
  const say = useCallback((text: string) => speak(text, (problem) => showToast({ before: problem }, false)), [showToast])
  const toldSilent = useRef(false)
  useEffect(() => {
    // 只在翻面(或換卡)時唸;切換開關本身不觸發
    if (!showBack || current === null || !autoSpeakRef.current) return
    speak(current.note.reading || current.note.expression, (problem) => {
      if (toldSilent.current) return
      toldSilent.current = true
      showToast({ before: problem }, false)
    })
  }, [showBack, current, showToast])

  // 完成畫面上的等待時間:平常每分鐘更新(「約 X後到期」不會越放越不準),最後 10 分鐘每秒倒數,到期後停
  useEffect(() => {
    if (!done || nextDue === null) return
    let id = 0
    const step = () => {
      const now = Date.now()
      setTick(now)
      const left = nextDue - now
      if (left <= 0) return
      id = window.setTimeout(step, left > AUTO_RESUME_WINDOW ? Math.min(60_000, left - AUTO_RESUME_WINDOW) : 1000)
    }
    step()
    return () => clearTimeout(id)
  }, [done, nextDue])

  // 完成畫面停在背景一陣子再回來:學習中的卡可能已經到期了,重新看一次佇列
  useEffect(() => {
    if (!done) return
    const onVisible = () => { if (document.visibilityState === 'visible') void loadNext() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [done, loadNext])

  // 時間到自動接回複習(完成畫面一直開著也會)。每個 nextDue 只排一次,萬一還是載不到卡也不會空轉。
  useEffect(() => {
    if (!done || nextDue === null) return
    // setTimeout 超過 2^31-1 毫秒會立刻觸發;學習中的卡不會等那麼久,保險起見夾住
    const id = setTimeout(() => { void loadNext() }, Math.min(2 ** 31 - 1, Math.max(0, nextDue - Date.now()) + 200))
    return () => clearTimeout(id)
  }, [done, nextDue, loadNext])

  if (missing) {
    return (
      <div className="review-done">
        <h1>{allMode ? '還沒有牌組' : '找不到這個牌組'}</h1>
        <Link to="/" className="btn lg">回牌組</Link>
      </div>
    )
  }
  const undoButton = lastAction && (
    <button className="btn plain" onClick={() => void undo()}>
      <UndoIcon size={16} />{lastAction.kind === 'rate' ? '復原上一次評分' : '復原上一個動作'}
    </button>
  )
  if (done && failed) {
    // 不放打勾、不說「完成了」:牌組裡多半還有卡。評分已經存好,再試一次通常就接得上
    return (
      <div className="review-done">
        <p className="visually-hidden" aria-live="polite">{announcement}</p>
        <h1 ref={doneRef} tabIndex={-1}>沒辦法載入下一張</h1>
        <p className="err" role="alert">{errMsg ?? '評分已經存好了，但下一張沒有載入。'}</p>
        <div className="btn-stack">
          <button className="btn lg" onClick={() => {
            setErrMsg(null)
            void loadNext().catch(() => setErrMsg('還是載入不了。評分已經存好了，可以回牌組重新進來。'))
          }}>再試一次</button>
          <button className="btn lg secondary" onClick={exit}>回牌組</button>
          {undoButton}
        </div>
      </div>
    )
  }
  if (done) {
    const waitMs = nextDue === null ? null : nextDue - tick
    const moreCount = Math.min(newPerDayRef.current > 0 ? newPerDayRef.current : 20, moreNew)
    return (
      <div className="review-done">
        <p className="visually-hidden" aria-live="polite">{announcement}</p>
        <span className="done-badge"><CheckIcon size={38} /></span>
        <h1 ref={doneRef} tabIndex={-1}>{allMode || sessionName === null ? '今天完成了' : `「${sessionName}」完成了`}</h1>
        {doneStats !== null && doneStats.count > 0 && (
          <p className="done-stats">
            今天複習 <b>{doneStats.count}</b> 次 · 答對率 <b>{Math.round((doneStats.correct / doneStats.count) * 100)}%</b>
          </p>
        )}
        {errMsg && <p className="err" role="alert">{errMsg}</p>}
        {waitMs !== null && (waitMs > AUTO_RESUME_WINDOW ? (
          <p className="done-wait">還有學習中的卡片，約 {formatInterval(waitMs)}後到期</p>
        ) : (
          // 每秒更新的倒數不當 live region:讀螢幕會被一直打斷
          <p className="done-wait">
            還有學習中的卡片，{waitMs > 0 ? `${Math.ceil(waitMs / 1000)} 秒後自動繼續` : '正在繼續…'}
          </p>
        ))}
        {/* 跳過的那張首頁還是會算到期:說一聲,不然兩邊的數字對不上 */}
        {missingCount > 0 && <p className="done-note">有 {missingCount} 張卡片的資料不見了，這次先跳過</p>}
        <div className="btn-stack">
          {!allMode && othersDue > 0 && (
            <Link to="/review/all" replace className="btn lg">繼續複習其他牌組 · {othersDue}</Link>
          )}
          {moreNew > 0 && (
            <button className="btn lg tinted" onClick={() => {
              wantMore.current = true
              void loadNext()
            }}>
              再學 {moreCount} 張新卡
              {moreNew > moreCount && <span className="btn-note">還有 {moreNew} 張</span>}
            </button>
          )}
          <button className={!allMode && othersDue > 0 ? 'btn lg secondary' : 'btn lg'} onClick={exit}>完成</button>
          {undoButton}
        </div>
      </div>
    )
  }
  if (!current) return <Loading />

  const { card, note } = current
  const reverse = card.direction === 'reverse'
  const preview = previewIntervals(card)
  const pct = Math.round(progress * 100)
  const kind = countKind(card)

  // 正向卡:單字從頭到尾固定在同一個位置,答案先佔好位置(看不見),翻面時只淡入答案
  // 讀音和單字一樣(ビザ、どうぞ這類假名的字)又沒有重音可畫,就不再印一次
  const showReading = note.reading !== '' && (note.reading !== note.expression || note.accent !== '')
  const answerBlock = (
    <div ref={answerRef} tabIndex={-1} aria-label="答案" className={`card-answer${showBack ? '' : ' concealed'}`} aria-hidden={!showBack}>
      {(showReading || isSpeechSupported()) && (
        <div className="reading-row">
          {showReading && <PitchAccent reading={note.reading} accent={note.accent} />}
          {isSpeechSupported() && (
            <button
              className="speak-btn"
              aria-label="播放發音"
              tabIndex={showBack ? 0 : -1}
              onClick={(e) => { e.stopPropagation(); say(note.reading || note.expression) }}
            ><SpeakerIcon size={20} /></button>
          )}
        </div>
      )}
      <div className="card-divider" />
      <p className="meaning">{note.meaning}</p>
      <ExampleBlock note={note} hidden={!showBack} onSpeak={say} />
    </div>
  )

  return (
    <div className={`review-screen${newbie ? ' with-hint' : ''}`}>
      <p className="visually-hidden" aria-live="polite">{announcement}</p>
      {/* 畫面上不放標題(空間留給卡片),讀螢幕用標題找位置時要有一個 */}
      <h1 className="visually-hidden">複習</h1>
      <header className="review-bar">
        <button className="icon-btn" aria-label="結束複習" title="結束複習（Esc）" onClick={exit}><CloseIcon /></button>
        {/* 點進度條捲回頂端(卡片很長時;iPhone 點狀態列在內層捲動不管用) */}
        <div className="review-progress" role="progressbar" aria-label="這次的進度"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
          onClick={() => { if (pageScrollTop() > 0) scrollPageTo(0, true) }}>
          <span style={{ width: `${pct}%` }} />
        </div>
        {/* 和首頁同一套三色:新卡 → 學習中 → 待複習;眼前這張屬於哪一類就畫底線 */}
        {/* title 和 aria-label 同一句:滑鼠移上去看得到三個數字是什麼(Chrome 遇到一樣的 title 不會再唸一次) */}
        <span className="review-counts" role="img" aria-label={countsLabel} title={countsLabel}>
          {([['news', 'new'], ['learn', 'learn'], ['rev', 'due']] as const).map(([k, dot]) => (
            <span key={k} className={`count${counts[k] === 0 ? ' zero' : ''}${k === kind ? ' current' : ''}`}>
              <span className={`dot ${dot}`} /><b>{counts[k]}</b>
            </span>
          ))}
        </span>
        <button className="icon-btn" aria-label="復原上一步" disabled={lastAction === null}
          onClick={() => void undo()} title="復原上一步（U）"><UndoIcon size={21} /></button>
        <button className="icon-btn" aria-label="更多動作" title="更多動作" aria-haspopup="dialog"
          onClick={() => setMenuOpen(true)}><MoreIcon /></button>
        {toast !== null && (!toast.undoable || lastAction !== null) && (
          // 放在頂列裡:直向時照樣固定在底部;橫放時疊在頂列上,位置照頂列(寬螢幕時頂列比畫面窄)算。
          // 不當 live region:同一句已經寫進上面常駐的 aria-live,兩邊都唸會唸兩次
          <div className="toast review-toast">
            <span>{toast.before}{toast.word !== undefined && <>「<span lang="ja">{toast.word}</span>」</>}{toast.after}</span>
            {toast.undoable && <button className="link" onClick={() => void undo()}>復原</button>}
          </div>
        )}
      </header>

      {errMsg && <p className="err review-err" role="alert">{errMsg}</p>}

      <div className={`flashcard${showBack ? ' flipped' : ''}`} onClick={() => flip(true)}>
        {current.deckName !== null && <span className="card-deck">{current.deckName}</span>}
        {/* 第一次見到的字標出來:想不起來是正常的,別被嚇到 */}
        {kind === 'news' && <span className="card-tag">新卡</span>}
        {reverse && !showBack ? (
          // 反向卡的正面是中文意思:提示要想的是日文
          <div className="card-face" key={`${card.id}-front`}>
            <p ref={wordRef} tabIndex={-1} className={`expression prompt-text${sizeClass(note.meaning)}`}
              style={charCount(note.meaning)}>{note.meaning}</p>
            <p className="card-hint">日文怎麼說？</p>
          </div>
        ) : (
          <div className="card-face" key={card.id}>
            <p ref={showBack ? undefined : wordRef} tabIndex={-1} className={`expression${sizeClass(note.expression)}`} lang="ja"
              style={charCount(note.expression)}>
              {note.expression}
            </p>
            {answerBlock}
          </div>
        )}
      </div>

      <div className="review-actions">
        {!showBack ? (
          <button className="btn lg show-answer" onClick={() => flip(true)}>
            顯示答案<span className="kbd-hint">空白鍵</span>
          </button>
        ) : (
          <>
          {newbie && <p className="rating-hint">想不起來就按「重來」；只要想起來了，都算答對</p>}
          <div className="ratings">
            {([1, 2, 3, 4] as const).map((r) => (
              <button key={r} className={`rating rating-${r}`} aria-label={`${RATING_LABELS[r]}，${preview[r]}後`}
                onClick={() => void answer(r, true)}>
                <span className="rating-label">{RATING_LABELS[r]}</span>
                <span className="rating-interval">{preview[r]}</span>
                <span className="kbd-hint rating-key">{r}</span>
              </button>
            ))}
          </div>
          </>
        )}
      </div>

      <ActionSheet open={menuOpen} onClose={() => setMenuOpen(false)} actions={[
        // 快捷鍵寫在選單裡(只在有實體鍵盤時顯示):不然只有翻到使用說明才知道
        { label: '編輯這張', icon: <PencilIcon size={20} />, hint: 'E', onSelect: openEdit },
        { label: '跳過，等一下再看', icon: <SkipIcon size={20} />, hint: 'S', onSelect: () => void skip() },
        { label: '已經會了，不用再出現', icon: <CheckIcon size={20} />, hint: 'K', onSelect: () => void markSuspended(2) },
        { label: '先不學這個字', icon: <ArchiveIcon size={20} />, onSelect: () => void markSuspended(1) },
        ...(isSpeechSupported() ? [{
          label: autoSpeak ? '關閉自動唸讀音' : '翻面時自動唸讀音', icon: <SpeakerIcon size={20} />, onSelect: toggleAutoSpeak,
        }] : []),
      ]} />

      <Sheet open={editing !== null} onClose={() => { setEditing(null); setEditErr(null) }} title="編輯卡片" full
        dirty={editing !== null && (editing.expression !== note.expression || editing.reading !== note.reading
          || editing.meaning !== note.meaning || editing.accent !== note.accent || editing.example !== (note.example ?? ''))}
        end={<button className="btn plain strong" onClick={() => void saveEdit()}>儲存</button>}>
        {editing !== null && (
          <form className="form" onSubmit={(e) => { e.preventDefault(); void saveEdit() }}>
            {!showBack && <p className="hint">打開編輯就會看到答案，這張等一下建議按「重來」。</p>}
            {/* 和牌組頁的編輯面板同一套:單字、讀音按 return 到下一欄,意思、重音按 return 才儲存 */}
            <label className="field"><span className="field-label">單字</span>
              <input value={editing.expression} lang="ja" placeholder="例如 勉強" maxLength={MAX_FIELD_CHARS}
                enterKeyHint="next" onKeyDown={nextOnEnter(editReadingRef)}
                onChange={(e) => setEditing({ ...editing, expression: e.target.value })} />
            </label>
            <label className="field"><span className="field-label">讀音（可空）</span>
              <input ref={editReadingRef} value={editing.reading} lang="ja" placeholder="例如 べんきょう" maxLength={MAX_FIELD_CHARS}
                enterKeyHint="next" onKeyDown={nextOnEnter(editMeaningRef)}
                onChange={(e) => setEditing({ ...editing, reading: e.target.value })} />
            </label>
            <label className="field"><span className="field-label">意思</span>
              <input ref={editMeaningRef} value={editing.meaning} placeholder="例如 讀書、用功" maxLength={MAX_FIELD_CHARS} enterKeyHint="done"
                onChange={(e) => setEditing({ ...editing, meaning: e.target.value })} />
            </label>
            <label className="field"><span className="field-label">例句（可空）</span>
              <textarea lang="ja" rows={2} placeholder={EXAMPLE_PLACEHOLDER} value={editing.example} maxLength={MAX_FIELD_CHARS}
                onChange={(e) => setEditing({ ...editing, example: e.target.value })} />
            </label>
            <label className="field"><span className="field-label">重音（可空）</span>
              <input value={editing.accent} placeholder="例如 0 或 0,3" autoCapitalize="off" autoCorrect="off" maxLength={MAX_FIELD_CHARS}
                onChange={(e) => setEditing({ ...editing, accent: e.target.value })} />
            </label>
            {editErr && <p className="err" role="alert">{editErr}</p>}
            {/* 意思、重音欄按 return(鍵盤上的「完成」「前往」)送出 */}
            <button type="submit" hidden />
          </form>
        )}
      </Sheet>
    </div>
  )
}

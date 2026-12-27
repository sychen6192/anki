import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { mailto, SUPPORT_EMAIL } from '../lib/about'
import { errorText } from '../lib/syncText'
import { db } from '../db/db'
import { sortDecks } from '../lib/deckOrder'
import { importRows, type ImportTarget } from '../db/importRows'
import { liveNotesOf } from '../db/queries'
import { requestSync } from '../lib/sync'
import {
  autoMapHeaders, columnExamples, decodeCsvBytes, encodingNote as describeEncoding, mapRows, noteKey, parseCsv, skipTitles,
  type CsvMapping, type ParsedRow,
} from '../lib/csv'
import { firstSheet, readExcel, type Sheet } from '../lib/xlsx'
import { stripRuby } from '../lib/ruby'
import { MAX_FIELD_CHARS } from '../../shared/limits'
import { parseApkg, type ApkgParse } from '../lib/apkg'
import { autoMapFields, decksIn, inDeck, mapApkgNotes, notetypesIn, type ApkgMapping } from '../lib/apkgMap'
import {
  cannotInstallApp, fetchShare, isInAppBrowser, isStandaloneApp, isTouchDevice, parseShareCode, ShareNotFoundError, storageSeparateFromApp,
  type SharedDeck,
} from '../lib/share'
import { useBusy } from '../lib/useBusy'
import { IMPORTING_LABEL, SummaryView, summaryText, type ImportResult, type Summary } from '../components/ImportResult'
import { Loading } from '../components/Loading'
import { PageHeader } from '../components/PageHeader'
import { ListSection, Segmented, Switch, useAnnouncer } from '../components/controls'
import { FileIcon, LinkIcon, UploadIcon } from '../components/icons'
import { TemplatePicker } from './TemplatePicker'
import './import.css'

type MappingField = keyof ApkgMapping
// CSV 與 apkg 都能對應重音欄(重音一向可匯入,只是之前 CSV 的 UI 沒把它露出來)
const FIELD_LABELS: readonly (readonly [MappingField, string])[] = [
  ['expression', '單字'], ['reading', '讀音'], ['meaning', '意思'], ['accent', '重音'],
  ['example', '例句'], ['exampleTranslation', '例句翻譯'],
]
const OPTIONAL_FIELDS = new Set<MappingField>(['reading', 'accent', 'example', 'exampleTranslation'])
// 一格例句超過這麼多行,多半是少了一個引號、後面幾列被併了進來
const MAX_EXAMPLE_LINES = 8

/** csv 是「表格」:Excel 檔、CSV 檔、貼上的字 */
type Mode = 'csv' | 'apkg' | 'templates' | 'share'

const MODE_LABELS: readonly (readonly [Mode, string])[] = [
  ['templates', '範本'], ['csv', 'Excel'], ['apkg', 'Anki'], ['share', '分享連結'],
]
const MODE_TITLES: Record<Mode, string> = {
  templates: '從範本加入', csv: '匯入 Excel 或 CSV', apkg: '匯入 Anki 牌組', share: '貼上分享連結',
}
/** 選檔案時看得到的種類。Excel 的「Unicode 文字」存成 .txt(tab 分隔),也一起收 */
const TABLE_FILES = ['.xlsx', '.xlsm', '.xls', '.numbers', '.ods', '.csv', '.tsv', '.txt',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel',
  'text/csv', 'text/tab-separated-values', 'text/plain'].join(',')
// CSV 範例要用半形逗號(這是檔案格式,不是中文句子);用 join 組起來,標點轉換工具就不會碰它
const CSV_EXAMPLE = ['単語', 'たんご', '單字'].join(',')
const isMode = (m: string | null): m is Mode => m === 'csv' || m === 'apkg' || m === 'templates' || m === 'share'

/** 超過 n 個字的截斷加「…」(用 Array.from 數,不把罕用字、emoji 切成半個) */
function clip(s: string, n: number): string {
  if (s.length <= n) return s
  const chars = Array.from(s)
  return chars.length > n ? `${chars.slice(0, n).join('')}…` : s
}

interface ShareCardProps {
  code: string | null
  shared: SharedDeck | null; loadError: string; importError: string
  result: ImportResult | null; busy: boolean
  withReverse: boolean; onWithReverse: (v: boolean) => void; onImport: () => void
  /** 只有重試可能有用時才給(離線、伺服器一時出錯);連結壞掉或分享過期就不給 */
  onRetry?: () => void
  /** 這個瀏覽器的資料和字卡 App 分開存:在這裡匯入降成次要按鈕,並寫明只會存在這裡 */
  browserOnly?: boolean
  /** 已經有同名的牌組(匯入會加進那一副):先講清楚,免得朋友的字默默混進自己的牌組 */
  mergeInto?: { name: string; words: number }
}

/** 朋友分享的牌組:讀取中 → 內容與匯入鈕 → 匯入後在卡片裡直接顯示結果(按鈕收掉,不會重複匯入) */
function ShareCard({ code, shared, loadError, importError, result, busy, withReverse, onWithReverse, onImport, onRetry, browserOnly, mergeInto }: ShareCardProps) {
  if (loadError !== '') {
    return (
      <div className="card share-card">
        <p className="err" role="alert">{loadError}</p>
        {/* 主畫面的 App 沒有重新整理鈕:離線或伺服器一時出錯時,要能在這裡再試一次 */}
        {onRetry !== undefined && <button className="btn secondary" onClick={onRetry}>重試</button>}
      </div>
    )
  }
  if (shared === null) {
    return <div className="card share-card share-loading" role="status"><span className="spinner" aria-hidden="true" />讀取分享內容…</div>
  }
  return (
    <div className="card share-card">
      <div className="share-head">
        <span className="share-icon"><LinkIcon size={20} /></span>
        <div className="share-info">
          <b className="share-name">{shared.name}</b>
          <span className="hint">朋友分享的牌組 · {shared.rows.length} 個字</span>
        </div>
      </div>
      {shared.rows.length > 0 && (
        <p className="share-preview" lang="ja">
          {shared.rows.slice(0, 4).map((r) => r.expression).join('、')}{shared.rows.length > 4 ? '…' : ''}
        </p>
      )}
      {result === null && (
        <>
          {mergeInto !== undefined && (
            <p className="hint share-merge">
              你已經有「{mergeInto.name}」（{mergeInto.words} 個字）：新的字會加進那一副，已經有的跳過。
            </p>
          )}
          <label className="switch-row">
            <span>同時建立反向卡</span>
            <Switch label="同時建立反向卡" checked={withReverse} onChange={onWithReverse} />
          </label>
          <button className={browserOnly ? 'btn lg secondary' : 'btn lg'} disabled={busy || shared.rows.length === 0}
            aria-busy={busy} onClick={onImport}>
            {busy && <span className="spinner" aria-hidden="true" />}
            {busy ? IMPORTING_LABEL : browserOnly ? `只在這個瀏覽器匯入 ${shared.rows.length} 個字` : `匯入 ${shared.rows.length} 個字`}
          </button>
        </>
      )}
      {importError !== '' && <p className="err" role="alert">匯入失敗：{importError}</p>}
      {result !== null && <SummaryView result={result} />}
      {SUPPORT_EMAIL !== '' && code !== null && (
        <p className="hint share-report">
          內容不妥或侵權？<a className="inline-link" href={mailto(SUPPORT_EMAIL, `字卡：檢舉分享的牌組 ${code}`, '（請簡單說明原因）\n')}>檢舉</a>
        </p>
      )}
    </div>
  )
}

/**
 * iPhone/Mac 的 Safari、LINE 之類的內建瀏覽器,資料和另外裝的字卡 App 分開存:
 * 在這裡匯入,App 裡看不到。收到連結的朋友多半還沒裝 App,所以按處境分開講,每種兩行以內;
 * 主要按鈕是「複製連結」,在這個瀏覽器匯入降成下面的次要按鈕
 * (判斷可能誤認,少數 Android 瀏覽器也用 WebView,所以不拿掉)。
 */
function BrowserNotice({ inApp }: { inApp: boolean }) {
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no')
  const input = useRef<HTMLInputElement | null>(null)
  const href = typeof location !== 'undefined' ? location.href : ''
  const copy = async () => {
    try {
      // 點擊當下直接寫剪貼簿,中間不能先 await 別的東西,iPhone 才允許
      await navigator.clipboard.writeText(href)
      setCopied('yes')
    } catch {
      input.current?.select()
      setCopied('failed')
    }
  }
  return (
    <div className="card browser-notice" role="note">
      {inApp ? (
        <>
          <p><b>請先用 Safari 或 Chrome 打開這個連結。</b>在 LINE 這類 App 裡匯入，牌組只會存在這裡，之後找不到。</p>
          <p className="hint">按「複製連結」，貼到瀏覽器的網址列。已經有字卡 App 的話：打開 App →「牌組」右上的「＋」→「貼上分享連結」。</p>
        </>
      ) : (
        <>
          <p><b>第一次用字卡？</b>先按下面的「複製連結」，把這頁加到主畫面（Mac 是加入 Dock），從主畫面打開後按「牌組」右上的「＋」→「貼上分享連結」。</p>
          <p><b>已經有字卡 App？</b>打開 App →「＋」→「貼上分享連結」。</p>
        </>
      )}
      <input ref={input} className="share-link-input" readOnly value={href} aria-label="分享連結"
        onFocus={(e) => e.currentTarget.select()} />
      <div className="btn-row">
        <button className="btn" onClick={() => void copy()}>{copied === 'yes' ? '已複製 ✓' : '複製連結'}</button>
      </div>
      {copied === 'failed' && <p className="hint">沒辦法自動複製，連結已選取，請手動拷貝</p>}
    </div>
  )
}

export default function ImportPage() {
  const decks = useLiveQuery(async () => sortDecks(await db.decks.filter((d) => !d.deleted).toArray()), [])
  // 同名牌組在下拉選單裡分不出誰是誰,附上筆數當線索
  const noteCounts = useLiveQuery(async () => {
    const ids = await db.decks.filter((d) => !d.deleted).primaryKeys()
    return new Map(await Promise.all(ids.map(async (id) => [id, await liveNotesOf(id).count()] as const)))
  }, [])
  const [searchParams, setSearchParams] = useSearchParams()
  // 「牌組」右上的「+」各項直達對應的方式(?mode=templates / csv / apkg / share);沒指定就從範本開始
  const [mode, setMode] = useState<Mode>(() => {
    const m = searchParams.get('mode')
    return isMode(m) ? m : 'templates'
  })
  // 牌組頁「匯入單字到這副牌組」帶 ?deck=<id>:目標牌組預設就是那一副
  const initialDeck = useRef(searchParams.get('deck'))
  const [deckId, setDeckId] = useState(() => initialDeck.current ?? 'new')
  // 從檔名(或 apkg 裡的牌組名)自動填的新牌組名稱:再選別的檔案時照新檔名換掉,使用者自己打的不動
  const autoName = useRef('')
  // 現在是哪個分頁(切換時馬上更新,不等重繪):非同步的步驟跑完時分頁換了,結果就不掛到別的分頁上
  const modeRef = useRef(mode)
  // 每改一次表單(換檔案、改內容、欄位對應、改目標或名稱)加一(見 formChanged):匯入跑完時使用者已經在填下一批,
  // 就只回報結果,不把目標牌組和名稱改回去(不然下一批會默默匯進上一批的牌組)
  const formGen = useRef(0)
  // 頁面自己挑的目標牌組:匯入後切到剛匯進去的那副、或照檔名選到同名的那副。
  // 換下一個檔案時照新檔名重挑,不讓新檔案默默跟著匯進上一副(見 applyFileName)
  const autoTarget = useRef<string | null>(null)
  // 使用者在選單裡特地選了「建立新牌組」:照辦,不因為檔名和現有的牌組同名就改選那一副
  const pickedNew = useRef(false)
  // 選了幾次檔案(兩種各自算):還在讀的時候又選了另一個,前一個讀完就不算了
  const picks = useRef({ csv: 0, apkg: 0 })
  const [fileName, setFileName] = useState('')
  const [newDeckName, setNewDeckName] = useState('')
  const [withReverse, setWithReverse] = useState(false)
  // 接著 Anki 的進度背。預設關:別人給的牌組可能帶著他的進度,沒注意到就接過來的話,一堆字會排到好幾個月後才出現
  const [withProgress, setWithProgress] = useState(false)
  const [summary, setSummary] = useState<Summary | null>(null)
  // 最近一次匯入寫進哪副牌組 —— 摘要裡給「開始複習/查看牌組」的直達連結
  const [lastDeckId, setLastDeckId] = useState<string | null>(null)
  // 摘要出現時要不要捲進畫面(見 SummaryView)
  const [reveal, setReveal] = useState(true)
  // 摘要是不是「表單現在這個樣子」匯出來的結果:是的話「匯入」退成次要(再按一次只會匯入 0 個字)。
  // 之後改了內容、檔案、欄位對應、目標或名稱,就是一次新的匯入,變回實心(見 import-go)
  const [goDone, setGoDone] = useState(false)
  // 使用者改了表單:匯入跑完時認得出來(見 doImport),「匯入」也變回實心
  const formChanged = () => { formGen.current++; setGoDone(false) }
  const [busy, runBusy] = useBusy()
  const [errMsg, setErrMsg] = useState('')
  // 匯入結果由一塊一直都在的播報區唸。兩種畫面(分享連結專用頁、一般匯入頁)都要放
  const { node: liveRegion, announce } = useAnnouncer()
  // 非同步的步驟(解析 apkg、匯入)跑完時,要看「現在」的目標與名稱,不是開始那一刻的
  const latest = useRef({ deckId, newDeckName, decks })
  latest.current = { deckId, newDeckName, decks }

  // 表格的內容二選一:Excel 檔的工作表,或是文字(CSV 檔、貼上的)
  const [sheets, setSheets] = useState<Sheet[]>([])
  const [sheet, setSheet] = useState(0)
  const [text, setText] = useState('')
  // 選的檔案不是 UTF-8(Excel 的 Big5 / Shift_JIS)時的說明
  const [encodingNote, setEncodingNote] = useState('')
  // 上一次自動對應時的第一列:之後只是改內容、第一列沒變,就保留使用者手動調過的對應
  const firstRowKey = useRef('')
  const [mapping, setMapping] = useState<CsvMapping | null>(null)
  const [hasHeader, setHasHeader] = useState(false)

  const [apkg, setApkg] = useState<ApkgParse | null>(null)
  // 檔案裡的哪一副牌組、哪一種筆記類型(空的 = 這副裡最多的那種)
  const [apkgDeck, setApkgDeck] = useState('')
  const [notetypeId, setNotetypeId] = useState('')
  // 調過的欄位對應,一種筆記類型記一份:換一副牌組再匯入,不用重調
  const [apkgMappings, setApkgMappings] = useState<Record<string, ApkgMapping>>({})
  const [reading, setReading] = useState({ csv: false, apkg: false })
  // 選的檔案讀不了的原因:放在選檔按鈕下面。匯入失敗的(errMsg)在最底下,和「匯入」放一起
  const [fileErr, setFileErr] = useState('')

  // 分享:從連結打開(/import?share=code)是專用頁;在 App 裡則是「分享連結」分頁貼上
  const linkParam = searchParams.get('share')
  const linkMode = linkParam !== null
  const linkCode = linkParam === null ? null : parseShareCode(linkParam)
  const [pasteText, setPasteText] = useState('')
  const [pastedCode, setPastedCode] = useState<string | null>(null)
  const [pasteErr, setPasteErr] = useState('')
  // 每按一次「讀取」或「重試」就加一:同一個碼也要重新讀(上次可能是離線失敗)
  const [loadNonce, setLoadNonce] = useState(0)
  // 目前卡片對應的是第幾次載入;匯入跑完時對不上,代表使用者已經換成別的分享,結果就丟掉
  const shareGen = useRef(0)
  const activeShareCode = linkMode ? linkCode : pastedCode
  const [shared, setShared] = useState<SharedDeck | null>(null)
  const [shareLoadErr, setShareLoadErr] = useState('')
  const [shareLoadRetryable, setShareLoadRetryable] = useState(false)
  const [shareImportErr, setShareImportErr] = useState('')
  const [shareResult, setShareResult] = useState<ImportResult | null>(null)
  useEffect(() => {
    shareGen.current += 1
    setShared(null)
    setShareLoadErr('')
    setShareImportErr('')
    setShareResult(null)
    setShareLoadRetryable(false)
    if (activeShareCode === null) {
      if (linkMode) setShareLoadErr('這個分享連結不完整，請朋友重新傳一次')
      return
    }
    let cancelled = false
    fetchShare(activeShareCode)
      .then((d) => { if (!cancelled) setShared(d) })
      .catch((e: unknown) => {
        if (cancelled) return
        setShareLoadErr(errorText(e))
        setShareLoadRetryable(!(e instanceof ShareNotFoundError))
      })
    return () => { cancelled = true }
  }, [activeShareCode, linkMode, loadNonce])
  // 提醒只在「從瀏覽器打開連結、而且這個瀏覽器的資料和 App 分開」時出現
  const showBrowserNotice = linkMode && typeof navigator !== 'undefined'
    && !isStandaloneApp() && storageSeparateFromApp(navigator.userAgent, navigator.maxTouchPoints ?? 0)
  const appElsewhere = typeof navigator !== 'undefined' && cannotInstallApp(navigator.userAgent, isTouchDevice())
  const inAppBrowser = typeof navigator !== 'undefined' && isInAppBrowser(navigator.userAgent, navigator.maxTouchPoints ?? 0)

  const loadPasted = () => {
    const code = parseShareCode(pasteText)
    if (code === null) { setPasteErr('看不出分享碼，請貼上朋友傳來的完整連結'); return }
    setPasteErr('')
    setPastedCode(code)
    setLoadNonce((n) => n + 1)
  }

  const rows = useMemo(
    () => skipTitles(sheets.length > 0 ? sheets[sheet].rows : text.trim() ? parseCsv(text) : []), [sheets, sheet, text])
  const dataRows = hasHeader ? rows.slice(1) : rows
  const csvParsed = mapping ? mapRows(dataRows, mapping) : []

  const apkgDecks = useMemo(() => decksIn(apkg?.notes ?? []), [apkg])
  const deckNotes = useMemo(() => apkg?.notes.filter((n) => inDeck(n, apkgDeck)) ?? [], [apkg, apkgDeck])
  const notetypes = useMemo(() => notetypesIn(apkg?.notetypes ?? [], deckNotes), [apkg, deckNotes])
  const notetype = notetypes.find((t) => t.id === notetypeId) ?? notetypes[0] ?? null
  const apkgMapping = useMemo(
    () => (notetype === null ? null : apkgMappings[notetype.id] ?? autoMapFields(notetype.fieldNames)), [notetype, apkgMappings])
  const apkgParsed = useMemo(
    () => (notetype && apkgMapping ? mapApkgNotes(deckNotes.filter((n) => n.notetypeId === notetype.id), apkgMapping) : []),
    [deckNotes, notetype, apkgMapping],
  )
  const otherNoteCount = deckNotes.length - (notetype?.noteCount ?? 0)
  // 缺單字或意思的列不會匯入:預覽下方明講幾列,不要默默少掉
  const sourceCount = mode === 'csv' ? dataRows.length : (notetype?.noteCount ?? 0)
  // 有一格超過 MAX_FIELD_CHARS 字的列另外算(多半是少了一個引號,後面整段被當成同一格),不要說成「缺少單字或意思」
  const isTooLong = (r: string[]) => mapping !== null
    && [mapping.expression, mapping.reading, mapping.meaning, mapping.example, mapping.exampleTranslation]
    .some((i) => i !== null && (r[i] ?? '').trim().length > MAX_FIELD_CHARS)
  const tooLong = mode === 'csv' ? dataRows.filter(isTooLong).length : 0

  const parsed = mode === 'csv' ? csvParsed : apkgParsed
  // 檔案裡有幾個字在 Anki 背過(匯出時勾了「包含排程資訊」才有)。同一個字有兩份的算一個,和匯入的結果對得上
  const learned = mode === 'apkg' ? new Set(apkgParsed.flatMap((r) => (r.progress?.forward ? [noteKey(r.expression, r.reading)] : []))).size : 0
  const activeMapping: CsvMapping | ApkgMapping | null = mode === 'csv' ? mapping : apkgMapping
  const fieldOptions = mode === 'csv' ? columnExamples(rows) : mode === 'apkg' ? (notetype?.fieldNames ?? []) : []
  const labels = FIELD_LABELS
  const hasExample = activeMapping !== null && (activeMapping.example !== null || activeMapping.exampleTranslation !== null)
  // 每一列都只有一欄(沒有逗號或 Tab):欄位對應選不出「意思」,改講清楚檔案要長什麼樣子。
  // 看每一列,不只看第一列:第一列可能是只有一格的標題,底下才是好幾欄的資料
  const oneColumn = mode === 'csv' && rows.length > 0 && rows.every((r) => r.length < 2)
  // 引號、換行的問題只有文字檔才有;Excel 的一格本來就可以好幾行
  const fromExcel = mode === 'csv' && sheets.length > 0

  // 預覽底下的說明,有幾句接幾句
  const missing = sourceCount - parsed.length - tooLong
  // CSV 舉一列出來(用內容不用行號:引號裡的換行、略過的空白列都會讓列數和檔案的行號對不上),搜尋一下就找得到
  const missingRow = mode === 'csv' && mapping !== null && missing > 0
    ? dataRows.find((r) => !isTooLong(r) && mapRows([r], mapping).length === 0) : undefined
  const missingLabel = missingRow?.map((c) => c.trim()).find((c) => c !== '')
  const previewNotes = [
    missing <= 0 ? ''
      : mode === 'csv'
        ? `有 ${missing} 列缺少單字或意思${missingLabel ? `（${missing > 1 ? '例如' : ''}「${clip(missingLabel, 12)}」那一列）` : ''}，不會匯入。`
        : `有 ${missing} 個缺少單字或意思，不會匯入。`,
    tooLong > 0
      ? `有 ${tooLong} 列某一格超過 ${MAX_FIELD_CHARS.toLocaleString()} 字${fromExcel ? '' : '（多半是少了一個引號，後面整段被當成同一格）'}，不會匯入。` : '',
    // 少了引號但還沒長到 MAX_FIELD_CHARS:後面幾列默默併成一格,字數變少卻沒有任何說明。
    // 只提醒不擋:意思本來就可以分好幾行。例句分行更常見,行數多到不像例句才提
    mode === 'csv' && !fromExcel && csvParsed.some((r) => r.expression.includes('\n') || r.reading.includes('\n') || r.meaning.includes('\n')
      || r.example.split('\n').length > MAX_EXAMPLE_LINES)
      ? '有一格裡面有換行。如果預覽的字數比你的表少，多半是少了一個引號，後面幾列被併進同一格了。' : '',
    // 放在這裡不放標題:標題是一個區段名稱,寫成一整句會換成兩行
    mode === 'apkg' && otherNoteCount > 0 ? `另有 ${otherNoteCount} 個屬於其他筆記類型，不會匯入。` : '',
  ].filter((t) => t !== '')

  const switchMode = (next: Mode) => {
    // 點目前這一格也會叫到這裡:不算換分頁(不然摘要和選好的檔名會被清掉)
    if (next === mode) return
    modeRef.current = next
    setMode(next)
    setSummary(null)
    setErrMsg('')
    setFileErr('')
    setFileName('')
    if (sheets.length > 0) { setSheets([]); mapColumns([]) }
    // 目標牌組回到打開這頁時的樣子:剛匯入的 CSV 不該變成 Anki 牌組的目標,上一個檔案自動填的名稱也清掉
    setDeckId(initialDeck.current ?? 'new')
    autoTarget.current = null
    pickedNew.current = false
    if (newDeckName === autoName.current) setNewDeckName('')
    autoName.current = ''
    // 寫回網址:重新整理或返回時停在同一個分頁(從牌組頁帶來的目標牌組也留著)
    setSearchParams(initialDeck.current ? { mode: next, deck: initialDeck.current } : { mode: next }, { replace: true })
  }

  /**
   * CSV/apkg 的結果顯示在表單下方,目標牌組切到剛匯入的那副。
   * fresh 是 false:匯入途中使用者改了表單,摘要照樣顯示,但不捲過去,「匯入」也不退成次要
   */
  const showResult = (r: ImportResult, fresh = true) => {
    setSummary(r.summary)
    setLastDeckId(r.deckId)
    setReveal(fresh)
    setGoDone(fresh)
    announce(summaryText(r.summary))
    // 目標牌組切到剛匯入的那副:再按一次「匯入」會走去重,而不是又建一副同名新牌組
    setDeckId(r.deckId)
    setNewDeckName('')
    setErrMsg('')
  }

  /** 換了一份表格(檔案、工作表、貼上的字):重新對應欄位 */
  const mapColumns = (table: string[][]) => {
    formChanged()
    setSummary(null)
    setFileErr('')
    const top = skipTitles(table)
    if (top.length === 0) { setMapping(null); firstRowKey.current = ''; return }
    const key = JSON.stringify(top[0])
    if (key === firstRowKey.current) return
    firstRowKey.current = key
    const auto = autoMapHeaders(top[0])
    const width = columnExamples(top).length
    setMapping(auto ?? {
      expression: 0,
      reading: width > 2 ? 1 : null,
      meaning: width > 2 ? 2 : 1,
      accent: null, example: null, exampleTranslation: null,
    })
    setHasHeader(auto !== null)
  }
  const onTextLoaded = (t: string) => {
    setText(t)
    setSheets([])
    mapColumns(t.trim() ? parseCsv(t) : [])
  }
  const onSheet = (all: Sheet[], i: number) => {
    setText('')
    setSheets(all)
    setSheet(i)
    mapColumns(all[i].rows)
  }

  /**
   * 選了新檔案:照檔名(apkg 則是裡面的牌組名)挑目標。已經有同名的牌組就選它 —— 重匯同一個檔案
   * (或更新過的版本)會去重,不會多一副同名的;沒有就建立新牌組,檔名當名稱的預設值,
   * 免得沒填名稱默默生出一副「新牌組」。使用者自己選的牌組、自己打的名稱不動;
   * 上一次匯入後頁面自己切過去的那副不算使用者選的,新檔案不跟著匯進去
   */
  const applyFileName = (fileName: string) => {
    // 牌組名稱存的是修剪過的;Mac 的檔名可能是拆開的組合字(NFD),比對前統一
    const name = fileName.normalize('NFC').trim()
    const cur = latest.current
    if (cur.deckId === 'new') {
      if (cur.newDeckName.trim() !== '' && cur.newDeckName !== autoName.current) return
    } else if (cur.deckId !== autoTarget.current) {
      return
    }
    autoName.current = name
    setNewDeckName(name)
    // 同名的不只一副時,優先現在的目標(剛匯進去的那副),不要跳到另一副同名的
    const named = (d: { id: string; name: string }) => d.name.normalize('NFC') === name
    const same = pickedNew.current ? undefined
      : cur.decks?.find((d) => d.id === cur.deckId && named(d)) ?? cur.decks?.find(named)
    autoTarget.current = same?.id ?? null
    setDeckId(same?.id ?? 'new')
  }

  const onTableFile = async (file: File) => {
    // 讀檔之前就算表單改了:匯入剛好在讀檔的空檔跑完,不能把目標切回上一副
    formChanged()
    setErrMsg('')
    setFileErr('')
    // 小的檔案一眨眼就好,不要閃一下「解析中」讓版面跳動
    setReading((r) => ({ ...r, csv: file.size > 500_000 }))
    const pick = ++picks.current.csv
    const current = () => pick === picks.current.csv && modeRef.current === 'csv'
    try {
      const all = await readExcel(file)
      const plain = all === null ? decodeCsvBytes(await file.arrayBuffer()) : null
      if (!current()) return
      // 圖片、PDF 之類的不是文字
      if (plain?.text.includes('\0')) throw new Error('讀不懂這個檔案。請選 Excel（.xlsx）、CSV 或文字檔')
      setFileName(file.name)
      applyFileName(file.name.replace(/\.(xlsx|xlsm|csv|tsv|txt)$/i, ''))
      // Excel 存的 CSV 常是 Big5 / Shift_JIS / UTF-16:自動認出來,並說一聲
      setEncodingNote(plain === null ? '' : describeEncoding(plain.encoding))
      if (all !== null) onSheet(all, firstSheet(all))
      else if (plain !== null) onTextLoaded(plain.text)
    } catch (e) {
      // 讀不到(還在雲端硬碟、選完又刪掉了)或選錯檔案:原本那份留著,檔名也不換
      if (current()) setFileErr(errorText(e))
    } finally {
      if (pick === picks.current.csv) setReading((r) => ({ ...r, csv: false }))
    }
  }

  const onApkgFile = async (file: File) => {
    formChanged()
    setSummary(null)
    setErrMsg('')
    setFileErr('')
    setApkg(null)
    setFileName(file.name)
    setReading((r) => ({ ...r, apkg: true }))
    const pick = ++picks.current.apkg
    const current = () => pick === picks.current.apkg
    try {
      const result = await parseApkg(file)
      if (!current()) return
      if (result.notes.length === 0) throw new Error('這副牌組裡沒有可以匯入的單字')
      setApkg(result)
      setApkgMappings({})
      // 整個收藏(.colpkg)是自己的備份,不會是別人給的:進度預設接著
      setWithProgress(/\.colpkg$/i.test(file.name))
      // 字最多的那一副(連底下的):Anki 的「檔案 → 匯出」預設是所有牌組一起,英文、地理也在裡面,不能混成一副
      const main = decksIn(result.notes).reduce((a, b) => (b.noteCount > a.noteCount ? b : a), { name: '', noteCount: 0 })
      selectApkgDeck(main.name, file.name.replace(/\.(apkg|colpkg)$/i, ''))
    } catch (e) {
      if (current() && modeRef.current === 'apkg') setFileErr(errorText(e))
    } finally {
      if (current()) setReading((r) => ({ ...r, apkg: false }))
    }
  }

  /** 選檔案裡的一副牌組:目標跟著換成同名的那副。fallback:看不出牌組名時用的名字 */
  const selectApkgDeck = (name: string, fallback = name) => {
    setApkgDeck(name)
    setNotetypeId('')
    // 解析可能好幾秒:這段期間換到別的分頁,就不去動那一頁的目標與名稱
    if (modeRef.current === 'apkg') applyFileName(name || fallback)
  }

  const setMappingField = (field: MappingField, value: number | null) => {
    formChanged()
    if (mode === 'csv') setMapping((m) => (m ? { ...m, [field]: value } : m))
    else if (notetype && apkgMapping) setApkgMappings((m) => ({ ...m, [notetype.id]: { ...apkgMapping, [field]: value } }))
  }

  /** 去重、補重音、寫入、補例句都在 importRows(CSV/apkg/範本/分享共用);這裡只管摘要與同步(範本的見 TemplatePicker) */
  const importParsed = async (target: ImportTarget, parsedRows: ParsedRow[], otherSkipped: number): Promise<ImportResult> => {
    const { summary, deckId } = await importRows(target, parsedRows, withReverse)
    requestSync() // 匯入完成就推上雲端,不用等下次複習結束
    return { summary: { ...summary, otherSkipped }, deckId }
  }

  /** 包住 busy 與錯誤處理:失敗一律把摘要清掉再顯示訊息 */
  const runImport = (fn: () => Promise<void>) => void runBusy(async () => {
    try {
      await fn()
    } catch (e) {
      setSummary(null)
      // 「匯入失敗」只加在真的匯入時:選了檔案卻讀不出來(onApkgFile)還沒開始匯入,訊息本身就講清楚了
      setErrMsg(`匯入失敗：${errorText(e)}`)
    }
  })

  const doImport = () => {
    if (parsed.length === 0) return
    const startMode = mode
    const form = formGen.current
    const wasNew = deckId === 'new'
    const newName = newDeckName.trim() || '新牌組'
    // 目標是頁面自己挑的(新牌組、照檔名選到的):匯入後切過去的那副也算頁面挑的,下一個檔案照檔名重挑
    const pageTarget = wasNew || deckId === autoTarget.current
    runImport(async () => {
      // 新牌組也等查完重音才在交易裡建:不會先冒出一副空牌組
      // 一個都沒背過的(畫面上也不會問要不要接進度):暫停也不帶過來,不然整副都不出現,又看不出為什麼
      const rows = withProgress && learned > 0 ? parsed : parsed.map((p) => ({ ...p, progress: undefined }))
      const r = await importParsed(wasNew ? { newName } : { id: deckId }, rows, mode === 'apkg' ? otherNoteCount : 0)
      if (modeRef.current !== startMode) return
      // 匯入途中換了檔案、目標或名稱:只回報結果,目標和名稱留給下一批。只改了內容或欄位對應(修錯字、多加一列)、
      // 目標還是同名的新牌組的話照樣切到剛建好的那副 —— 不然再按一次「匯入」會多一副同名的,每個字兩份
      const cur = latest.current
      const edited = form !== formGen.current
      if (edited && !(wasNew && cur.deckId === 'new' && cur.newDeckName.trim() === newName)) {
        setSummary(r.summary)
        setLastDeckId(r.deckId)
        // 照樣顯示和播報,但不把頁面捲到摘要那裡:使用者正在上面打下一批
        setReveal(false)
        setGoDone(false)
        announce(summaryText(r.summary))
        return
      }
      // 改過的話一樣不捲:使用者正在上面的文字框裡打字(或調欄位對應),不把頁面拉走;改過的還沒匯,「匯入」維持實心
      showResult(r, !edited)
      autoTarget.current = pageTarget ? r.deckId : null
      // 特地選的「建立新牌組」只算這一次:目標已經切到剛建好的那副,下一個檔案照檔名挑
      pickedNew.current = false
    })
  }

  /** 分享的牌組匯入到同名牌組(沒有就建),結果顯示在分享卡片裡;匯入一次後按鈕就收掉 */
  const importShared = () => {
    if (shared === null || shareResult !== null) return
    const gen = shareGen.current
    void runBusy(async () => {
      try {
        setShareImportErr('')
        const r = await importParsed({ name: shared.name }, shared.rows, 0)
        // 匯入要查字典,可能好幾秒;這段期間若換成別的分享,結果不能掛到新卡片上
        if (gen === shareGen.current) {
          setShareResult(r)
          announce(summaryText(r.summary))
        }
      } catch (e) {
        if (gen === shareGen.current) setShareImportErr(errorText(e))
      }
    })
  }

  // 目標牌組不在清單裡(網址帶來的 ?deck= 打錯、被別的分頁刪掉、同步拉下來的刪除)就退回「建立新牌組」。
  // 先到資料庫確認:剛匯入的新牌組在同一個交易裡建好,牌組清單要晚一點才列得到它,
  // 不能在那之前被退回(退回的話再匯一次會建出第二副同名牌組,每個字都兩份)
  useEffect(() => {
    if (decks === undefined || deckId === 'new' || decks.some((d) => d.id === deckId)) return
    let off = false
    void db.decks.get(deckId).then((d) => { if (!off && (d === undefined || d.deleted)) setDeckId('new') })
    return () => { off = true }
  }, [decks, deckId])

  if (!decks) return <Loading />

  const sameNameDeck = shared === null ? undefined : decks.find((d) => d.name === shared.name)
  const shareCard = (
    <ShareCard code={activeShareCode} shared={shared} loadError={shareLoadErr} importError={shareImportErr} result={shareResult}
      busy={busy} withReverse={withReverse} onWithReverse={setWithReverse} onImport={importShared}
      onRetry={shareLoadRetryable ? () => setLoadNonce((n) => n + 1) : undefined} browserOnly={showBrowserNotice}
      mergeInto={sameNameDeck === undefined ? undefined : { name: sameNameDeck.name, words: noteCounts?.get(sameNameDeck.id) ?? 0 }} />
  )

  // 從分享連結打開:只放分享卡片,不混進 CSV 表單;要用別的方式匯入再點下面的連結
  if (linkMode) {
    return (
      <>
        <PageHeader title="匯入分享的牌組" back={{ to: '/', label: '牌組' }} />
        <div className="import-body">
          {showBrowserNotice && <BrowserNotice inApp={inAppBrowser} />}
          {shareCard}
          {appElsewhere && shared !== null && shareResult === null && (
            <p className="hint">已經在別的瀏覽器裝了字卡 App？打開那個 App →「＋」→「貼上分享連結」。在這裡匯入的，那邊看不到。</p>
          )}
          <p className="import-alt"><Link to="/import" className="link">改用範本、Excel、CSV 或 Anki 牌組匯入</Link></p>
        </div>
        {liveRegion}
      </>
    )
  }

  // 新牌組沒取名就不讓匯入:以前會默默生出一副叫「新牌組」的
  const needsName = deckId === 'new' && newDeckName.trim() === ''
  const targetName = deckId === 'new' ? newDeckName.trim() : decks.find((d) => d.id === deckId)?.name ?? ''

  const targetDeck = (
    <ListSection header="匯入到" footer={deckId === 'new' ? undefined : '加進這副牌組，已經有的字會跳過。'}>
      <label className="row">
        <span className="row-main"><span className="row-title">牌組</span></span>
        <select className="row-select" value={deckId} aria-label="目標牌組" onChange={(e) => {
          formChanged()
          autoTarget.current = null
          pickedNew.current = e.target.value === 'new'
          setDeckId(e.target.value)
        }}>
          <option value="new">＋ 建立新牌組</option>
          {decks.map((d) => (
            <option key={d.id} value={d.id}>{d.name}（{noteCounts?.get(d.id) ?? 0} 個字）</option>
          ))}
        </select>
      </label>
      {deckId === 'new' && (
        <label className="row">
          <span className="row-main"><span className="row-title">名稱</span></span>
          <input className="row-input" placeholder="新牌組名稱" value={newDeckName}
            onChange={(e) => { formChanged(); setNewDeckName(e.target.value) }} />
        </label>
      )}
    </ListSection>
  )

  const reverseToggle = (
    <ListSection footer="反向卡：看中文意思，想出日文單字。">
      <label className="row">
        <span className="row-main"><span className="row-title">同時建立反向卡</span></span>
        <Switch label="同時建立反向卡" checked={withReverse} onChange={setWithReverse} />
      </label>
    </ListSection>
  )

  return (
    <>
      <PageHeader title={MODE_TITLES[mode]} shortTitle="匯入" back={{ to: '/', label: '牌組' }} />
      <div className="import-modes">
        {/* 匯入中不能換分頁:結果屬於這一頁的表單,換走再回來會看不到結果,再按一次就多一副同名的 */}
        <Segmented label="匯入方式" value={mode} options={MODE_LABELS} onChange={switchMode} disabled={busy} />
      </div>

      <div className="import-body">
        {mode === 'templates' && <TemplatePicker decks={decks} busy={busy} runBusy={runBusy} />}

        {mode === 'share' && (
          <>
            <p className="import-intro">朋友傳來的分享連結貼在這裡，會匯入成同名的牌組；已經有的字會跳過。</p>
            <form className="paste-share" onSubmit={(e) => { e.preventDefault(); loadPasted() }}>
              <input value={pasteText} onChange={(e) => setPasteText(e.target.value)}
                placeholder="貼上分享連結" aria-label="分享連結" inputMode="url" autoCapitalize="off" autoCorrect="off" />
              <button className="btn" type="submit" disabled={busy || pasteText.trim() === ''}>下一步</button>
            </form>
            {pasteErr !== '' && <p className="err" role="alert">{pasteErr}</p>}
            {pastedCode !== null && shareCard}
          </>
        )}

        {(mode === 'csv' || mode === 'apkg') && (
          <>
            {mode === 'csv' ? (
              <p className="import-intro">選 Excel（.xlsx）或 CSV 檔，一列一個字：單字、讀音、意思，重音和例句可有可無。第一列可以是表頭，欄位會自動對應。</p>
            ) : (
              <p className="import-intro">讀 Anki 匯出的 .apkg 或 .colpkg，圖片和音檔不帶。要接著原本的進度背，匯出 .apkg 時勾「包含排程資訊」。</p>
            )}
            <div className="file-row">
              <label className="file-pick">
                {/* 手機的選檔案畫面不看副檔名,看檔案類型,而它不認得 .apkg:限制的話可能整排變灰、選不到。選錯檔案讀的時候會說 */}
                {/* .xls、.numbers、.ods 讀不了,但是選得到才看得到要怎麼轉存;灰掉的話只會以為 App 壞了 */}
                <input type="file" accept={mode === 'csv' ? TABLE_FILES : isTouchDevice() ? undefined : '.apkg,.colpkg'}
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    e.target.value = '' // 清掉選檔紀錄,否則選同一個檔案第二次不會觸發
                    if (f) void (mode === 'apkg' ? onApkgFile(f) : onTableFile(f))
                  }} />
                <span className="btn tinted">{mode === 'csv' ? <FileIcon size={18} /> : <UploadIcon size={18} />}
                  選擇{mode === 'csv' ? ' Excel 或 CSV ' : ' Anki '}檔</span>
              </label>
              {fileName !== '' && <span className="file-name">{fileName}</span>}
            </div>
            {fileErr !== '' && <p className="err" role="alert">{fileErr}</p>}
            {reading[mode] && <p className="hint import-status" role="status"><span className="spinner" aria-hidden="true" />解析中…</p>}
            {mode === 'csv' && encodingNote !== '' && fileName !== '' && <p className="hint">{encodingNote}</p>}
            {/* 選了 Excel 檔就收起來,不要一個空的框夾在檔案和工作表中間;換個分頁再回來就能貼上 */}
            {mode === 'csv' && !fromExcel && (
              <textarea rows={5} placeholder={`或直接貼上（從試算表複製也可以）：\n${CSV_EXAMPLE}`} value={text}
                aria-label="貼上單字表" aria-describedby={oneColumn ? 'csv-one-column' : undefined}
                onChange={(e) => { setFileName(''); onTextLoaded(e.target.value) }} />
            )}
            {/* 不用 role=alert:一邊在上面打第一列,一邊每打一個字就被大聲打斷。
                手打的第一列還沒打完(只有一列、不是選的檔案)用灰色說明,不用紅字:還沒打到逗號不算打錯。
                也不藏起來:用注音鍵盤的全形「，」打的那一列同樣只有一欄,要有一句話說為什麼沒有預覽 */}
            {oneColumn && (
              <p className={rows.length > 1 || fileName !== '' ? 'err' : 'hint'} id="csv-one-column">{fromExcel
                ? '這張工作表只有一欄。至少要有單字和意思兩欄，一欄放一種。'
                : `每一列只讀到一欄。至少要有單字和意思兩欄，中間用逗號或 Tab 分開，例如：${CSV_EXAMPLE}`}</p>
            )}
            {mode === 'apkg' && (apkgDecks.length > 1 || notetypes.length > 1) && (
              <ListSection header="檔案裡的哪些字" footer={[
                apkgDecks.length > 1 ? '一次匯入一副牌組；選上一層的，底下的也一起。' : '',
                notetypes.length > 1 ? '裡面有好幾種筆記類型，一次匯入一種。' : '',
              ].join('')}>
                {apkgDecks.length > 1 && (
                  <label className="row">
                    <span className="row-main"><span className="row-title">牌組</span></span>
                    <select className="row-select" aria-label="要匯入的牌組" value={apkgDeck}
                      onChange={(e) => { formChanged(); selectApkgDeck(e.target.value) }}>
                      {apkgDecks.map((d) => <option key={d.name} value={d.name}>{d.name}（{d.noteCount} 個）</option>)}
                    </select>
                  </label>
                )}
                {notetypes.length > 1 && (
                  <label className="row">
                    <span className="row-main"><span className="row-title">筆記類型</span></span>
                    <select className="row-select" aria-label="要匯入的筆記類型" value={notetype?.id ?? ''}
                      onChange={(e) => { formChanged(); setNotetypeId(e.target.value) }}>
                      {notetypes.map((t) => <option key={t.id} value={t.id}>{t.name}（{t.noteCount} 個）</option>)}
                    </select>
                  </label>
                )}
              </ListSection>
            )}

            {fromExcel && sheets.length > 1 && (
              <ListSection footer="一次匯入一張。匯完一張再選下一張，會加進同一副牌組。">
                <label className="row">
                  <span className="row-main"><span className="row-title">工作表</span></span>
                  <select className="row-select" aria-label="要匯入的工作表" value={sheet} onChange={(e) => onSheet(sheets, Number(e.target.value))}>
                    {sheets.map((s, i) => <option key={i} value={i}>{s.name}（{s.rows.length} 列）</option>)}
                  </select>
                </label>
              </ListSection>
            )}

            {activeMapping && fieldOptions.length > 0 && !oneColumn && (
              <>
                <ListSection header="欄位對應" footer="重音留空的字，匯入時會自動查字典。">
                  {mode === 'csv' && rows.length > 0 && (
                    <label className="row">
                      <span className="row-main"><span className="row-title">第一列是表頭</span></span>
                      <Switch label="第一列是表頭" checked={hasHeader} onChange={(v) => { formChanged(); setHasHeader(v) }} />
                    </label>
                  )}
                  {labels.map(([field, label]) => (
                    <label className="row" key={field}>
                      <span className="row-main"><span className="row-title">{label}</span></span>
                      <select className="row-select"
                        value={activeMapping[field] === null ? '' : String(activeMapping[field])}
                        onChange={(e) => setMappingField(field, e.target.value === '' ? null : Number(e.target.value))}>
                        {OPTIONAL_FIELDS.has(field) && <option value="">（無）</option>}
                        {fieldOptions.map((cell, i) => (
                          <option key={i} value={i}>
                            {mode === 'csv' && !(hasHeader && cell !== '')
                              ? `第 ${i + 1} 欄${cell === '' ? '' : `（${clip(cell, 20)}）`}` : clip(cell, 40) || `欄位 ${i + 1}`}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </ListSection>

                <ListSection header={`預覽（共 ${parsed.length} 個字）`}
                  footer={previewNotes.length > 0 ? previewNotes.join('') : undefined}>
                  <div className="preview-scroll">
                    <table className="preview">
                      <thead><tr><th>單字</th><th>讀音</th><th>意思</th><th>重音</th>{hasExample && <th>例句</th>}</tr></thead>
                      <tbody>
                        {parsed.length === 0 ? (
                          <tr><td colSpan={hasExample ? 5 : 4} className="preview-empty">沒有可以匯入的字，看看上面的欄位對應對不對</td></tr>
                        ) : parsed.slice(0, 5).map((r, i) => (
                          // 每格只放前 30 個字:少了引號時一格可能吞掉上萬字,整張表會被撐到十幾萬 px 寬
                          <tr key={i}>
                            <td lang="ja">{clip(r.expression, 30)}</td><td lang="ja">{clip(r.reading, 30)}</td>
                            <td>{clip(r.meaning, 30)}</td><td>{clip(r.accent, 30)}</td>
                            {hasExample && <td lang="ja">{clip(stripRuby(r.example.split('\n')[0]), 30)}</td>}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </ListSection>

                {targetDeck}
                {reverseToggle}
                {learned > 0 && (
                  <ListSection footer={`${learned} 個字在 Anki 背過了。是你自己背的就打開，之後照原本的日子複習；別人給的牌組不用開，從新卡開始。`}>
                    <label className="row">
                      <span className="row-main"><span className="row-title">接著 Anki 的進度背</span></span>
                      <Switch label="接著 Anki 的進度背" checked={withProgress} onChange={(v) => { formChanged(); setWithProgress(v) }} />
                    </label>
                  </ListSection>
                )}
                {needsName && <p className="hint">先幫新牌組取個名字，再匯入。</p>}
                {/* 匯入完、摘要還在的時候退成次要:主色留給摘要裡的「開始複習」,再按一次只會匯入 0 個字。
                    換檔案、改內容、欄位對應、目標或名稱就是新的一次匯入,這顆變回實心(摘要可能還在,見 goDone)。
                    兩個都要看:換分頁、匯入失敗只清掉摘要,goDone 沒跟著改 */}
                <button className={`btn lg import-go${summary !== null && goDone ? ' secondary' : ''}`}
                  disabled={busy || parsed.length === 0 || needsName} aria-busy={busy} onClick={doImport}>
                  {busy && <span className="spinner" aria-hidden="true" />}
                  {busy ? IMPORTING_LABEL : `匯入 ${parsed.length} 個字到「${targetName || '新牌組'}」`}
                </button>
              </>
            )}
          </>
        )}

        {summary && lastDeckId !== null && (mode === 'csv' || mode === 'apkg') && (
          <SummaryView result={{ summary, deckId: lastDeckId }} reveal={reveal} />
        )}
        {errMsg && <p className="err" role="alert">{errMsg}</p>}
      </div>
      {liveRegion}
    </>
  )
}

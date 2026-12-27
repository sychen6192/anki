import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import Dexie, { type ObservabilitySet } from 'dexie'
import { db } from '../db/db'
import { describeBackup, exportBackup, importBackup, pruneToBackup, type BackupSummary } from '../lib/backup'
import { download } from '../lib/download'
import {
  deleteCloudData, dropDeletedLastSpace, fetchSpaceSummary, probeSyncKey, replaceLegacyKey, requestSync, syncNow, type SyncResult,
} from '../lib/sync'
import {
  adoptSyncSpace, clearLocalData, countLocalContents, countUnsynced, forgetDeletedSpace, generateSyncKey, getLastSyncSpace,
  getSyncSpace, hasLocalData, leaveSyncSpace, normalizeSyncKey, setSyncSpace,
} from '../lib/space'
import { isStandardSyncKey } from '../../shared/syncKey'
import { SHARE_DAYS, TRASH_DAYS } from '../../shared/limits'
import { cloudDeleteText, errorText, humanizeSyncError, spaceProblemText, syncMessage } from '../lib/syncText'
import { isTouchDevice } from '../lib/share'
import { canReadClipboard, readClipboardText } from '../lib/clipboard'
import { getThemePref, setThemePref, type ThemePref } from '../lib/theme'
import { getTextSize, saveTextSize, type TextSize } from '../lib/textSize'
import { applyFsrsSettings } from '../lib/fsrs'
import { lacksJapaneseVoice, readAutoSpeak, writeAutoSpeak } from '../lib/speak'
import { readShowRuby, writeShowRuby } from '../lib/example'
import { clampRetention, getFsrsSettings, saveFsrsSettings, MAX_RETENTION_PCT, MIN_RETENTION_PCT } from '../lib/fsrsSettings'
import { buildTrainingSet, optimizeParameters, MIN_REVIEWS_TO_OPTIMIZE, RECOMMENDED_REVIEWS } from '../lib/fsrsOptimizer'
import { APP_VERSION, diagnostics, reportMail, SUPPORT_EMAIL } from '../lib/about'
import { listMyShares } from '../db/myShares'
import { deletedDecks } from '../db/repo'
import { useInstall } from '../lib/install'
import { useBusy } from '../lib/useBusy'
import { isImeKey } from '../lib/formKeys'
import { PageHeader } from '../components/PageHeader'
import { ListSection, Segmented, softDisabled, Switch } from '../components/controls'
import { ActionSheet, Sheet } from '../components/Sheet'
import { useConfirm } from '../components/Confirm'
import { DeletedDecks } from '../components/DeletedDecks'
import { ReminderSection } from '../components/ReminderSection'
import { ShareLinks } from '../components/ShareLinks'
import {
  AlertIcon, BookIcon, CheckIcon, ChevronRightIcon, CodeIcon, DownloadIcon, FileIcon, InstallIcon, KeyIcon, LinkIcon, MailIcon, ShieldIcon,
  SyncIcon, TrashIcon, UploadIcon,
} from '../components/icons'
import './settings.css'

const THEME_OPTIONS = [['system', '跟隨系統'], ['light', '淺色'], ['dark', '深色']] as const
const TEXT_SIZES = [['normal', '標準'], ['large', '大'], ['xlarge', '特大']] as const

function formatWhen(ts: number): string {
  const d = new Date(ts)
  const today = new Date()
  const time = d.toLocaleTimeString('zh-TW', { hour: 'numeric', minute: '2-digit' })
  if (d.toDateString() === today.toDateString()) return `今天 ${time}`
  return `${d.getMonth() + 1}/${d.getDate()} ${time}`
}

const maskKey = (key: string) => key.replace(/[^-]/g, '•')

/**
 * 動作的結果。tone:done = 做完了(前面打勾)、error = 沒做成(紅字);沒有 tone 的是進行中或提醒。
 * 以前全部同一個樣子,「還原失敗」看起來和「還原完成」一樣,掃一眼不會發現什麼都沒發生。
 * spoken:只唸不顯示、接在字後面的補充(原因畫面上別處已經寫了,眼睛不必看兩次,讀螢幕卻要一起聽到)
 */
interface Status { text: string; tone?: 'done' | 'error'; spoken?: string }
const NO_STATUS: Status = { text: '' }
const okMsg = (text: string): Status => ({ text, tone: 'done' })
const failMsg = (text: string): Status => ({ text, tone: 'error' })
const plainMsg = (text: string): Status => ({ text })
/** 同步的結果:帶著錯誤的才算失敗;離線、別的同步正在跑只是說明,之後會自己同步 */
const syncedMsg = (r: SyncResult, okText: string): Status =>
  (r.ok ? okMsg(okText) : { text: syncMessage(r, okText), tone: r.error !== undefined ? 'error' : undefined })
const toneClass = (m: Status) => (m.tone === 'error' ? ' error' : '')

/**
 * 結果的內容(打勾是 icon,不是「✓」字元)。外面那層播報區由呼叫端放,而且要一直掛著、只換字:
 * 剛插進頁面就帶著字的 role=status,iOS VoiceOver 常常不唸(見 controls.tsx 的 useToast)
 */
function StatusText({ status }: { status: Status }) {
  return (
    <>
      {status.tone === 'done' && <CheckIcon size={14} />}{status.text}
      {status.spoken !== undefined && <span className="visually-hidden">：{status.spoken}</span>}
    </>
  )
}

export default function SettingsPage() {
  const lastSync = useLiveQuery(() => db.meta.get('last_sync_at'), [])
  const syncError = useLiveQuery(() => db.meta.get('sync_error'), [])
  const currentSpace = useLiveQuery(() => getSyncSpace(), [])
  // 停止同步後還留在雲端的那份(可以從這裡刪掉)
  const lastSpace = useLiveQuery(() => getLastSyncSpace(), [])
  const [msg, setMsg] = useState<Status>(NO_STATUS)
  // 「立即同步」正在跑(busy 是整頁共用的鎖,分不出是哪一個動作)
  const [syncing, setSyncing] = useState(false)
  const [keyOpen, setKeyOpen] = useState(false)
  const [keyInput, setKeyInput] = useState('')
  const [showKey, setShowKey] = useState(false)
  // 複製的是哪一組:換了金鑰之後,按鈕不能還停在「已複製」(剪貼簿裡是舊的那組)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  // 純本機的人輸入別台的金鑰:本機又有資料時,要問「帶過去」還是「捨棄」
  const [adoptChoice, setAdoptChoice] = useState<string | null>(null)
  const [autoSpeak, setAutoSpeak] = useState(readAutoSpeak)
  const [showRuby, setShowRuby] = useState(readShowRuby)
  const [theme, setTheme] = useState<ThemePref>(() => getThemePref())
  const [textSize, setTextSize] = useState<TextSize>(() => getTextSize())
  const fsrs = useLiveQuery(() => getFsrsSettings(), [])
  const logCount = useLiveQuery(() => db.review_logs.count(), [])
  const [fsrsMsg, setFsrsMsg] = useState<Status>(NO_STATUS)
  // 結果寫在按下去的那一區:同步區在頁面最上面,還原備份、清空本機在下面,寫到同步區會捲出畫面外看不到
  const [backupMsg, setBackupMsg] = useState<Status>(NO_STATUS)
  // 觸控裝置的備份分兩步:iPhone 的分享面板要在點擊的當下叫出來,先等資料庫整理完備份再叫會被擋
  // (主畫面 App 又沒有一般下載可以退),所以先準備好檔案,再讓人按「儲存備份檔」
  const [backupFile, setBackupFile] = useState<{ name: string; text: string; kb: number; at: number } | null>(null)
  const [resetMsg, setResetMsg] = useState<Status>(NO_STATUS)
  const shareCount = useLiveQuery(() => listMyShares().then((s) => s.length), []) ?? 0
  const [sharesOpen, setSharesOpen] = useState(false)
  const deletedCount = useLiveQuery(() => deletedDecks().then((d) => d.length), []) ?? 0
  const [trashOpen, setTrashOpen] = useState(false)
  const install = useInstall()
  // 信件連結要是真的 <a href>(長按可以複製地址、點了不必等),所以環境資訊先備好
  const mailInfo = useLiveQuery(() => (SUPPORT_EMAIL === '' ? '' : diagnostics()), []) ?? ''
  // 這頁的動作共用一把鎖:清空本機、還原備份、最佳化參數都跑得久,不該在另一個跑到一半時插隊
  const [busy, run] = useBusy()
  const confirm = useConfirm()

  // 首頁提示的「已經有金鑰」帶 ?key=1:直接打開金鑰面板
  const [searchParams, setSearchParams] = useSearchParams()
  useEffect(() => {
    if (searchParams.get('key') !== '1') return
    setKeyOpen(true)
    setSearchParams({}, { replace: true })
  }, [searchParams, setSearchParams])

  const localOnly = currentSpace === ''
  // 舊版自訂的金鑰(test、1234 這種):一猜就中,建議換成產生的
  const legacyKey = currentSpace !== undefined && currentSpace !== '' && !isStandardSyncKey(currentSpace)
  // 打的就是目前這組(照正規化或照原樣比:舊版自訂的金鑰是原樣存的)
  const isCurrentKey = (input: string) => input.trim() !== ''
    && (normalizeSyncKey(input).key === currentSpace || input.trim() === currentSpace)
  // 手打的金鑰不像產生器的格式(可能打錯,也可能是舊版自訂的):提醒但不擋
  const keyLooksOff = keyInput.trim() !== '' && !normalizeSyncKey(keyInput).standard
  // 「換成這組」現在按了也沒用(還沒打、打的就是目前這組):按鈕和輸入框的 return 看同一個條件
  const cannotSwitch = keyInput.trim() === '' || isCurrentKey(keyInput)
  const closeKeySheet = () => setKeyOpen(false)
  const doneRef = useRef<HTMLButtonElement>(null)
  // 打了金鑰還沒用上:首頁做同一件事的面板,右上角是套用金鑰的「連上」,這裡的「完成」卻默默丟掉,會以為同步壞了。
  // 正在用那組(busy)就不問:關掉面板,那次連線照樣跑完。Esc、點背景由 Sheet 的 dirty 問
  const keyUnsent = !busy && keyInput.trim() !== ''
  const finishKeySheet = async () => {
    if (!keyUnsent) { closeKeySheet(); return }
    if (!await confirm({
      title: '捨棄剛輸入的金鑰？',
      // 按過但沒連上(例如離線)的人也看得懂:不說「還沒按」
      message: `這組金鑰還沒用上。\n${localOnly ? '要用的話，按「使用這組金鑰」。' : '要換的話，按「換成這組」。'}`,
      confirmLabel: '捨棄',
      cancelLabel: '繼續輸入',
      destructive: true,
    })) return
    // 等確認框先關好再關面板(同 Sheet):同一次一起關,焦點回不到「同步金鑰」那一列
    requestAnimationFrame(closeKeySheet)
  }
  const canPaste = canReadClipboard()
  const pasteKey = async () => {
    const text = await readClipboardText()
    if (text !== '') setKeyInput(text)
  }
  const retentionPct = fsrs === undefined ? null : Math.round(fsrs.desired_retention * 100)
  const canOptimize = (logCount ?? 0) >= MIN_REVIEWS_TO_OPTIMIZE

  const saveRetention = (pct: number) => run(async () => {
    if (fsrs === undefined) return
    const next = { ...fsrs, desired_retention: clampRetention(pct / 100) }
    await saveFsrsSettings(next)
    applyFsrsSettings(next)
    setFsrsMsg(NO_STATUS)
    requestSync()
  })

  const optimize = () => run(async () => {
    if (fsrs === undefined) return
    try {
      setFsrsMsg(plainMsg('整理複習紀錄…'))
      const set = buildTrainingSet(await db.review_logs.toArray())
      if (set.items === 0) {
        setFsrsMsg(plainMsg('還沒有可以用的紀錄：要在這裡從頭學、隔天以後又複習過的字才算，從 Anki 接過來的不算'))
        return
      }
      setFsrsMsg(plainMsg('最佳化中…'))
      const w = await optimizeParameters(set, (done, total) => {
        if (total > 0) setFsrsMsg(plainMsg(`最佳化中… ${Math.min(100, Math.round((done / total) * 100))}%`))
      })
      const next = { ...fsrs, w, optimized_at: Date.now(), optimized_reviews: set.reviews }
      await saveFsrsSettings(next)
      applyFsrsSettings(next)
      setFsrsMsg(okMsg(`完成：用 ${set.reviews} 次複習紀錄算出新參數，之後的複習會照它排`))
      requestSync()
    } catch (e) {
      setFsrsMsg(failMsg(`最佳化失敗：${errorText(e)}`))
    }
  })

  const resetParams = () => run(async () => {
    if (fsrs === undefined) return
    if (!await confirm({ title: '換回預設參數？', message: '之後隨時可以再用自己的紀錄最佳化。', confirmLabel: '換回預設' })) return
    const next = { ...fsrs, w: null, optimized_at: null, optimized_reviews: 0 }
    await saveFsrsSettings(next)
    applyFsrsSettings(next)
    setFsrsMsg(okMsg('已換回預設參數'))
    requestSync()
  })

  const doSync = () => run(async () => {
    setSyncing(true)
    try {
      setMsg(plainMsg('同步中…'))
      const r = await syncNow()
      // 帶著錯誤的失敗,syncNow 已經寫進 sync_error,上面那一列「上次同步沒成功：…」就是原因:畫面上不再抄一次。
      // 讀螢幕照樣唸原因(spoken):那一列不是播報區,只聽到「沒有同步成功」還得自己往回找為什麼。
      // 不說「又試了一次」:按的可能是第一次
      setMsg(r.error !== undefined
        ? { ...failMsg('沒有同步成功，原因寫在上面'), spoken: humanizeSyncError(r.error) }
        : syncedMsg(r, '同步完成'))
    } finally {
      setSyncing(false)
    }
  })

  /** 雲端那份在別台被刪掉了:這台已經改成只存在這台,清空或換掉就什麼都不剩 —— 停下來,講清楚接下來怎麼接上新金鑰 */
  const stoppedBecauseDeleted = (action: string) =>
    setMsg(failMsg(`這組金鑰的雲端資料已經刪除了（可能是在另一台裝置刪的），這台改成只存在這台；沒有${action}，資料都還在。`
      + '要接上新的金鑰，在「同步金鑰」輸入、選「一起帶過去」'))

  /**
   * 離開目前的空間(清空這台、換金鑰)之前:先同步一次 —— 沒推上去的先推,也確認雲端那份還在
   * (別台刪了的話只有連上才知道,不能先把這台清掉)。推不上去就明講會遺失幾筆,讓人決定。false = 不要繼續。
   * report:停下來的原因寫在哪裡(預設寫在同步區;雲端那份被刪的一律寫在同步區,這台已經變成只存在這台)
   */
  const safeToLeaveSpace = async (action: string, report: (m: Status) => void = setMsg): Promise<boolean> => {
    const space = await getSyncSpace()
    const r = await syncNow()
    if (r.reason === 'deleted' || await getSyncSpace() !== space) { stoppedBecauseDeleted(action); return false }
    // 沒同步成功(離線、伺服器出錯、被限流):不知道雲端那份還在不在,清掉這台之後可能什麼都下載不回來 —— 再問一次。
    // busy 是推、拉都連上了,只是被別的同步搶先,不必再問
    if (!r.ok && r.reason !== 'busy') {
      const s = await fetchSpaceSummary(space)
      if ('problem' in s && s.problem === 'deleted') {
        await forgetDeletedSpace(space, true)
        stoppedBecauseDeleted(action)
        return false
      }
      // invalid:舊版自訂、雲端一列都沒有的金鑰(推不上去也拉不到)—— 雲端確定是空的,不是「不知道」,照舊往下
      if ('problem' in s && s.problem !== 'invalid') {
        report(failMsg(`沒有${action}：${spaceProblemText(s.problem)}`))
        return false
      }
      // 連得上、空間也還在(例如這台有推不上去的資料):照舊往下,讓人決定要不要丟掉沒同步的
    }
    const left = await countUnsynced()
    if (left === 0) return true
    return confirm({
      title: `還有 ${left} 項變更沒同步上去`,
      message: `目前連不上雲端。現在${action}，這些還沒上傳的變更（例如剛複習的紀錄）會遺失。`,
      confirmLabel: `仍要${action}`,
      destructive: true,
    })
  }

  /** 純本機 → 產生新金鑰:本機資料整份帶過去 */
  const startNewSync = () => run(async () => {
    const key = generateSyncKey()
    await dropDeletedLastSpace()
    await adoptSyncSpace(key)
    // 金鑰用上了才清掉輸入框(同 mergeInto):剛才打到一半的字留著,會跑到同步開啟後的「換成另一組金鑰」裡,
    // 按「完成」還會問要不要捨棄、叫人按「換成這組」—— 剛開始同步就被指去清空這台
    setKeyInput('')
    setShowKey(true)
    setMsg(plainMsg('已開始同步，上傳中…'))
    const r = await syncNow()
    // 這句面板裡和設定頁上都會出現,頁面上的金鑰是遮起來的:講清楚去哪裡看,不說「上面」
    setMsg(syncedMsg(r, '已開始同步。記得把金鑰抄下來（在「同步金鑰」裡看得到），換裝置時要用'))
  })

  /**
   * 連上一組金鑰之前先看那個空間:連不上就什麼都不改(不會清掉這台、也不會留下一組沒確認過的金鑰);
   * 是空的多半是打錯一碼(會連進一個全新的空間,看起來像資料全不見),先問。
   * 回傳要用的金鑰(舊版自訂的金鑰可能照原樣,見 probeSyncKey)與那個空間的牌組數;null = 不要繼續。
   */
  const checkSpace = async (input: string): Promise<{ key: string; decks: number } | null> => {
    const { key } = normalizeSyncKey(input)
    if (key === '') return null
    setMsg(plainMsg('確認金鑰…'))
    const probe = await probeSyncKey(input, key)
    if ('problem' in probe) {
      setMsg(failMsg(spaceProblemText(probe.problem)))
      return null
    }
    setMsg(NO_STATUS)
    if (probe.decks > 0) return probe
    const ok = await confirm({
      title: '這組金鑰的空間是空的',
      message: `確定沒打錯嗎？打錯一碼會連到一個全新的空間。\n${probe.key}`,
      confirmLabel: '就用這組',
      cancelLabel: '重新輸入',
      // 打錯的人多半會再按一次 Enter:預設停在「重新輸入」
      focusCancel: true,
    })
    return ok ? probe : null
  }

  /** 換到別的空間之後下載,回報拿到什麼 */
  const reportJoined = async () => {
    const r = await syncNow()
    if (!r.ok) { setMsg(syncedMsg(r, '')); return }
    const c = await countLocalContents()
    setMsg(okMsg(c.decks > 0 ? `已連上，下載了 ${c.decks} 副牌組、${c.words} 個字` : '已連上，之後的牌組會同步到這組金鑰'))
  }

  /**
   * 這台的資料帶進那個空間(空間裡原本有的照 updated_at 合併)。同步完之後,這台新帶進去的牌組併進同名的那副
   * (兩台都從同一份範本開始的話,不併每個字都會有兩份);這次同步沒成功的話,之後第一次成功的同步會補做。
   */
  const mergeInto = async (key: string) => {
    setMsg(plainMsg('同步中…'))
    // 空間認得哪些牌組:那些不是這台新帶進去的,不拿去併(停止同步後回到同一個空間時,共用的那副不能被併掉)
    const summary = await fetchSpaceSummary(key)
    if ('problem' in summary) { setMsg(failMsg(spaceProblemText(summary.problem))); return }
    setKeyInput('')
    await dropDeletedLastSpace()
    await adoptSyncSpace(key, summary.ids === null ? undefined : new Set(summary.ids))
    const r = await syncNow()
    setMsg(syncedMsg(r, r.folded
      ? `已把這台的資料合併進這個空間；同名的 ${r.folded} 副牌組併成一副，重複的字只留一份（進度留多的那份）`
      : '已把這台的資料合併進這個空間'))
  }

  /** 純本機 → 輸入別台的金鑰。本機有資料就先問要帶過去還是捨棄(空的空間就直接帶過去,沒有東西可以改用) */
  const useExistingKey = () => run(async () => {
    const probe = await checkSpace(keyInput)
    if (probe === null) return
    const { key } = probe
    if (await hasLocalData()) {
      if (probe.decks === 0) await mergeInto(key)
      else setAdoptChoice(key)
      return
    }
    await setSyncSpace(key)
    setKeyInput('')
    setMsg(plainMsg('同步中…'))
    await reportJoined()
  })

  const finishAdopt = (key: string, keepLocal: boolean) => run(async () => {
    if (keepLocal) { await mergeInto(key); return }
    if (!await confirm({
      title: '捨棄這台的資料？',
      message: '這台的牌組與複習紀錄會清掉，改用那個空間裡的資料。沒同步過的東西救不回來。',
      confirmLabel: '捨棄並改用雲端',
      destructive: true,
    })) return
    setKeyInput('')
    setMsg(plainMsg('同步中…'))
    await setSyncSpace(key)
    await reportJoined()
  })

  /** 已經在同步 → 換到另一個空間:這台清空,再下載新空間(舊空間的資料留在雲端) */
  const switchKey = () => run(async () => {
    const previous = currentSpace ?? ''
    if (isCurrentKey(keyInput)) return
    const probe = await checkSpace(keyInput)
    if (probe === null || probe.key === previous) return
    const { key } = probe
    if (!await safeToLeaveSpace('換金鑰')) return
    // 換完這台只剩新金鑰:確認框先把目前這組秀出來,沒抄過的人才回得去
    if (!await confirm({
      title: '換成另一組金鑰？',
      message: `換之前先記下目前的金鑰：\n${previous}\n\n這台會先清空，再下載新空間的資料；目前空間的資料留在雲端，之後輸入這組就能取回。`,
      confirmLabel: '換金鑰',
      destructive: true,
    })) return
    // 確認框開著的時候,背景同步可能剛發現雲端那份被刪了(這台已經改成只存在這台):不能再清掉
    if (await getSyncSpace() !== previous) { stoppedBecauseDeleted('換金鑰'); return }
    await setSyncSpace(key)
    setKeyInput('')
    setShowKey(false)
    setMsg(plainMsg('金鑰已更新，同步中…'))
    await reportJoined()
  })

  /** 停止同步:這台的資料留著(之後再開同步會一起帶上去),雲端那份也還在 */
  const stopSync = () => run(async () => {
    if (!await confirm({
      title: '停止同步？',
      message: '這台的資料留著，之後的變更只存在這台；雲端那份也還在，之後輸入同一組金鑰就能再同步。',
      confirmLabel: '停止同步',
    })) return
    await leaveSyncSpace()
    setMsg(okMsg('已停止同步，資料只存在這台'))
    setKeyOpen(false)
  })

  /**
   * 刪除雲端資料:那組金鑰在雲端的牌組、卡片、複習紀錄全部刪掉,這台的資料留著。
   * current:刪的是目前在同步的這組(刪完這台改成只存在這台,其他裝置下次同步也會停下來);
   * 否則是停止同步前那組、還留在雲端的那份。
   */
  const deleteCloud = (space: string, current: boolean) => run(async () => {
    if (space === '') return
    if (!await confirm({
      title: '刪除雲端資料？',
      message: current
        ? '雲端上這組金鑰的牌組、卡片和複習紀錄會全部刪掉，不能復原。\n\n這台的資料留著，改成只存在這台；用同一組金鑰的其他裝置也會停止同步，各自的資料一樣留著。這組金鑰之後不能再用。'
        : `雲端上金鑰 ${space} 的牌組、卡片和複習紀錄會全部刪掉，不能復原。這台的資料不受影響。\n\n`
          + '還在用這組金鑰的其他裝置也會停止同步，各自的資料留著；這組金鑰之後不能再用。',
      confirmLabel: '刪除雲端資料',
      destructive: true,
    })) return
    setMsg(plainMsg('刪除中…'))
    const r = await deleteCloudData(space)
    if (r !== 'ok') { setMsg(failMsg(cloudDeleteText(r))); return }
    setShowKey(false)
    setMsg(okMsg(current ? '雲端資料已刪除。這台的資料還在，改成只存在這台' : '雲端那份已刪除'))
  })

  /** 舊版自訂的金鑰換成產生的(做法見 replaceLegacyKey) */
  const upgradeKey = () => run(async () => {
    const old = currentSpace ?? ''
    if (old === '' || isStandardSyncKey(old)) return
    if (!await confirm({
      title: '換成新產生的金鑰？',
      message: '舊版自訂的金鑰容易被猜到。會產生一組新金鑰、把資料搬過去，再刪掉舊金鑰在雲端的資料。\n\n其他用舊金鑰的裝置會停止同步：在那台輸入新金鑰、選「一起帶過去」就能接上。',
      confirmLabel: '換成新金鑰',
    })) return
    setMsg(plainMsg('換金鑰中…'))
    const r = await replaceLegacyKey(old)
    if (!r.ok) {
      // 雲端那份已經在別台刪掉了:這台改成只存在這台,syncMessage 講的就是這件事
      if ('sync' in r && r.sync.reason === 'deleted') { setMsg(failMsg(syncMessage(r.sync, ''))); return }
      const why = 'sync' in r ? syncMessage(r.sync, '') : cloudDeleteText(r.deleted)
      setMsg(failMsg(`金鑰沒有換，還是原本那組（${why}）。要換的話，再按一次「換成新產生的金鑰」`))
      return
    }
    setShowKey(true)
    const changed = '已換成新金鑰。記得把新金鑰抄下來（在「同步金鑰」裡看得到），其他裝置要重新輸入這組'
    setMsg(okMsg(r.upload.ok ? changed : `${changed}。資料還沒傳上去：${syncMessage(r.upload, '')}`))
  })

  const doClearLocal = () => run(async () => {
    const space = currentSpace ?? ''
    if (!await safeToLeaveSpace('清空', setResetMsg)) return
    if (!await confirm({
      title: '清空這台的資料？',
      message: '牌組、卡片與複習紀錄會從這台刪除，再用目前的金鑰從雲端重新下載。',
      confirmLabel: '清空並重新下載',
      destructive: true,
    })) return
    if (await getSyncSpace() !== space) { stoppedBecauseDeleted('清空'); return }
    await clearLocalData()
    setResetMsg(plainMsg('本機已清空，重新同步中…'))
    const r = await syncNow()
    setResetMsg(r.ok ? okMsg('已清空並重新同步')
      : r.reason === 'offline' ? plainMsg('本機已清空（目前離線）') : syncedMsg(r, ''))
  })

  const restoreBackup = (file: File) => run(async () => {
    // 先讀檔、看內容對不對,再問要不要還原:選錯檔案不必走到確認那一步,
    // 確認框也能寫出這份備份是哪一天、有多少東西,免得拿舊備份蓋掉新資料
    let json: string
    let info: BackupSummary
    try {
      json = await file.text()
      info = describeBackup(json)
    } catch (err) {
      setBackupMsg(failMsg(`無法還原：${errorText(err)}`))
      return
    }
    const when = info.exportedAt === null ? '' : `備份時間：${new Date(info.exportedAt).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' })}\n`
    if (!await confirm({
      title: '還原這份備份？',
      message: `${when}內容：${info.decks} 副牌組、${info.words} 個字、${info.reviews} 次複習紀錄\n\n`
        + (localOnly ? '這台的資料會變回備份時的樣子。'
          : '這台、雲端和其他裝置都會變回備份時的樣子：備份之後新增的牌組和字會刪掉，之後的複習進度也會不見。'),
      confirmLabel: '還原',
      destructive: true,
    })) return
    try {
      await importBackup(json)
      setBackupMsg(okMsg(localOnly ? '還原完成' : '還原完成，同步中…'))
      if (!localOnly) {
        // 先同步一次:備份推上去,雲端上備份之後才有的東西也會拉回來;再把那些標成刪除推上去
        const r = await syncNow()
        if (!r.ok) {
          setBackupMsg(failMsg(`這台已經還原，但沒連上雲端（${syncMessage(r, '')}）。雲端上備份之後新增的東西可能會同步回來，連上網路後再還原一次。`))
          return
        }
        const pruned = await pruneToBackup(json)
        const r2 = pruned > 0 ? await syncNow() : r
        setBackupMsg(syncedMsg(r2, '還原完成，雲端和其他裝置也會變回備份時的樣子'))
      }
    } catch (err) {
      setBackupMsg(failMsg(`還原失敗：${errorText(err)}`))
    }
  })

  const prepareBackup = () => run(async () => {
    try {
      setBackupMsg(plainMsg('準備備份…'))
      const at = Date.now()
      const text = await exportBackup(at)
      const name = `字卡備份-${new Date(at).toISOString().slice(0, 10)}.json`
      if (isTouchDevice()) {
        setBackupFile({ name, text, at, kb: Math.max(1, Math.round(new Blob([text]).size / 1024)) })
        // 同一塊播報區換字(不是清掉):讀螢幕才會唸,知道還要再按一下
        setBackupMsg(plainMsg('備份檔準備好了，按「儲存備份檔」存到「檔案」或傳給其他 App'))
      } else {
        await download(name, text, 'application/json')
        setBackupMsg(okMsg('已下載備份檔'))
      }
    } catch (err) {
      setBackupMsg(failMsg(`備份失敗：${errorText(err)}`))
    }
  })

  /** 第二步:在這一下點擊裡叫出分享面板。存好(或下載)了這份就用掉了;自己關掉面板的話留著,可以再按 */
  const saveBackup = async (file: { name: string; text: string }) => {
    const how = await download(file.name, file.text, 'application/json')
    if (how === 'cancelled') return
    // 分享面板叫不出來、退回一般下載:主畫面 App 裡可能什麼都沒發生,檔案留著讓人再按一次
    if (how === 'fallback') { setBackupMsg(plainMsg('沒有跳出存檔畫面的話，再按一次「儲存備份檔」')); return }
    setBackupFile(null)
    setBackupMsg(okMsg(how === 'shared' ? '已存好備份檔' : '已下載備份檔'))
  }

  // 準備好之後資料又變了(同步拉到別台的改動、還原、在別的分頁改了):那份檔案已經不是現在的樣子,收回來重新準備。
  // 用同一個時間重新匯出來比 —— 同步推上去只會清掉「待上傳」的標記,備份內容沒變,不用重來
  useEffect(() => {
    if (backupFile === null) return
    let off = false
    let timer = 0
    const check = async () => {
      const now = await exportBackup(backupFile.at)
      if (off || now === backupFile.text) return
      setBackupFile(null)
      setBackupMsg(plainMsg('資料有變動，按「下載完整備份」重新準備'))
    }
    const onChange = (parts: ObservabilitySet) => {
      if (!Object.keys(parts).some((k) => /\/(decks|notes|cards|review_logs|settings)\//.test(k))) return
      clearTimeout(timer)
      timer = window.setTimeout(() => void check(), 300)
    }
    Dexie.on.storagemutated.subscribe(onChange)
    return () => { off = true; clearTimeout(timer); Dexie.on.storagemutated.unsubscribe(onChange) }
  }, [backupFile])

  // 面板裡按的那一列做完就不在了(刪除雲端資料、開始同步、連上金鑰之後整塊換掉,換成新金鑰後那一區收起來):
  // 焦點會掉到 body,放到「完成」。要在換掉之後才看:換掉的是 liveQuery 讀到新空間的那一次重繪,
  // 比動作做完、寫出結果還晚,動作裡排 requestAnimationFrame 常常還沒換
  useEffect(() => {
    if (!keyOpen) return
    const a = document.activeElement
    if (a === null || a === document.body) doneRef.current?.focus()
  }, [keyOpen, localOnly, lastSpace, legacyKey])

  const copyKey = () => {
    if (!currentSpace) return
    const key = currentSpace
    void navigator.clipboard?.writeText(key).then(() => setCopiedKey(key), () => setShowKey(true))
  }

  return (
    <>
      <PageHeader title="設定" />

      {/* 同步放最前面:換裝置、看金鑰、確認有沒有同步,是最常來設定頁做的事。
          結果的播報區一直掛著(空的時候 footer 收成 0 高,見 settings.css),換字才唸得到 */}
      <ListSection header="同步" className="sync-section" withIcons footer={
        <span className={`sync-status${toneClass(msg)}`} role="status" aria-live="polite"><StatusText status={msg} /></span>
      }>
        <div className="row">
          {/* 同步可能在火車上跑好幾秒:只靠按鈕調淡看不出有在動,icon 跟著轉 */}
          <span className={`row-icon${syncing ? ' spinning' : ''}`}><SyncIcon size={17} /></span>
          <span className="row-main">
            <span className="row-title">{localOnly ? '只存在這台裝置' : '同步已開啟'}</span>
            <span className="row-subtitle">
              {localOnly ? '換手機或清掉瀏覽器資料就沒了'
                // 時間不拆開:320 寬時會斷成「今天 上」「午10:13」
                : lastSync ? <>上次同步：<span className="nowrap">{formatWhen(Number(lastSync.value))}</span></> : '還沒同步過'}
            </span>
          </span>
          {!localOnly && (
            // 一直留在畫面上的按鈕,忙碌時用 aria-disabled 不用 disabled(理由見「下載完整備份」):
            // 停用正在按的那顆,鍵盤焦點會掉到頁首;按確認框的「取消」之後焦點也回不到這顆上
            <button type="button" className="btn sm tinted" {...softDisabled(busy, () => void doSync())}
              aria-busy={syncing || undefined}>{syncing ? '同步中…' : '立即同步'}</button>
          )}
        </div>
        {syncError !== undefined && (
          <div className="row"><span className="row-icon danger"><AlertIcon size={17} /></span>
            <span className="row-main"><span className="row-subtitle err">上次同步沒成功：{humanizeSyncError(String(syncError.value))}</span></span>
          </div>
        )}
        <button type="button" className="row" onClick={() => { setKeyInput(''); setAdoptChoice(null); setKeyOpen(true) }}>
          <span className="row-icon"><KeyIcon size={17} /></span>
          <span className="row-main"><span className="row-title">同步金鑰</span></span>
          {/* 不放遮起來的金鑰:那一串圓點 121px 寬又不能縮,320 寬時把「同步金鑰」擠成兩行;金鑰在面板裡看 */}
          <span className="row-value">{localOnly ? '未設定' : currentSpace ? '已設定' : '…'}</span>
          <span className="row-chevron"><ChevronRightIcon /></span>
        </button>
        {legacyKey && (
          <button type="button" className="row" onClick={() => { setKeyInput(''); setAdoptChoice(null); setKeyOpen(true) }}>
            <span className="row-icon danger"><AlertIcon size={17} /></span>
            <span className="row-main"><span className="row-subtitle err">這組是舊版自訂的金鑰，容易被猜到，建議換一組</span></span>
            <span className="row-chevron"><ChevronRightIcon /></span>
          </button>
        )}
      </ListSection>

      <ListSection header="學習" footer={
        <>調高保持率：複習變頻繁、比較不會忘；調低：複習量少、忘得多。預設 90%，可以對照
          <Link to="/stats" className="inline-link">統計頁</Link>的「真實保持率」。</>
      }>
        <div className="row">
          <span className="row-main">
            <span className="row-title">目標保持率</span>
            <span className="row-subtitle">到期時大約還記得的比例</span>
          </span>
          <span className="stepper" role="group" aria-label="目標保持率">
            {/* 到了上下限也只是 aria-disabled:按到 97% 時焦點還在「提高」上,接著按 Shift+Tab 就到「降低」 */}
            <button type="button" aria-label="降低"
              {...softDisabled(busy || retentionPct === null || retentionPct <= MIN_RETENTION_PCT, () => {
                if (retentionPct !== null) void saveRetention(retentionPct - 1)
              })}>−</button>
            <output aria-live="polite">{retentionPct === null ? '…' : `${retentionPct}%`}</output>
            <button type="button" aria-label="提高"
              {...softDisabled(busy || retentionPct === null || retentionPct >= MAX_RETENTION_PCT, () => {
                if (retentionPct !== null) void saveRetention(retentionPct + 1)
              })}>+</button>
          </span>
        </div>
        <label className="row">
          <span className="row-main">
            <span className="row-title">翻面自動唸讀音</span>
            {autoSpeak && lacksJapaneseVoice() !== null && <span className="row-subtitle">{lacksJapaneseVoice()}</span>}
          </span>
          <Switch label="翻面自動唸讀音" checked={autoSpeak} onChange={(v) => {
            setAutoSpeak(v)
            writeAutoSpeak(v)
          }} />
        </label>
        <label className="row">
          <span className="row-main"><span className="row-title">例句的漢字標上假名</span></span>
          <Switch label="例句的漢字標上假名" checked={showRuby} onChange={(v) => {
            setShowRuby(v)
            writeShowRuby(v)
          }} />
        </label>
      </ListSection>

      <ReminderSection />

      <ListSection header="排程參數" footer={
        <>
          用自己的複習紀錄調整排程，複習 {RECOMMENDED_REVIEWS} 次以上比較準；之後每累積一陣子再跑一次。跑的時候會佔滿 CPU 幾秒到一分鐘。
          <span className={`footer-status${toneClass(fsrsMsg)}`} role="status" aria-live="polite"><StatusText status={fsrsMsg} /></span>
        </>
      }>
        <div className="row">
          <span className="row-main"><span className="row-title">目前參數</span></span>
          <span className="row-value">
            {fsrs === undefined ? '…' : fsrs.w === null
              ? '預設'
              : `已最佳化 · ${fsrs.optimized_at === null ? '' : new Date(fsrs.optimized_at).toLocaleDateString('zh-TW')}`}
          </span>
        </div>
        {/* 紀錄還不夠時只淡標題(unavailable):副標題寫的是什麼時候能用,整列調淡只剩 1.81:1。
            用 aria-disabled 不用 disabled:Tab 到得了、讀螢幕唸得到那一句;忙碌時一樣,焦點才不會掉到頁首 */}
        <button type="button" className={`row accent${canOptimize ? '' : ' unavailable'}`}
          {...softDisabled(busy || fsrs === undefined || !canOptimize, () => void optimize())}>
          <span className="row-main">
            <span className="row-title">用我的複習紀錄最佳化</span>
            <span className="row-subtitle">
              {!canOptimize
                ? `再複習 ${MIN_REVIEWS_TO_OPTIMIZE - (logCount ?? 0)} 次後可以用`
                : `目前複習過 ${logCount} 次`}
            </span>
          </span>
        </button>
        {fsrs !== undefined && fsrs.w !== null && (
          <button type="button" className="row accent" {...softDisabled(busy, () => void resetParams())}>還原預設參數</button>
        )}
      </ListSection>

      <ListSection header="外觀">
        <div className="row">
          <Segmented label="外觀" value={theme} options={THEME_OPTIONS}
            onChange={(p) => { setThemePref(p); setTheme(p) }} />
        </div>
        <div className="row">
          <span className="row-title">文字大小</span>
          <Segmented label="文字大小" value={textSize} options={TEXT_SIZES}
            onChange={(size) => { saveTextSize(size); setTextSize(size) }} />
        </div>
      </ListSection>

      <ListSection header="備份" withIcons footer={
        <>
          備份是一個 JSON 檔，包含所有牌組、卡片和複習紀錄。
          <span className={`footer-status${toneClass(backupMsg)}`} role="status" aria-live="polite"><StatusText status={backupMsg} /></span>
        </>
      }>
        {backupFile === null ? (
          // aria-disabled 而不是 disabled:停用正在按的按鈕,鍵盤與讀螢幕的焦點會掉到頁首
          <button type="button" className="row accent" {...softDisabled(busy, () => void prepareBackup())}>
            <span className="row-icon"><DownloadIcon size={17} /></span>下載完整備份
          </button>
        ) : (
          // 同一次點擊裡叫出分享面板(存到「檔案」、AirDrop、傳給別的 App)
          <button type="button" className="row accent" {...softDisabled(busy, () => void saveBackup(backupFile))}>
            <span className="row-icon"><DownloadIcon size={17} /></span>
            <span className="row-main">
              <span className="row-title">儲存備份檔</span>
              <span className="row-subtitle">{backupFile.name} · {backupFile.kb} KB</span>
            </span>
          </button>
        )}
        <label className={`row accent${busy ? ' disabled' : ''}`}>
          <span className="row-icon"><UploadIcon size={17} /></span>從備份還原…
          <input type="file" accept="application/json" className="visually-hidden" disabled={busy} onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) void restoreBackup(f)
          }} />
        </label>
        {/* 沒刪過牌組的人不必看到這一列 */}
        {deletedCount > 0 && (
          <button type="button" className="row" aria-haspopup="dialog" onClick={() => setTrashOpen(true)}>
            <span className="row-icon"><TrashIcon size={17} /></span>
            <span className="row-main"><span className="row-title">最近刪除的牌組</span></span>
            <span className="row-value">{deletedCount} 副</span>
            <span className="row-chevron"><ChevronRightIcon /></span>
          </button>
        )}
      </ListSection>

      {/* 沒分享過的人不必看到這一塊 */}
      {shareCount > 0 && (
        <ListSection header="分享" withIcons>
          <button type="button" className="row" aria-haspopup="dialog" onClick={() => setSharesOpen(true)}>
            <span className="row-icon"><LinkIcon size={17} /></span>
            <span className="row-main"><span className="row-title">分享過的牌組</span></span>
            <span className="row-value">{shareCount} 個連結</span>
            <span className="row-chevron"><ChevronRightIcon /></span>
          </button>
        </ListSection>
      )}

      <ListSection header="關於" withIcons footer={APP_VERSION === '' ? undefined : `版本 ${APP_VERSION}`}>
        <Link to="/guide" className="row">
          <span className="row-icon"><BookIcon size={17} /></span>
          <span className="row-main"><span className="row-title">使用說明</span></span>
          <span className="row-chevron"><ChevronRightIcon /></span>
        </Link>
        {install !== null && (
          <button type="button" className="row accent" onClick={() => void install()}>
            <span className="row-icon"><InstallIcon size={17} /></span>安裝到這台裝置
          </button>
        )}
        {SUPPORT_EMAIL !== '' && (
          <a className="row" href={reportMail(mailInfo)}>
            <span className="row-icon"><MailIcon size={17} /></span>
            <span className="row-main">
              <span className="row-title">回報問題</span>
              {/* 電腦上沒設郵件程式時點了沒反應:看得到地址,可以自己寄 */}
              <span className="row-subtitle">{SUPPORT_EMAIL}</span>
            </span>
          </a>
        )}
        <Link to="/privacy" className="row">
          <span className="row-icon"><ShieldIcon size={17} /></span>
          <span className="row-main"><span className="row-title">隱私權政策</span></span>
          <span className="row-chevron"><ChevronRightIcon /></span>
        </Link>
        <Link to="/terms" className="row">
          <span className="row-icon"><FileIcon size={17} /></span>
          <span className="row-main"><span className="row-title">使用條款</span></span>
          <span className="row-chevron"><ChevronRightIcon /></span>
        </Link>
        <Link to="/licenses" className="row">
          <span className="row-icon"><CodeIcon size={17} /></span>
          <span className="row-main"><span className="row-title">授權與資料來源</span></span>
          <span className="row-chevron"><ChevronRightIcon /></span>
        </Link>
      </ListSection>

      {!localOnly && (
        <ListSection header="進階" footer={
          <>
            資料怪怪的時候用：清掉這台，再用目前的金鑰從雲端重新下載。
            <span className={`footer-status${toneClass(resetMsg)}`} role="status" aria-live="polite"><StatusText status={resetMsg} /></span>
          </>
        }>
          <button type="button" className="row destructive" {...softDisabled(busy, () => void doClearLocal())}>
            清空這台並重新下載
          </button>
        </ListSection>
      )}

      <Sheet open={keyOpen} onClose={closeKeySheet} title="同步金鑰" full dirty={keyUnsent}
        start={<span />}
        end={<button ref={doneRef} type="button" className="btn plain strong" onClick={() => void finishKeySheet()}>完成</button>}>
        {/* 面板開著時底下的頁面是 inert,同步區的播報區唸不到:面板自己要一塊。放在兩種內容外面,
            「產生新金鑰」之後內容整個換掉,這塊還是同一個節點。畫面上那一行不是播報區(不會唸兩次),
            但也不藏起來:結果一直留著,摸到那一行、從按鈕往下滑都要讀得到 */}
        <p className="visually-hidden" aria-live="polite">{msg.text}</p>
        {localOnly ? (
          <div className="key-sheet">
            <p className="key-intro">
              資料目前只存在這台。開始同步後，這台的牌組與紀錄會上傳到你的私人空間；其他裝置輸入同一組金鑰就會同步在一起，不用註冊帳號。上傳哪些資料、怎麼刪除，寫在<Link to="/privacy" className="inline-link">隱私權政策</Link>。
            </p>
            <button type="button" className="btn lg" disabled={busy} onClick={() => void startNewSync()}>
              產生新金鑰並開始同步
            </button>
            <div className="key-or"><span>或輸入在別台用的金鑰</span></div>
            {/* 和首頁的「輸入同步金鑰」同一套:有「貼上」(從 Mac 用接續互通貼過來最快),鍵盤上是「前往」 */}
            <form className="form" onSubmit={(e) => { e.preventDefault(); void useExistingKey() }}>
              <div className="field-row">
                <input value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder="例如 abcd-efgh-jkmn"
                  autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="go" aria-label="已有的同步金鑰" />
                {canPaste && <button type="button" className="btn secondary field-btn" onClick={() => void pasteKey()}>貼上</button>}
              </div>
              {keyLooksOff && <p className="field-hint">這不像字卡產生的金鑰，確定沒打錯？</p>}
              <button type="submit" className="btn lg tinted" disabled={busy || keyInput.trim() === ''}>使用這組金鑰</button>
            </form>
            {msg.text !== '' && <p className={`hint${toneClass(msg)}`}><StatusText status={msg} /></p>}
            {lastSpace ? (
              <ListSection footer="停止同步時，雲端還留著一份，還在用這組金鑰的其他裝置同步的也是這份。刪掉之後這台的資料不受影響，但那些裝置會停止同步，這組金鑰也不能再用。">
                <button type="button" className="row destructive"
                  {...softDisabled(busy, () => void deleteCloud(lastSpace, false))}>刪除之前的雲端資料</button>
              </ListSection>
            ) : null}
          </div>
        ) : (
          <div className="key-sheet">
            <ListSection header="目前的金鑰" footer="換手機或在電腦上用時，輸入這組金鑰。它就是你空間的密碼，別給別人。">
              <div className="row key-row">
                <code className="key-code">{showKey ? currentSpace : maskKey(currentSpace ?? '')}</code>
                <button type="button" className="link" onClick={() => setShowKey(!showKey)}>{showKey ? '隱藏' : '顯示'}</button>
                <button type="button" className="link" onClick={copyKey}>{copiedKey !== null && copiedKey === currentSpace ? '已複製' : '複製'}</button>
              </div>
            </ListSection>
            {msg.text !== '' && <p className={`hint key-msg${toneClass(msg)}`}><StatusText status={msg} /></p>}
            {legacyKey && (
              <ListSection footer="舊版可以自訂金鑰，像這組這樣的字很容易被猜到，猜中的人就能看到、改掉你的牌組。換成產生的金鑰後，舊金鑰在雲端的資料會刪掉。">
                <button type="button" className="row accent" {...softDisabled(busy, () => void upgradeKey())}>換成新產生的金鑰</button>
              </ListSection>
            )}
            <ListSection header="換成另一組金鑰" footer="這台會先清空，再下載那個空間的資料；目前空間的資料留在雲端。">
              {/* 不在 <form> 裡(列要是 .list 的直接子元素,分隔線才畫得出來):return 自己接,和「換成這組」同一個條件 */}
              <div className="row">
                <input value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder="輸入另一組金鑰"
                  autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="go" aria-label="另一組同步金鑰"
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || isImeKey(e)) return
                    e.preventDefault()
                    if (!busy && !cannotSwitch) void switchKey()
                  }} />
                {canPaste && <button type="button" className="link" onClick={() => void pasteKey()}>貼上</button>}
              </div>
              {keyLooksOff && <div className="row"><span className="row-subtitle">這不像字卡產生的金鑰，確定沒打錯？</span></div>}
              <button type="button" className="row accent" {...softDisabled(busy || cannotSwitch, () => void switchKey())}>換成這組</button>
            </ListSection>
            <ListSection footer="停止後這台的資料留著，只是不再同步；雲端那份也還在。">
              <button type="button" className="row destructive" {...softDisabled(busy, () => void stopSync())}>停止同步</button>
            </ListSection>
            <ListSection footer="雲端上這組金鑰的資料會全部刪掉，這台的資料留著、改成只存在這台；其他裝置也會停止同步。分享出去的牌組連結不受影響，要另外收回。">
              <button type="button" className="row destructive"
                {...softDisabled(busy, () => void deleteCloud(currentSpace ?? '', true))}>刪除雲端資料</button>
            </ListSection>
          </div>
        )}
      </Sheet>

      <Sheet open={sharesOpen} onClose={() => setSharesOpen(false)} title="分享過的牌組"
        start={<span />}
        end={<button type="button" className="btn plain strong" onClick={() => setSharesOpen(false)}>完成</button>}>
        <p className="hint">收回之後，連結就打不開了；沒收回的 {SHARE_DAYS} 天後失效。</p>
        <ShareLinks />
      </Sheet>

      <Sheet open={trashOpen} onClose={() => setTrashOpen(false)} title="最近刪除的牌組"
        start={<span />}
        end={<button type="button" className="btn plain strong" onClick={() => setTrashOpen(false)}>完成</button>}>
        <p className="hint">刪掉的牌組留 {TRASH_DAYS} 天，復原時字和複習進度都會回來；過了就救不回來。</p>
        <DeletedDecks />
      </Sheet>

      <ActionSheet open={adoptChoice !== null} onClose={() => setAdoptChoice(null)}
        title="這台已經有牌組了" message="要把這台的資料一起帶進那個空間嗎？"
        actions={adoptChoice === null ? [] : [
          { label: '一起帶過去（合併）', onSelect: () => void finishAdopt(adoptChoice, true) },
          { label: '捨棄這台，改用雲端的', destructive: true, onSelect: () => void finishAdopt(adoptChoice, false) },
        ]} />
    </>
  )
}

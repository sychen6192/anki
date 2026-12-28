import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { importRows } from '../db/importRows'
import { newPerDay } from '../db/queries'
import { DECK_TEMPLATES, TEMPLATE_GROUPS, templateDeck, templateRows, type DeckTemplate } from '../data/templates'
import type { ParsedRow } from '../lib/csv'
import { cardsPerDayInAMonth } from '../lib/fsrs'
import { requestSync } from '../lib/sync'
import { errorText } from '../lib/syncText'
import { SummaryView, summaryText, type ImportResult } from '../components/ImportResult'
import { Sheet } from '../components/Sheet'
import { keyboardFocused, ListSection, Segmented, softDisabled, Switch, useAnnouncer } from '../components/controls'
import { CheckIcon, ChevronRightIcon } from '../components/icons'
import type { DeckRecord } from '../../shared/types'

const PACES = [['5', '5'], ['10', '10'], ['20', '20'], ['30', '30']] as const
type Pace = (typeof PACES)[number][0]

/** 面板裡的單字表:加進來之前先看有哪些字 */
function WordList({ rows }: { rows: ParsedRow[] }) {
  return (
    <section className="list-section">
      <h2 className="list-header">單字</h2>
      <ul className="list template-words">
        {rows.map((r, i) => (
          <li className="row" key={i}>
            <span className="template-word" lang="ja">
              <b>{r.expression}</b>
              {r.reading !== r.expression && <span className="template-reading">{r.reading}</span>}
            </span>
            <span className="template-meaning">{r.meaning}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

interface DetailProps {
  t: DeckTemplate
  /** 之前加過的那一副 */
  added: DeckRecord | undefined
  result: ImportResult | undefined
  error: string | undefined
  /** 正在匯入這一副 / 有別的匯入正在跑 */
  importing: boolean; busy: boolean
  withReverse: boolean; onWithReverse: (v: boolean) => void
  pace: Pace; onPace: (v: Pace) => void
  /** 其他牌組現在一天會出幾個新字 */
  others: number
  focusLink: boolean
  onImport: () => void
}

function TemplateDetail({
  t, added, result, error, importing, busy, withReverse, onWithReverse, pace, onPace, others, focusLink, onImport,
}: DetailProps) {
  const [rows, setRows] = useState<ParsedRow[] | null>(null)
  // 單字表讀不到(離線、又還沒快取好):說一聲就好,上面的「加入」照樣可以再試
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    let off = false
    templateRows(t).then((r) => { if (!off) setRows(r) }, (e: unknown) => { if (!off) setLoadError(errorText(e)) })
    return () => { off = true }
  }, [t])
  const days = Math.ceil((t.count * (withReverse ? 2 : 1)) / Number(pace))
  const total = others + Number(pace)

  return (
    <div className="template-detail">
      <div className="template-about">
        <p>{t.description}</p>
        {/* 一口氣看到幾十個字會以為要全部背完:講清楚每天的量與大概多久 */}
        <p className="hint">
          {t.count} 個字{added === undefined
            && `，每天 ${pace} ${withReverse ? '張新卡（正、反向各算一張）' : '個新字'}，約 ${days} 天學完新字`}
        </p>
      </div>
      {result !== undefined ? <SummaryView result={result} focusLink={focusLink} /> : added !== undefined ? (
        <>
          <p className="template-added"><CheckIcon size={16} />已經加入過了</p>
          <div className="btn-row">
            <Link to={`/deck/${added.id}`} className="btn">打開牌組</Link>
            <button type="button" className="btn secondary" aria-busy={importing} {...softDisabled(busy, onImport)}>
              {importing && <span className="spinner" aria-hidden="true" />}
              {importing ? '匯入中…' : '補上新字和例句'}
            </button>
          </div>
          <p className="hint">範本後來多了新的字或例句，可以補進來；已經有的字和複習進度不會動。</p>
        </>
      ) : (
        <>
          <ListSection footer={`${others > 0 ? `加上其他牌組，一天共 ${total} 個新字。` : ''}一直照這個速度學，一個月後連複習每天大約 ${cardsPerDayInAMonth(total)} 張。`}>
            <div className="row">
              <span className="row-title">每天新字</span>
              <Segmented label="每天學幾個新字" value={pace} options={PACES} onChange={onPace} disabled={busy} />
            </div>
          </ListSection>
          <ListSection footer={t.reverseHint ?? '反向卡：看中文意思，想出日文單字。'}>
            <label className="row">
              <span className="row-main"><span className="row-title">同時建立反向卡</span></span>
              <Switch label="同時建立反向卡" checked={withReverse} onChange={onWithReverse} disabled={busy} />
            </label>
          </ListSection>
          <button type="button" className="btn lg" aria-busy={importing} {...softDisabled(busy, onImport)}>
            {importing && <span className="spinner" aria-hidden="true" />}
            {importing ? '加入中…' : '加入這副牌組'}
          </button>
        </>
      )}
      {error !== undefined && <p className="err" role="alert">匯入失敗：{error}</p>}
      {rows !== null ? <WordList rows={rows} />
        : loadError !== '' ? <p className="hint">{loadError}</p>
        : <p className="hint import-status" role="status"><span className="spinner" aria-hidden="true" />讀取單字表…</p>}
    </div>
  )
}

/**
 * 「範本」分頁:分組列出每一副,點開面板看有哪些字、加進來,結果也顯示在面板裡。
 * busy 用匯入頁的:匯入中不能換分頁(換走再回來會看不到結果)
 */
export function TemplatePicker({ decks, busy, runBusy }: {
  decks: readonly DeckRecord[]; busy: boolean; runBusy: (fn: () => Promise<void>) => Promise<void>
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  const [withReverse, setWithReverse] = useState(false)
  const [pace, setPace] = useState<Pace>('10')
  const others = useLiveQuery(() => newPerDay(decks), [decks]) ?? 0
  const [importing, setImporting] = useState<string | null>(null)
  // 按範本記:匯入途中把面板關掉再打開,照樣看得到那一副的結果或錯誤
  const [results, setResults] = useState<Readonly<Record<string, ImportResult>>>({})
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [focusLink, setFocusLink] = useState(false)
  // 播報區要放在面板裡:面板開著時外面整頁是 inert,讀螢幕唸不到
  const { node: liveRegion, announce } = useAnnouncer()
  const t = DECK_TEMPLATES.find((x) => x.id === openId)

  const importTemplate = (t: DeckTemplate) => {
    const byKeyboard = keyboardFocused()
    void runBusy(async () => {
      setImporting(t.id)
      setErrors(({ [t.id]: _, ...rest }) => rest)
      try {
        const rows = await templateRows(t)
        const added = templateDeck(t, decks)
        // 重音附在範本裡,不必查字典:離線也能加
        const r = await importRows(added === undefined ? { name: t.name, newPerDay: Number(pace) } : { id: added.id }, rows, withReverse, null)
        requestSync() // 匯入完成就推上雲端,不用等下次複習結束
        const result = { summary: { ...r.summary, otherSkipped: 0 }, deckId: r.deckId }
        setFocusLink(byKeyboard)
        setResults((m) => ({ ...m, [t.id]: result }))
        announce(summaryText(result.summary))
      } catch (e) {
        setErrors((m) => ({ ...m, [t.id]: errorText(e) }))
      } finally {
        setImporting(null)
      }
    })
  }

  return (
    <>
      <p className="import-intro">點一副看看有哪些字。單字都有重音、例句和翻譯；每天只會出一小批新字，加入時可以選幾個。</p>
      {TEMPLATE_GROUPS.map((g) => (
        <ListSection key={g.title} header={g.title} footer={g.footer}>
          {g.decks.map((d) => (
            <button key={d.id} type="button" className="row template-row" aria-haspopup="dialog" onClick={() => setOpenId(d.id)}>
              <span className="row-main">
                <span className="row-title">{d.name}</span>
                <span className="row-subtitle template-preview" lang="ja">{d.preview}</span>
              </span>
              {templateDeck(d, decks) !== undefined
                ? <span className="row-value template-has"><CheckIcon size={16} />已加入</span>
                : <span className="row-value">{d.count} 個字</span>}
              <span className="row-chevron"><ChevronRightIcon /></span>
            </button>
          ))}
        </ListSection>
      ))}
      <p className="hint template-source">單字和例句都是字卡自己整理的。「N5」是大概的程度：日本語能力試驗沒有公布官方的單字表。</p>

      <Sheet open={t !== undefined} onClose={() => setOpenId(null)} title={t?.name ?? ''} full
        cancelLabel={t !== undefined && results[t.id] !== undefined ? '完成' : '關閉'}>
        {t !== undefined && (
          <TemplateDetail key={t.id} t={t} added={templateDeck(t, decks)} result={results[t.id]} error={errors[t.id]}
            importing={importing === t.id} busy={busy} withReverse={withReverse} onWithReverse={setWithReverse}
            pace={pace} onPace={setPace} others={others} focusLink={focusLink} onImport={() => importTemplate(t)} />
        )}
        {liveRegion}
      </Sheet>
    </>
  )
}

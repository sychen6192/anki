import { useState, type CSSProperties } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { sortDecks } from '../lib/deckOrder'
import { cardOverview, LEECH_LAPSES, leeches, reviewLogsOf, reviewStats, reviewStatsOf, type Leech } from '../db/queries'
import { startOfToday } from '../lib/queue'
import { dailyAverage } from '../lib/stats'
import { useNow } from '../lib/useNow'
import { readLocal, writeLocal } from '../lib/localStore'
import { getFsrsSettings } from '../lib/fsrsSettings'
import { MIN_REVIEWS_TO_OPTIMIZE } from '../lib/fsrsOptimizer'
import { Loading } from '../components/Loading'
import { DayBars, Donut } from '../components/Charts'
import { ChartIcon, ChevronRightIcon } from '../components/icons'
import { PageHeader, type BackTarget } from '../components/PageHeader'
import { Link } from 'react-router-dom'
import './stats.css'

/** 真實保持率至少要幾次才標偏高偏低、給調整建議 */
const MIN_TONE_SAMPLE = 30

/** 熱力圖顏色:單一色相由淺到深(0 張另外用底色)。
 * 最淺一級從 30% 提到 40%:30% 跟沒複習的灰格只差 1.30:1(深色)、1.34:1(淺色),螢幕調暗就分不出來;
 * 現在相鄰兩級在兩種主題都至少 1.35:1。
 * 用透明度疊在卡片的底色上,不用 color-mix(iOS 16.2 才有):認不得的瀏覽器整張圖會是空的 */
function heatStyle(count: number): CSSProperties {
  if (count === 0) return { background: 'var(--fill)' }
  return { background: 'var(--accent)', opacity: count < 5 ? 0.4 : count < 15 ? 0.62 : count < 30 ? 0.82 : 1 }
}
const HEAT_WEEKS = 17

// 放不下時(不支援 cqi 的 iOS 15、字級放大)先捲到最右邊:一打開先看到這週,往左捲才是比較舊的。
// 放在元件外面,ref 才不會每次重畫都換一個、又把使用者捲到的位置拉回去
function showLatestWeek(el: HTMLDivElement | null) {
  if (el) el.scrollLeft = el.scrollWidth
}

// 上次看的牌組:只存在這台裝置
const DECK_FILTER_KEY = 'stats-deck'

/** 常忘的字最多列幾個、一開始先列幾個 */
const HARD_WORDS = 20
const HARD_WORDS_FIRST = 5

/** 長條圖:過去與未來各畫幾天 */
const BAR_DAYS = 30
// 圖表顏色走設計 token,深色模式才有對應的變體
const C_REVIEWS = 'var(--chart-reviews)'
const C_DUE = 'var(--chart-due)'
const DIST_COLORS = ['var(--c-new)', 'var(--c-learn)', 'var(--c-due-count)']

const TODAY = '今天'
function dayLabel(ts: number, today: number): string {
  if (ts === today) return TODAY
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}
/** 往後第 n 天的起點(用日期加,日光節約那天也對) */
function addDays(start: number, n: number): number {
  const d = new Date(start)
  d.setDate(d.getDate() + n)
  return d.getTime()
}
/** 句子裡的日期:數字前後空一格,「今天」不用 */
const inSentence = (day: string) => (day === TODAY ? day : ` ${day} `)

/** 改完一個字回到這一頁,接著改下一個 */
const BACK: BackTarget = { to: '/stats', label: '統計' }

/**
 * 常忘的字。只列出來沒有用,要說接下來做什麼:硬背通常背不起來,換個記法才有效 —— 點進去就是那個字的編輯畫面。
 * 沒有常忘的字就不佔位置
 */
function HardWords({ words }: { words: Leech[] }) {
  const [all, setAll] = useState(false)
  if (words.length === 0) return null
  const rest = words.length - HARD_WORDS_FIRST
  return (
    <section className="stat-card card">
      <div className="stat-card-head"><h2>常忘的字</h2><span className="stat-card-note">忘過 {LEECH_LAPSES} 次以上</span></div>
      <p className="chart-summary">一直忘的字，換個記法比多背幾次有用：點開來補一句例句，或把意思改成自己好記的說法。</p>
      <ul className="hard-words">
        {(all ? words : words.slice(0, HARD_WORDS_FIRST)).map(({ note, lapses }) => (
          <li key={note.id}>
            <Link className="row" to={`/deck/${note.deck_id}?note=${note.id}`} state={{ back: BACK }}>
              <span className="row-main">
                <span className="hard-word">
                  <span lang="ja">{note.expression}</span>
                  {note.reading !== '' && note.reading !== note.expression && <small lang="ja">{note.reading}</small>}
                </span>
                <span className="row-subtitle">{note.meaning}</span>
              </span>
              <span className="row-value">忘了 {lapses} 次</span>
              <span className="row-chevron"><ChevronRightIcon /></span>
            </Link>
          </li>
        ))}
      </ul>
      {!all && rest > 0 && <button type="button" className="btn plain hard-more" onClick={() => setAll(true)}>再看 {rest} 個</button>}
    </section>
  )
}

export default function StatsPage() {
  const decks = useLiveQuery(async () => sortDecks(await db.decks.filter((d) => !d.deleted).toArray()), [])
  const fsrsSettings = useLiveQuery(() => getFsrsSettings(), [])
  const [deckFilter, setDeckFilter] = useState(() => readLocal(DECK_FILTER_KEY) ?? 'all')
  const now = useNow()
  const today = startOfToday(now)
  // 記住的牌組已經刪了(可能是別台刪的),或只剩一副、篩選選單不出現時,一律看全部:
  // 不然畫面停在某副牌組、卻沒有選單可以換回來
  const activeDeck = decks !== undefined && decks.length > 1 && decks.some((d) => d.id === deckFilter) ? deckFilter : 'all'
  // 數字帶著是哪副牌組的:換篩選的那一下,新的還沒算好,先留著舊的(版面不會閃一下空白)
  const stats = useLiveQuery(async () => {
    if (decks === undefined) return undefined
    const deckIds = activeDeck === 'all' ? decks.map((d) => d.id) : [activeDeck]
    const [reviews, cards, everReviewed, hard] = await Promise.all([
      activeDeck === 'all'
        ? reviewStats(today, HEAT_WEEKS * 7)
        : reviewLogsOf(activeDeck).then((logs) => reviewStatsOf(logs, today, HEAT_WEEKS * 7)),
      cardOverview(deckIds, today, BAR_DAYS),
      db.review_logs.count(),
      leeches(deckIds, HARD_WORDS),
    ])
    return { reviews, cards, everReviewed, hard }
  }, [decks, activeDeck, today])
  if (!decks || !fsrsSettings || !stats) return <Loading />
  const { reviews, cards, everReviewed, hard } = stats

  // 已會 / 先不學的卡不在排程裡:狀態分布與到期預測都不算,另外報數量
  const parked = { known: cards.known, paused: cards.paused }
  const inSchedule = cards.news + cards.learning + cards.review
  const inDeck = inSchedule + parked.known + parked.paused

  // 第一次用:一頁的 0 和空圖表沒有用,直接說下一步
  if (everReviewed === 0 && inDeck === 0 && activeDeck === 'all') {
    return (
      <>
        <PageHeader title="統計" />
        <div className="empty-state">
          <span className="empty-icon"><ChartIcon size={30} /></span>
          <h2>還沒有複習紀錄</h2>
          {/* 分兩段:要做的事自己一行;寫成一段的話 balance 會把「複習」拆在兩行 */}
          <p>先到「牌組」新增或匯入卡片。</p>
          <p>複習幾天之後，這裡就會畫出每天的複習量和接下來要複習的張數。</p>
          <Link to="/" className="btn">去牌組</Link>
        </div>
      </>
    )
  }

  const past = reviews.days.slice(-BAR_DAYS).map((d) => ({ day: dayLabel(d.start, today), count: d.count }))
  const pastCounts = past.map((d) => d.count)

  // 已逾期的卡一律算在今天
  const scheduled = cards.learning + cards.review
  const forecastCounts = cards.forecast
  const forecast = forecastCounts.map((count, i) => ({ day: dayLabel(addDays(today, i), today), count }))
  const { overdue } = cards

  const dist = [
    { name: '新卡', value: cards.news, color: DIST_COLORS[0] },
    { name: '學習中', value: cards.learning, color: DIST_COLORS[1] },
    { name: '已學過', value: cards.review, color: DIST_COLORS[2] },
  ]

  // 真實保持率:三個區間各算一次;篩牌組時已經是該牌組的
  const retentionAll = reviews.retention.all
  const retention = [
    ['7 天', reviews.retention.week],
    ['30 天', reviews.retention.month],
    ['全部', retentionAll],
  ] as const
  const pct = (r: { passed: number; total: number }) =>
    r.total === 0 ? '—' : `${Math.round((r.passed / r.total) * 100)}%`
  const targetPct = Math.round(fsrsSettings.desired_retention * 100)

  const heatDays = reviews.days
  // 讓格子照星期對齊:第一天不是週日就先塞空格,再切成一週一欄
  const heatPad = new Date(heatDays[0].start).getDay()
  const cells: ({ start: number; count: number } | null)[] =
    [...Array<null>(heatPad).fill(null), ...heatDays]
  const weeks: (typeof cells)[] = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  // 每欄第一天所在的月份,和前一欄不同才標。第一欄要是下一欄就換月了就不標,不然「8月9月」擠在一起
  const monthOf = (w: (typeof cells)) => new Date(w.find((d) => d !== null)!.start).getMonth()
  const monthLabel = (i: number): string => {
    const m = monthOf(weeks[i])
    return (i === 0 ? m === monthOf(weeks[1]) : m !== monthOf(weeks[i - 1])) ? `${m + 1}月` : ''
  }

  // 次數太少時的百分比跳動很大(答對 2 次就是 100%):不標偏高偏低、不給調整建議
  const retentionTone = (r: { passed: number; total: number }): '' | 'low' | 'high' => {
    if (r.total < MIN_TONE_SAMPLE) return ''
    const p = (r.passed / r.total) * 100
    return p < targetPct - 5 ? 'low' : p > targetPct + 4 ? 'high' : ''
  }
  const overallTone = retentionTone(retentionAll)
  // 最佳化用的是全部的複習紀錄(設定頁也是數全部):只看篩選的這副牌組,會叫人等一個其實已經能按的按鈕
  const canOptimize = everReviewed >= MIN_REVIEWS_TO_OPTIMIZE

  // 圖表的文字摘要:讀螢幕拿得到數字,手機上也不必一格一格點
  const heatTotal = heatDays.reduce((a, d) => a + d.count, 0)
  const heatActive = heatDays.filter((d) => d.count > 0).length
  const pastTotal = pastCounts.reduce((a, b) => a + b, 0)
  const pastAverage = dailyAverage(reviews.days.map((d) => d.count), BAR_DAYS, reviews.total)
  const pastMax = Math.max(...pastCounts)
  const pastMaxDay = past[pastCounts.indexOf(pastMax)]?.day
  const week = forecastCounts.slice(0, 7).reduce((a, b) => a + b, 0)
  const forecastMax = Math.max(...forecastCounts)
  const forecastMaxDay = forecast[forecastCounts.indexOf(forecastMax)]?.day

  return (
    <>
      <PageHeader title="統計" />
      {decks.length > 1 && (
        <div className="stats-filter">
          <select aria-label="篩選牌組" value={activeDeck}
            onChange={(e) => { setDeckFilter(e.target.value); writeLocal(DECK_FILTER_KEY, e.target.value) }}>
            <option value="all">全部牌組</option>
            {decks.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </div>
      )}

      <div className="stat-grid">
        <div className="stat card"><b>{reviews.today}</b><span>今天複習</span></div>
        <div className="stat card"><b>{reviews.streak}</b><span>連續天數</span></div>
        <div className="stat card"><b>{reviews.total}</b><span>累計複習</span></div>
      </div>

      <section className="stat-card card">
        <div className="stat-card-head">
          <h2>真實保持率</h2>
          <span className="stat-card-note">目標 {targetPct}%</span>
        </div>
        {retentionAll.total === 0 ? (
          <p className="stat-empty">學過的字到期、再答一次之後才開始算。</p>
        ) : (
          <>
            <div className="retention-row">
              {retention.map(([label, r]) => {
                const tone = retentionTone(r)
                return (
                  <div className={`retention${tone ? ` ${tone}` : ''}`} key={label}>
                    {/* 偏低/偏高不只靠顏色:數字旁邊寫出來 */}
                    <b>{pct(r)}{tone && <small>{tone === 'low' ? '偏低' : '偏高'}</small>}</b>
                    <span>{label} · {r.total} 次</span>
                  </div>
                )
              })}
            </div>
            <p className="hint">
              到期時答對的比例，只算學過的字到期時的那一次（共 {retentionAll.total} 次）。
              {retentionAll.total < MIN_TONE_SAMPLE
                ? `次數還少，至少 ${MIN_TONE_SAMPLE} 次比較準，先不用照這個調整。`
                : overallTone === 'low'
                  ? canOptimize
                    ? <>比目標低：可以到<Link to="/settings" className="inline-link">設定</Link>用自己的紀錄最佳化排程。</>
                    : '比目標低：照常複習就好，紀錄多了之後可以到設定用自己的紀錄最佳化排程。'
                  : overallTone === 'high' ? '比目標高：可以把目標調低，少複習一點。' : '在目標附近，不用調整。'}
            </p>
          </>
        )}
      </section>

      <HardWords key={activeDeck} words={hard} />

      <section className="stat-card card heat-card">
        <div className="stat-card-head"><h2>每天複習量</h2><span className="stat-card-note">最近 {HEAT_WEEKS} 週</span></div>
        {/* 摘要直接顯示(和底下兩張長條圖一樣),格子本身就不用再給讀螢幕唸一次 */}
        <p className="chart-summary">
          {heatActive === 0 ? `過去 ${HEAT_WEEKS} 週沒有複習` : `過去 ${HEAT_WEEKS} 週有 ${heatActive} 天複習，共 ${heatTotal} 次`}
        </p>
        <div className="heat-wrap">
          <div className="heatmap" aria-hidden="true" ref={showLatestWeek}
            style={{ '--weeks': weeks.length } as CSSProperties}>
            {weeks.map((w, i) => (
              <div className="heat-week" key={i}>
                <span className="heat-month">{monthLabel(i)}</span>
                {w.map((d, j) => d === null
                  ? <span key={j} className="heat-cell pad" />
                  : (
                    <span key={j} className="heat-cell" style={heatStyle(d.count)}
                      title={`${new Date(d.start).getMonth() + 1}/${new Date(d.start).getDate()} · ${d.count} 次`} />
                  ))}
              </div>
            ))}
          </div>
          {reviews.total > 0 && (
            <div className="heat-legend" aria-hidden="true">
              0 次
              {[0, 3, 8, 20, 40].map((n) => <span key={n} className="heat-cell" style={heatStyle(n)} />)}
              30 次以上
            </div>
          )}
        </div>
      </section>

      <section className="stat-card card">
        <div className="stat-card-head"><h2>過去 30 天</h2><span className="stat-card-note">複習次數</span></div>
        {reviews.total === 0 ? (
          <p className="stat-empty">還沒有複習紀錄。完成第一次複習之後就會出現。</p>
        ) : (
          <>
          <p className="chart-summary">共 {pastTotal} 次，平均每天{pastAverage > 0 && pastAverage < 0.5 ? '不到 1' : ` ${Math.round(pastAverage)}`} 次
            {pastMax > 0 && pastMaxDay !== undefined && `，最多是${inSentence(pastMaxDay)}的 ${pastMax} 次`}</p>
          <DayBars data={past} color={C_REVIEWS} unit="次" label="過去 30 天每天的複習次數" today="end" />
          </>
        )}
      </section>

      <section className="stat-card card">
        <div className="stat-card-head"><h2>未來 30 天</h2><span className="stat-card-note">到期張數</span></div>
        {scheduled === 0 ? (
          <p className="stat-empty">還沒有排程的卡片。新卡複習過一次之後就會排進來。</p>
        ) : (
          <>
          <p className="chart-summary">未來 7 天有 {week} 張到期
            {forecastMax > 0 && forecastMaxDay !== undefined && `，最多是${inSentence(forecastMaxDay)}的 ${forecastMax} 張`}
            {/* 第一根常常特別高:之前沒複習完的都算在今天,講一聲 */}
            {forecastMaxDay === TODAY && overdue > 0 && <span className="nowrap">（含逾期的 {overdue} 張）</span>}</p>
          <DayBars data={forecast} color={C_DUE} unit="張" label="未來 30 天每天到期的張數" today="start" />
          </>
        )}
      </section>

      <section className="stat-card card">
        <div className="stat-card-head"><h2>卡片狀態</h2></div>
        {inDeck === 0 ? (
          <p className="stat-empty">還沒有卡片。到「牌組」右上角的「＋」新增或匯入。</p>
        ) : inSchedule === 0 ? (
          <p className="stat-empty">每張卡都標成已經會了或先不學了。</p>
        ) : (
          <div className="state-dist">
            <Donut parts={dist} />
            <ul className="dist-legend">
              {dist.map((d) => (
                <li key={d.name}><span className="dot" style={{ background: d.color }} />{d.name}<b>{d.value}</b></li>
              ))}
            </ul>
          </div>
        )}
        {(parked.known > 0 || parked.paused > 0) && (
          <p className="hint">
            不含{[parked.known > 0 && `已經會了 ${parked.known} 張`, parked.paused > 0 && `先不學 ${parked.paused} 張`]
              .filter(Boolean).join('、')}（牌組頁可以恢復）。
          </p>
        )}
      </section>
    </>
  )
}

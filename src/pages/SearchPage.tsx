import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { liveNotesOf } from '../db/queries'
import { sortDecks } from '../lib/deckOrder'
import { groupByNote } from '../lib/noteStatus'
import { foldText, searchEntry, searchNotes } from '../lib/search'
import { useNow } from '../lib/useNow'
import { ChevronRightIcon, PlusIcon } from '../components/icons'
import { Loading } from '../components/Loading'
import { NoteLines } from '../components/NoteLines'
import { PageHeader, type BackTarget } from '../components/PageHeader'
import { SearchField } from '../components/SearchField'
import { ActionSheet } from '../components/Sheet'
import './deck.css'

/** 最多列幾個。再多也不會一個一個看,多打一個字比較快 */
const MAX_SHOWN = 100

/**
 * 在所有牌組裡找字:看到一個字想知道加過沒(沒有就直接加)、忘了放在哪一副、想改一個字但不想先想它在哪。
 * 打的字記在瀏覽紀錄的 state,不放網址:點進去改完按上一頁,結果還在;放在網址的話,
 * 重新整理會把它送到伺服器 —— 沒開同步的人,資料說好只在這台
 */
export default function SearchPage() {
  const navigate = useNavigate()
  const { state } = useLocation() as { state: { q?: string } | null }
  const [text, setText] = useState(state?.q ?? '')
  const [picking, setPicking] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  // 帶著字進來的(改完回來、從牌組頁接著找)先看結果,不叫出鍵盤蓋住一半
  useEffect(() => { if (text === '') field.current?.focus({ preventScroll: true }) }, [])
  // 停下來才記:Safari 不讓網頁短時間內一直改瀏覽紀錄(30 秒 100 次,超過會丟錯)。
  // 剛打完就點結果、那一頁又還在畫的話,時間到的時候網址已經換過去了:這時候再記會把那次換頁蓋掉
  useEffect(() => {
    if (text === (state?.q ?? '')) return
    const timer = setTimeout(() => {
      if (window.location.pathname === '/search') navigate('.', { replace: true, state: { q: text } })
    }, 300)
    return () => clearTimeout(timer)
  }, [text])

  const all = useLiveQuery(() => db.transaction('r', [db.decks, db.notes], async () => {
    const decks = sortDecks(await db.decks.filter((d) => !d.deleted).toArray())
    const notes = await Promise.all(decks.map((d) => liveNotesOf(d.id).toArray()))
    return { decks, entries: notes.flat().map(searchEntry) }
  }), [])
  // 打字先畫出來,結果慢半拍沒關係
  const wanted = useDeferredValue(text.trim())
  const q = foldText(wanted)
  const found = useMemo(() => (all === undefined || q === '' ? null : searchNotes(all.entries, q, MAX_SHOWN)), [all, q])
  const ids = found?.notes.map((n) => n.id) ?? []
  const cards = useLiveQuery(async () => groupByNote(
    (await db.cards.where('note_id').anyOf(ids).toArray()).filter((c) => !c.deleted)), [ids.join()])
  const now = useNow()
  const decks = all?.decks ?? []
  const nameOf = new Map(decks.map((d) => [d.id, d.name]))

  const back: BackTarget = { to: '/search', label: '搜尋', state: { q: text } }
  const add = (deckId: string) => navigate(`/deck/${deckId}`, { state: { back, add: wanted } })
  const summary = found === null ? ''
    : found.total === 0 ? `找不到「${wanted}」`
      : found.total > MAX_SHOWN ? `找到 ${found.total} 個字，先列最像的 ${MAX_SHOWN} 個` : `找到 ${found.total} 個字`

  return (
    <>
      <PageHeader title="搜尋" back={{ to: '/', label: '牌組' }} />
      <div className="list-tools search-page-tools">
        <SearchField ref={field} label="搜尋所有牌組" value={text} onChange={setText} />
      </div>
      {/* 一直掛著、只換字:讀螢幕才會唸出找到幾個 */}
      <p className={`search-summary${found?.total === 0 ? ' none' : ''}`} role="status">{summary}</p>
      {all === undefined ? <Loading /> : all.entries.length === 0 ? (
        <div className="empty-state">
          <p>還沒有單字可以找。</p>
          <Link to="/" className="btn">回牌組</Link>
        </div>
      ) : found === null ? (
        <p className="hint search-hint">所有牌組的單字、讀音、意思和例句都會找。打平假名也找得到片假名的字。</p>
      ) : found.total === 0 ? (
        <div className="search-add">
          <button className="btn tinted" onClick={() => { if (decks.length === 1) add(decks[0].id); else setPicking(true) }}>
            <PlusIcon size={18} />新增這個字
          </button>
        </div>
      ) : (
        <ul className="list note-list">
          {found.notes.map((n) => (
            <li key={n.id}>
              <Link className="row note-row" to={`/deck/${n.deck_id}?note=${n.id}`} state={{ back }}>
                <span className="row-main">
                  <NoteLines note={n} cards={cards?.get(n.id)} now={now} q={q} />
                  {decks.length > 1 && <span className="row-subtitle">{nameOf.get(n.deck_id)}</span>}
                </span>
                <span className="row-chevron"><ChevronRightIcon /></span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <ActionSheet open={picking} onClose={() => setPicking(false)} title={`「${wanted}」要加到哪一副？`}
        actions={decks.map((d) => ({ label: d.name, onSelect: () => add(d.id) }))} />
    </>
  )
}

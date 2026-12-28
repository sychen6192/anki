import { useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { deletedDecks, restoreDeck, type DeletedDeck } from '../db/repo'
import { requestSync } from '../lib/sync'
import { errorText } from '../lib/syncText'
import { useBusy } from '../lib/useBusy'
import { ListSection, keyboardFocused, softDisabled } from './controls'

const shortDate = (ts: number) => {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/** 最近刪除的牌組,可以一副一副復原(字、複習進度都回來)。沒有時不佔位置 */
export function DeletedDecks() {
  const decks = useLiveQuery(() => deletedDecks(), [])
  const [busy, run] = useBusy()
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: '' })
  const boxRef = useRef<HTMLDivElement>(null)

  const restore = (d: DeletedDeck) => run(async () => {
    const byKeyboard = keyboardFocused()
    try {
      const words = await restoreDeck(d.id)
      requestSync()
      setStatus({ text: `已復原「${d.name}」，${words} 個字都回來了` })
      // 那一列不見了,鍵盤焦點先停在這一塊,不掉到頁首
      if (byKeyboard) requestAnimationFrame(() => boxRef.current?.focus({ preventScroll: true }))
    } catch (e) {
      setStatus({ text: `沒有復原：${errorText(e)}`, error: true })
    }
  })

  // 復原最後一副之後,結果那行還要唸得到、看得到
  if (decks === undefined || (decks.length === 0 && status.text === '')) return null
  return (
    <div ref={boxRef} tabIndex={-1} className="deleted-decks">
      <ListSection footer={<span role="status" className={status.error ? 'err' : undefined}>{status.text}</span>}>
        {decks.length === 0
          ? <div className="row"><span className="row-subtitle">沒有了</span></div>
          : decks.map((d) => (
            <div className="row" key={d.id}>
              <span className="row-main">
                <span className="row-title">{d.name}</span>
                <span className="row-subtitle">{shortDate(d.at)} 刪除 · {d.words} 個字</span>
              </span>
              <button type="button" className="link" aria-label={`復原「${d.name}」`}
                {...softDisabled(busy, () => void restore(d))}>復原</button>
            </div>
          ))}
      </ListSection>
    </div>
  )
}

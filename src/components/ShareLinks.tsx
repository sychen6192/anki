import { useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { forgetShare, listMyShares, type MyShare } from '../db/myShares'
import { revokeShare } from '../lib/share'
import { errorText } from '../lib/syncText'
import { useBusy } from '../lib/useBusy'
import { useConfirm } from './Confirm'
import { ListSection, keyboardFocused, softDisabled } from './controls'

const shortDate = (ts: number) => {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * 這台分享出去、還打得開的連結,可以一個一個收回。給 deckId 就只列那一副(標題不必再寫牌組名)。
 * 沒有連結時不佔位置
 */
export function ShareLinks({ deckId, onRevoked }: { deckId?: string; onRevoked?: (code: string) => void }) {
  const shares = useLiveQuery(() => listMyShares(), [])?.filter((s) => deckId === undefined || s.deckId === deckId)
  const [busy, run] = useBusy()
  const confirm = useConfirm()
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: '' })
  const boxRef = useRef<HTMLDivElement>(null)

  const revoke = (s: MyShare) => run(async () => {
    const byKeyboard = keyboardFocused()
    if (!await confirm({
      title: '收回這個連結？',
      message: '之後打開連結會說找不到這個分享。已經匯入的朋友不受影響。',
      confirmLabel: '收回',
      destructive: true,
    })) return
    setStatus({ text: '收回中…' })
    try {
      await revokeShare(s.code, s.token)
      await forgetShare(s.code)
      setStatus({ text: '已收回連結' })
      // 那一列不見了,鍵盤焦點先停在這一塊,不掉到頁首
      if (byKeyboard) requestAnimationFrame(() => boxRef.current?.focus({ preventScroll: true }))
      onRevoked?.(s.code)
    } catch (e) {
      setStatus({ text: `沒有收回：${errorText(e)}`, error: true })
    }
  })

  // 收回最後一個之後,結果那行還要唸得到、看得到
  if (shares === undefined || (shares.length === 0 && status.text === '')) return null
  return (
    <div ref={boxRef} tabIndex={-1} className="share-links">
      <ListSection header="還打得開的連結" footer={
        <span role="status" className={status.error ? 'err' : undefined}>{status.text}</span>
      }>
        {shares.length === 0
          ? <div className="row"><span className="row-subtitle">沒有了</span></div>
          : shares.map((s) => (
            <div className="row" key={s.code}>
              <span className="row-main">
                <span className="row-title">{deckId === undefined ? s.name : `${shortDate(s.at)} 分享`}</span>
                <span className="row-subtitle">{deckId === undefined && `${shortDate(s.at)} 分享 · `}{s.words} 個字</span>
              </span>
              <button type="button" className="link danger" aria-label={`收回 ${shortDate(s.at)} 分享的「${s.name}」`}
                {...softDisabled(busy, () => void revoke(s))}>收回</button>
            </div>
          ))}
      </ListSection>
    </div>
  )
}

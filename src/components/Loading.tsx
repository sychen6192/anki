import { useEffect, useState } from 'react'

/**
 * 載入指示器。前 150ms 什麼都不畫 —— 資料通常在那之前就到了,
 * 立刻畫轉圈只會變成一閃而過的雜訊;真的等比較久時才需要告訴使用者「還在跑」。
 * 等了 10 秒多半是卡住了(iPhone 的資料庫偶爾打開之後沒有回應,重新載入就好):給一顆按鈕,不必去滑掉 App
 */
export function Loading({ label = '載入中' }: { label?: string }) {
  const [stage, setStage] = useState<'quiet' | 'spinning' | 'stuck'>('quiet')
  useEffect(() => {
    const ids = [setTimeout(() => setStage('spinning'), 150), setTimeout(() => setStage('stuck'), 10_000)]
    return () => ids.forEach(clearTimeout)
  }, [])
  if (stage === 'quiet') return null
  return (
    <>
      <div className="loading" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>{label}…</span>
      </div>
      {stage === 'stuck' && (
        <div className="loading-stuck">
          <p className="hint">比平常久，可能卡住了。</p>
          <button type="button" className="btn secondary" onClick={() => window.location.reload()}>重新載入</button>
        </div>
      )}
    </>
  )
}

import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ChevronLeftIcon } from './icons'
import { onPageScroll, pageScrollTop, scrollPageTo } from '../lib/scroller'

/** 返回哪裡。state:回去時一起帶上的瀏覽紀錄 state(例如搜尋頁打到一半的字) */
export interface BackTarget { to: string; label: string; state?: unknown }

interface Props {
  title: ReactNode
  /** 導覽列中間的小標題(捲動後出現);預設跟大標題一樣 */
  shortTitle?: string
  /** 返回上一層:{ to: '/', label: '牌組' } */
  back?: BackTarget
  /** 導覽列左側另外放的東西(例如批次選取時的「取消」),有 back 時不顯示 */
  leading?: ReactNode
  /** 導覽列右側的圖示鈕 */
  actions?: ReactNode
  subtitle?: ReactNode
  /** 瀏覽器分頁、歷史紀錄上的標題;預設照小標題。首頁給空字串,只寫「字卡」 */
  docTitle?: string
}

/** 瀏覽器分頁的標題:「設定 – 字卡」。開好幾個分頁、看歷史紀錄時才分得出是哪一頁 */
export function useDocTitle(title: string): void {
  useEffect(() => { document.title = title === '' ? '字卡' : `${title} – 字卡` }, [title])
}

/**
 * iOS 樣式的頁首:上面一條黏在頂端的導覽列(返回、動作),下面大標題。
 * 大標題捲到導覽列底下後,導覽列中間才浮出小標題。
 * 回傳 fragment:導覽列要是 .page 的直接子元素,sticky 才黏得住整頁。
 */
export function PageHeader({ title, shortTitle, back, leading, actions, subtitle, docTitle }: Props) {
  const [scrolled, setScrolled] = useState(false)
  const short = shortTitle ?? (typeof title === 'string' ? title : '')
  useDocTitle(docTitle ?? short)
  useEffect(() => {
    const onScroll = () => setScrolled(pageScrollTop() > 34)
    onScroll()
    return onPageScroll(onScroll)
  }, [])

  return (
    <>
      <div className={`nav-bar${scrolled ? ' scrolled' : ''}`}>
        <div className="nav-bar-side">
          {back ? (
            <Link to={back.to} state={back.state} className="back-btn"><ChevronLeftIcon size={24} />{back.label}</Link>
          ) : leading}
        </div>
        {/* 捲下去才出現的小標題:點它捲回頂端(頁面在內層捲,iPhone 點狀態列捲回頂端不管用) */}
        <div className="nav-bar-title" aria-hidden="true" onClick={() => { if (scrolled) scrollPageTo(0, true) }}>
          {short}
        </div>
        <div className="nav-bar-side end">{actions}</div>
      </div>
      <h1 className="large-title">{title}</h1>
      {subtitle !== undefined && <div className="page-subtitle">{subtitle}</div>}
    </>
  )
}

import type { ReactNode } from 'react'
import { OPERATOR_NAME, SUPPORT_EMAIL } from '../lib/about'
import { PageHeader } from './PageHeader'
import '../pages/guide.css'

/** 隱私權政策、使用條款共用的版面:和使用說明同一套卡片 */
export function LegalPage({ title, updated, children }: { title: string; updated: string; children: ReactNode }) {
  return (
    <>
      <PageHeader title={title} back={{ to: '/settings', label: '設定' }} subtitle={`最後更新：${updated}`} />
      {children}
    </>
  )
}

/** 聯絡方式。部署時沒設信箱就整塊不顯示(見 lib/about.ts) */
export function LegalContact({ children }: { children: ReactNode }) {
  if (SUPPORT_EMAIL === '') return null
  return (
    <section className="guide-card card">
      <h2>聯絡我們</h2>
      {OPERATOR_NAME !== '' && <p>{OPERATOR_NAME}</p>}
      <p>{children} <a className="inline-link" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>。</p>
    </section>
  )
}

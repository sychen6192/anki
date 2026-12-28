import type { ReactNode } from 'react'

/** 連到別的網站:另開分頁,不讓對方拿到這一頁的網址 */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return <a className="inline-link" href={href} target="_blank" rel="noreferrer">{children}</a>
}

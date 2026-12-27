import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 開發伺服器不套 public/_headers:在頁面裡加了 inline script 或外部網址,開發時都正常,上線才被 CSP 擋掉。
const headers = readFileSync('public/_headers', 'utf8')
const html = readFileSync('index.html', 'utf8').replace(/<!--[\s\S]*?-->/g, '')
const csp = /Content-Security-Policy: (.*)/.exec(headers)![1]

describe('安全性標頭', () => {
  it('index.html 沒有 CSP 會擋掉的東西:inline script、行內事件、行內樣式、外部資源', () => {
    for (const [, attrs, body] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
      expect(attrs).toContain('src="/')
      expect(body.trim()).toBe('')
    }
    expect(html).not.toMatch(/\son\w+=|\sstyle=|<style/)
    expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//)
  })

  it('CSP 只准自己的程式碼,wasm 跑得起來,不准別的網站嵌入', () => {
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';")
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain("'unsafe-inline'")
    expect(csp).not.toContain("'unsafe-eval'")
  })

  it('Cloudflare 的 _headers 一行最多 2000 字', () => {
    for (const line of headers.split('\n')) expect(line.length).toBeLessThan(2000)
  })
})

import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 支援到 iOS 15.4、Chrome 92、Firefox 98。值裡有它們不認得的單位,那一條宣告就整條無效(字變小、高度塌掉),
// 而瀏覽器測試跑的是最新的 Chromium,看不出來 —— 所以規定只能寫在有備案的地方
const root = new URL('../src/', import.meta.url)
const css = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.css'))
  .map((f) => ({ file: f, text: readFileSync(new URL(f, root), 'utf8').replace(/\/\*[^]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')) }))

/** 每條宣告,連同它外面的 @supports 條件 */
function declarations({ file, text }: { file: string; text: string }) {
  const out: { at: string; decl: string; supports: string }[] = []
  const stack: string[] = []
  let from = 0
  for (const m of text.matchAll(/[{};]/g)) {
    const part = text.slice(from, m.index).trim()
    from = m.index + 1
    if (m[0] === '{') { stack.push(part); continue }
    if (part !== '') out.push({ at: `${file}:${text.slice(0, m.index).split('\n').length}`, decl: part, supports: stack.filter((s) => s.startsWith('@supports')).join(' ') })
    if (m[0] === '}') stack.pop()
  }
  return out
}
const all = css.flatMap(declarations)

describe('比較新的 CSS 單位都有備案', () => {
  it('讀得到樣式', () => { expect(all.length).toBeGreaterThan(500) })

  it('動態視窗高度(dvh)只寫在 --screen-h', () => {
    expect(all.filter((d) => /\d[dsl]v[hw]\b/.test(d.decl) && !d.decl.startsWith('--screen-h:'))).toEqual([])
    expect(all.filter((d) => d.decl.startsWith('--screen-h:') && d.supports.includes('not (height: 1dvh)'))).toHaveLength(1)
  })

  it('依容器寬度(cqi)只寫在 --card-w,或包在 @supports (width: 1cqi) 裡', () => {
    const guarded = (d: typeof all[number]) => d.supports.includes('@supports (width: 1cqi)') || d.decl.startsWith('--card-w:')
    expect(all.filter((d) => /\dcq(i|w|b|h|min|max)\b/.test(d.decl) && !guarded(d))).toEqual([])
    expect(all.filter((d) => d.decl.startsWith('--card-w:') && d.supports.includes('not (width: 1cqi)'))).toHaveLength(1)
  })
})

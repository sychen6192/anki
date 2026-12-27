import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 主程式跑不起來時說原因的那一段。真的打不開時的樣子在 e2e/broken.spec.ts
const boot = readFileSync('public/boot.js', 'utf8')

describe('public/boot.js', () => {
  it('只用很舊的語法:用了新的,太舊的瀏覽器連這一支都看不懂,又是一片空白', () => {
    const code = boot.replace(/^\s*\/\/.*$/gm, '').replace(/\/\/ .*$/gm, '')
    expect(code).not.toMatch(/=>|`|\b(?:let|const|class|async|await|import|export)\b|\?\.|\?\?|\.\.\.[\w[(]/)
  })

  it('說的瀏覽器版本和打包的 TARGET、README 一致', () => {
    const target = Object.fromEntries([.../const TARGET = \[(.*)\]/.exec(readFileSync('vite.config.ts', 'utf8'))![1]
      .matchAll(/'([a-z]+)([\d.]+)'/g)].map((m) => [m[1], m[2]]))
    expect(Object.keys(target).sort()).toEqual(['chrome', 'edge', 'firefox', 'ios', 'safari'])
    expect(target.edge).toBe(target.chrome)
    const readme = /### 支援的瀏覽器\n([\s\S]*?)\n### /.exec(readFileSync('README.md', 'utf8'))![1]
    for (const [text, sep] of [[boot, '、'], [readme, '、']] as const) {
      expect(text).toContain(`iOS ${target.ios} 以上`)
      expect(text).toMatch(new RegExp(`Chrome(?: 或|${sep}) ?Edge ${target.chrome}`))
      expect(text).toContain(`Firefox ${target.firefox}`)
      expect(text).toContain(`Safari ${target.safari} 以上`)
    }
  })
})

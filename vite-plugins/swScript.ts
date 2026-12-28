import { createHash } from 'node:crypto'
import { build, type Plugin, type PluginOption } from 'vite'

/**
 * 把 service worker 要用的程式(src/sw/)打包成一個檔案,給 workbox 產生的 sw.js 用 importScripts 載入。
 * 另外打包:importScripts 只吃一般的 script(不能是 ES module),也不能和主程式共用切開的 chunk。
 * 檔名帶內容的雜湊:內容一變 sw.js 就跟著變,瀏覽器才知道有新版。
 */
export async function swScript(entry: string, target: string[], plugins: PluginOption[] = []): Promise<{ fileName: string; plugin: Plugin }> {
  const out = await build({
    configFile: false,
    logLevel: 'warn',
    plugins,
    build: {
      target,
      write: false,
      lib: { entry, formats: ['iife'], name: 'reminder' },
      // 動態 import 的模組包成「叫到才執行」的函式:sw.js 每次被叫醒都要載入這個檔案,用不到的不要先跑
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((o) => ('output' in o ? o.output : [])).filter((f) => f.type === 'chunk')
  if (chunks.length !== 1) throw new Error(`${entry} 應該打包成一個檔案,結果是 ${chunks.length} 個`)
  const { code } = chunks[0]
  const fileName = `sw-reminder-${createHash('sha256').update(code).digest('hex').slice(0, 8)}.js`
  return {
    fileName,
    plugin: { name: 'sw-script', apply: 'build', generateBundle() { this.emitFile({ type: 'asset', fileName, source: code }) } },
  }
}

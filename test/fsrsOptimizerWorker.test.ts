import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// 真的 wasm 要瀏覽器才跑得起來;這裡只驗 worker 起不來的時候會不會自己說出來
const pool = vi.hoisted(() => ({ start: (): Promise<void> => Promise.resolve() }))
vi.mock('fsrs-browser/fsrs_browser_bg.wasm?url', () => ({ default: 'fsrs.wasm' }))
vi.mock('fsrs-browser', () => ({
  default: () => Promise.resolve({ memory: { buffer: new ArrayBuffer(8) } }),
  initThreadPool: () => pool.start(),
  Progress: { new: () => ({ pointer: () => 0 }) },
  Fsrs: class { computeParameters() { return Float32Array.from([1, 2]) } },
}))

const posted: { type: string }[] = []
let onMessage: (e: unknown) => Promise<void>
const run = () => onMessage({ data: { ratings: new Uint32Array(), deltaTs: new Uint32Array(), lengths: new Uint32Array() } })

beforeEach(async () => {
  vi.useFakeTimers()
  posted.length = 0
  vi.stubGlobal('Worker', class {})
  vi.stubGlobal('self', {
    addEventListener: (_: string, fn: typeof onMessage) => { onMessage = fn },
    postMessage: (m: { type: string }) => { posted.push(m) },
  })
  vi.resetModules()
  await import('../src/lib/fsrsOptimizer.worker')
})
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('最佳化的 worker', () => {
  it('執行緒起得來:照常算完', async () => {
    pool.start = () => Promise.resolve()
    await run()
    expect(posted.map((m) => m.type)).toEqual(['progress', 'done'])
  })

  it('執行緒永遠不回應(iOS 15.5–16.3):20 秒後說跑不動,不會一直停在「最佳化中」', async () => {
    pool.start = () => new Promise(() => {})
    const done = run()
    await vi.advanceTimersByTimeAsync(19_000)
    expect(posted).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    await done
    expect(posted).toEqual([{ type: 'unsupported' }])
  })

  it('worker 裡不能再開 worker(iOS 15.4):馬上說,不下載 wasm', async () => {
    vi.stubGlobal('Worker', undefined)
    await run()
    expect(posted).toEqual([{ type: 'unsupported' }])
  })
})

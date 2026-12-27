import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Dexie from 'dexie'
import { db } from '../src/db/db'
import { createDeck, createNote } from '../src/db/repo'
import { showBadge } from '../src/lib/badge'
import { readLocal, writeLocal } from '../src/lib/localStore'
import { isStorageFull, keepStorage } from '../src/lib/storage'
import { errorText } from '../src/lib/syncText'

beforeEach(async () => {
  await db.transaction('rw', db.tables, async () => { for (const t of db.tables) await t.clear() })
})
afterEach(() => vi.unstubAllGlobals())

describe('請瀏覽器留著資料', () => {
  const stub = (persisted: boolean) => {
    const persist = vi.fn(async () => true)
    vi.stubGlobal('navigator', { userAgent: '', storage: { persist, persisted: async () => persisted } })
    return persist
  }
  it('還沒答應過才問', async () => {
    const asked = stub(false)
    await keepStorage('Chrome/140')
    expect(asked).toHaveBeenCalledTimes(1)
    const already = stub(true)
    await keepStorage('Chrome/140')
    expect(already).not.toHaveBeenCalled()
  })
  it('Firefox 會跳視窗問人,不問', async () => {
    const persist = stub(false)
    await keepStorage('Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/143.0')
    expect(persist).not.toHaveBeenCalled()
  })
  it('不支援、被擋都不影響使用', async () => {
    vi.stubGlobal('navigator', { userAgent: '' })
    await expect(keepStorage('x')).resolves.toBeUndefined()
    vi.stubGlobal('navigator', { userAgent: '', storage: { persist: vi.fn(), persisted: async () => { throw new Error('blocked') } } })
    await expect(keepStorage('x')).resolves.toBeUndefined()
  })
})

describe('空間滿了', () => {
  const quota = Object.assign(new Error('full'), { name: 'QuotaExceededError' })
  it('瀏覽器的錯誤、被 Dexie 包起來的都認得', () => {
    expect(isStorageFull(quota)).toBe(true)
    // 交易因為空間滿了中止:Dexie 給的是 AbortError,原因在 inner
    const wrapped = Object.assign(new Dexie.AbortError('Transaction aborted'), { inner: quota })
    expect(isStorageFull(wrapped)).toBe(true)
    expect(isStorageFull(new Error('x'))).toBe(false)
    expect(isStorageFull(null)).toBe(false)
    expect(isStorageFull('QuotaExceededError')).toBe(false)
  })
  it('自己包自己的錯誤不會繞不出來', () => {
    const loop = Object.assign(new Error('loop'), { inner: null as unknown })
    loop.inner = loop
    expect(isStorageFull(loop)).toBe(false)
  })
  it('畫面上講的是怎麼辦,不是英文的錯誤名稱', () => {
    expect(errorText(quota)).toBe('這台裝置的空間滿了，沒有存進去；清出一點空間再試一次')
  })
})

describe('這台裝置自己的小設定', () => {
  it('存得進去、拿得掉', () => {
    const m = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    })
    expect(readLocal('a')).toBeNull()
    writeLocal('a', '1')
    expect(readLocal('a')).toBe('1')
    writeLocal('a', null)
    expect(readLocal('a')).toBeNull()
  })
  it('瀏覽器擋下網站資料時(連讀都會丟錯)當作沒存過', () => {
    const denied = () => { throw new Error('SecurityError') }
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied, removeItem: denied })
    expect(readLocal('a')).toBeNull()
    expect(() => { writeLocal('a', '1'); writeLocal('a', null) }).not.toThrow()
  })
})

describe('圖示上的數字', () => {
  const stub = (standalone: boolean) => {
    const calls: (number | 'clear')[] = []
    vi.stubGlobal('matchMedia', () => ({ matches: standalone }))
    vi.stubGlobal('navigator', {
      setAppBadge: async (n: number) => { calls.push(n) },
      clearAppBadge: async () => { calls.push('clear') },
    })
    return calls
  }
  it('裝成 App 才設;背完就拿掉', async () => {
    const app = stub(true)
    await showBadge(12)
    await showBadge(0)
    expect(app).toEqual([12, 'clear'])
    const tab = stub(false)
    await showBadge(12)
    expect(tab).toEqual([])
  })
  it('沒有權限(iPhone 還沒允許通知)不丟錯', async () => {
    stub(true)
    vi.stubGlobal('navigator', { setAppBadge: async () => { throw new Error('NotAllowedError') } })
    await expect(showBadge(3)).resolves.toBeUndefined()
  })
})

describe('更新之後還開著的舊分頁', () => {
  it('舊程式寫進來、少了例句欄的字,讀的時候補成空字串', async () => {
    const deck = await createDeck('N5')
    const note = await createNote(deck.id, { expression: '猫', reading: 'ねこ', meaning: '貓', accent: '1', reversed: false })
    const { example: _drop, ...old } = (await db.notes.get(note.id))!
    await db.notes.put(old as never)
    // 直接看資料庫:真的沒有這一欄(不是寫入時就補上了)
    const raw = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const r = db.backendDB().transaction('notes').objectStore('notes').get(note.id)
      r.onsuccess = () => resolve(r.result as Record<string, unknown>)
      r.onerror = () => reject(r.error)
    })
    expect('example' in raw).toBe(false)
    expect((await db.notes.get(note.id))!.example).toBe('')
    expect((await db.notes.toArray())[0].example).toBe('')
    expect((await db.notes.where({ deck_id: deck.id }).toArray())[0].example).toBe('')
  })
})

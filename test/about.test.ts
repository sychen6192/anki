import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db/db'
import { createDeck, createNote } from '../src/db/repo'
import { diagnostics, mailto } from '../src/lib/about'

beforeEach(async () => {
  await db.transaction('rw', db.tables, async () => { for (const t of db.tables) await t.clear() })
})
afterEach(() => vi.unstubAllGlobals())

describe('回報問題的信', () => {
  it('附環境資訊,不附同步金鑰和單字內容', async () => {
    const deck = await createDeck('秘密牌組')
    await createNote(deck.id, { expression: '猫', reading: 'ねこ', meaning: '貓', accent: '1', reversed: false })
    await db.meta.put({ key: 'sync_space', value: 'abcd-efgh-jkmn' })
    await db.meta.put({ key: 'sync_error', value: 'push failed: 500' })
    const text = await diagnostics('TestBrowser/1.0')
    expect(text).toContain('TestBrowser/1.0')
    expect(text).toContain('1 副牌組、1 個字、0 次複習')
    expect(text).toContain('已開啟')
    expect(text).toContain('push failed: 500')
    expect(text).toContain('提醒：沒有打開')
    expect(text).not.toMatch(/abcd|efgh|秘密|猫|貓/)
  })

  it('mailto 的主旨與內容有跳脫,換行是 CRLF', () => {
    const url = mailto('help@example.com', '字卡 & 問題?', 'a=1\nb')
    expect(url).toBe(`mailto:help@example.com?subject=${encodeURIComponent('字卡 & 問題?')}&body=a%3D1%0D%0Ab`)
    expect(new URL(url).searchParams.get('subject')).toBe('字卡 & 問題?')
  })
})

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../src/db/db'
import { forgetShare, listMyShares, rememberShare, type MyShare } from '../src/db/myShares'
import { SHARE_DAYS } from '../shared/limits'

const share = (code: string, over: Partial<MyShare> = {}): MyShare =>
  ({ code, token: `t-${code}`, deckId: 'd1', name: '動詞', words: 50, at: Date.now(), ...over })

beforeEach(() => db.meta.clear())

describe('分享過的連結', () => {
  it('新的在前;收回的拿掉,沒有了就不留空的一列', async () => {
    await rememberShare(share('a', { at: Date.now() - 1000 }))
    await rememberShare(share('b'))
    expect((await listMyShares()).map((s) => s.code)).toEqual(['b', 'a'])
    await forgetShare('b')
    expect((await listMyShares()).map((s) => s.code)).toEqual(['a'])
    await forgetShare('a')
    expect(await db.meta.count()).toBe(0)
  })

  it('伺服器已經清掉的(過期)不列', async () => {
    await rememberShare(share('old', { at: Date.now() - SHARE_DAYS * 86400_000 }))
    await rememberShare(share('new'))
    expect((await listMyShares()).map((s) => s.code)).toEqual(['new'])
  })

  it('同時記兩筆,兩筆都在', async () => {
    await Promise.all([rememberShare(share('a')), rememberShare(share('b'))])
    expect((await listMyShares()).map((s) => s.code).sort()).toEqual(['a', 'b'])
  })

  it('存的東西壞了就當成沒有', async () => {
    await db.meta.put({ key: 'my_shares', value: '{oops' })
    expect(await listMyShares()).toEqual([])
    await rememberShare(share('a'))
    expect((await listMyShares()).map((s) => s.code)).toEqual(['a'])
  })
})

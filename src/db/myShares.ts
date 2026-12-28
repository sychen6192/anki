import { SHARE_DAYS } from '../../shared/limits'
import { db } from './db'

/** 這台分享過的牌組。憑證(token)只有這台有,所以也只有這台收得回來;存在 meta,不同步 */
export interface MyShare { code: string; token: string; deckId: string; name: string; words: number; at: number }

const KEY = 'my_shares'
const LIFETIME = SHARE_DAYS * 86400_000

/** 還沒過期的分享,新的在前 */
export async function listMyShares(now = Date.now()): Promise<MyShare[]> {
  const row = await db.meta.get(KEY)
  if (typeof row?.value !== 'string') return []
  try {
    const all = JSON.parse(row.value) as MyShare[]
    return Array.isArray(all) ? all.filter((s) => now - s.at < LIFETIME).sort((a, b) => b.at - a.at) : []
  } catch {
    return []
  }
}

/** 讀出來、改、寫回去在同一個交易裡:兩個分頁同時分享才不會只留下一筆 */
async function change(fn: (all: MyShare[]) => MyShare[]): Promise<void> {
  await db.transaction('rw', db.meta, async () => {
    const next = fn(await listMyShares())
    if (next.length === 0) await db.meta.delete(KEY)
    else await db.meta.put({ key: KEY, value: JSON.stringify(next) })
  })
}

export const rememberShare = (share: MyShare): Promise<void> => change((all) => [...all, share])
export const forgetShare = (code: string): Promise<void> => change((all) => all.filter((s) => s.code !== code))

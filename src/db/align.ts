import type { CardRecord, NoteRecord } from '../../shared/types'
import type { Local } from './db'

/**
 * 同一個字、同一個方向算數的那張。兩台各自離線開過反向卡就會有兩張:還在的留 id 最小的(舊版也是這樣挑,
 * 兩邊才不會各刪一張);都刪掉了,要救回來的是背得最多、標過已會的那張 —— 不能刪掉再復原,進度就沒了
 */
function keeper(cards: readonly Local<CardRecord>[]): Local<CardRecord> | undefined {
  const byId = [...cards].sort((a, b) => (a.id < b.id ? -1 : 1))
  return byId.find((c) => !c.deleted) ?? byId.sort((a, b) => b.reps - a.reps || b.suspended - a.suspended)[0]
}

/**
 * 卡片跟著字走:在字的那一副裡;字刪了就一起刪;還在的字一定有正向卡,反向卡看 reversed;同一個方向只留一張。
 * 同步是一張表一張表、一列一列比時間的,字和它的卡片可能各自留下不同裝置的版本 —— 例如字搬到別副、
 * 卡片留在刪掉的那副,就再也不會出現。所以搬移、刪除、復原、合併完都照這條來。cards 是這些字的卡,含刪掉的。
 *
 * 回傳要改的卡(已經改好)。時間只比原本的晚 1 毫秒:卡片自己沒有變,是跟著字動的 ——
 * 蓋成「現在」的話,別台還沒同步的複習會輸給它,進度就沒了。別台的那份贏了也沒關係,合併完會再跟一次。
 * 該在哪、在不在只看字和卡片的內容,每台算出來都一樣,不會互相打架。
 */
export function alignCards(notes: readonly NoteRecord[], cards: readonly Local<CardRecord>[]): Local<CardRecord>[] {
  const cardsOf = new Map<string, Local<CardRecord>[]>()
  for (const c of cards) {
    const list = cardsOf.get(c.note_id)
    if (list === undefined) cardsOf.set(c.note_id, [c])
    else list.push(c)
  }
  return notes.flatMap((n) => {
    const mine = cardsOf.get(n.id) ?? []
    const of = (direction: CardRecord['direction']) => keeper(mine.filter((c) => c.direction === direction))
    const live = n.deleted ? [] : [of('forward'), n.reversed ? of('reverse') : undefined]
    return mine.flatMap((c) => {
      const deleted = live.includes(c) ? 0 : 1
      if (deleted === c.deleted && c.deck_id === n.deck_id) return []
      return [{ ...c, deck_id: n.deck_id, deleted, updated_at: c.updated_at + 1, dirty: 1 as const }]
    })
  })
}

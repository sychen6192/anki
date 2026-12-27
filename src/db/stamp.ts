/**
 * 改了一列要蓋的時間。同步照 updated_at 決定誰贏,只蓋「現在」的話,原本那一列的時間比現在還晚時
 * (別台的時鐘快幾分鐘;剛匯入的字逐筆 +1ms),後改的反而輸給先改的 —— 同步一次改動就不見了。
 * 所以一定要比原本的新。
 */
interface Stamped { updated_at: number }

/** 不早於 from,而且比這幾列原本的都新 */
export const stampAfter = (rows: readonly (Stamped | undefined)[], from = Date.now()): number =>
  rows.reduce<number>((t, r) => (r === undefined ? t : Math.max(t, r.updated_at + 1)), from)

/**
 * 一次改很多列:照原本的先後逐列往後排,列表的「最近改動」、匯出、分享的順序才不會亂 ——
 * 全部蓋同一個時間的話,之後就變成照隨機的 id 排
 */
export function stampInOrder<T extends Stamped>(rows: readonly T[], from = Date.now()): T[] {
  let t = from - 1
  return [...rows].sort((a, b) => a.updated_at - b.updated_at).map((r) => {
    t = Math.max(t, r.updated_at) + 1
    return { ...r, updated_at: t }
  })
}

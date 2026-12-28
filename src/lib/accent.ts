import { fetchWithRetry } from './http'

const LOOKUP_CHUNK = 200

export function isValidAccent(s: string): boolean {
  return s === '' || /^\d+(,\d+)*$/.test(s)
}

/**
 * 手機上打重音常混進全形數字、頓號或全形逗號(「０、３」「0，3」):先統一成「0,3」再驗證。
 * 前後多餘的分隔符號去掉;其他字元留著,交給 isValidAccent 判斷。
 */
export function normalizeAccent(s: string): string {
  return s.normalize('NFKC').replace(/[、,，､。．.\s]+/g, ',').replace(/^,+|,+$/g, '')
}

export interface AccentQuery { expression: string; reading: string }

/** 呼叫 /api/accent/lookup;>200 筆自動分批。回傳與 items 同序,查無為 null。 */
export async function lookupAccents(
  items: AccentQuery[], fetchFn: typeof fetch = fetch,
): Promise<(string | null)[]> {
  const out: (string | null)[] = new Array(items.length).fill(null)
  for (let i = 0; i < items.length; i += LOOKUP_CHUNK) {
    const slice = items.slice(i, i + LOOKUP_CHUNK)
    // 匯入幾千字是一連串請求:碰到限流就照伺服器說的等一下再送,不要整批重音都沒標
    const res = await fetchWithRetry(fetchFn, '/api/accent/lookup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: slice }),
    })
    if (!res.ok) throw new Error(`lookup failed: ${res.status}`)
    const data = (await res.json()) as { results: (string | null)[] }
    data.results.forEach((r, k) => { out[i + k] = r })
  }
  return out
}

/** 查完之後怎麼說(匯入的結果、牌組頁的「自動標註重音」) */
export const annotatedText = (filled: number, missed: number): string => {
  if (filled === 0) return `字典裡查不到這 ${missed} 個字的重音`
  return `自動補上 ${filled} 個字的重音${missed > 0 ? `（${missed} 個查不到）` : ''}`
}

/** 對 accent 為空的列批次查詢並回填(回傳新物件,不 mutate 輸入)。 */
export async function fillMissingAccents<T extends { expression: string; reading: string; accent: string }>(
  rows: T[], fetchFn: typeof fetch = fetch,
): Promise<{ rows: T[]; filled: number; missed: number }> {
  const targets: number[] = []
  rows.forEach((r, i) => { if (r.accent === '') targets.push(i) })
  if (targets.length === 0) return { rows: rows.map((r) => ({ ...r })), filled: 0, missed: 0 }

  const results = await lookupAccents(
    targets.map((i) => ({ expression: rows[i].expression, reading: rows[i].reading })), fetchFn,
  )
  const out = rows.map((r) => ({ ...r }))
  let filled = 0, missed = 0
  targets.forEach((i, k) => {
    const pitch = results[k]
    if (pitch != null) { out[i].accent = pitch; filled++ } else missed++
  })
  return { rows: out, filled, missed }
}

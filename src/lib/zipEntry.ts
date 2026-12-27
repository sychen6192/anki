/**
 * 從 zip 裡只拿需要的檔案(Anki 牌組、Excel 檔都是一包 zip):先讀最後面的目錄,再讀那個檔案所在的那一段。
 * Anki 牌組多半帶著語音和圖片,一包幾百 MB,而我們只要裡面的單字資料庫 —— 整包讀進來的話,手機的分頁會直接當掉。
 */
import { inflateSync } from 'fflate'

const END = 0x06054b50
const ENTRY = 0x02014b50
const LOCAL = 0x04034b50
/** 目錄的位置寫在檔案結尾:22 個位元組,後面最多再接 65,535 個字的註解 */
const TAIL = 22 + 65_535
/** 4 GB 以上的數字放不進 32 位元,改放別的地方(zip64) */
const TOO_FAR = 0xffffffff

export interface ZipEntry {
  /** 壓縮後的大小 */
  size: number
  fullSize: number
  /** 0 = 沒壓縮,8 = deflate */
  method: number
  start: number
}

const view = async (file: Blob, start: number, end: number) => new DataView(await file.slice(start, end).arrayBuffer())

/**
 * 目錄裡寫成 TOO_FAR 的,真正的數字在附加欄位(編號 1)裡照同樣的順序排。
 * 有些程式(Java 產生的 Excel 檔)不管多小都這樣寫
 */
function realValues(dir: DataView, extra: number, end: number, values: number[]): number[] {
  if (!values.includes(TOO_FAR)) return values
  for (let at = extra; at + 4 <= end; at += 4 + dir.getUint16(at + 2, true)) {
    if (dir.getUint16(at, true) !== 1) continue
    let next = at + 4
    return values.map((v) => {
      if (v !== TOO_FAR || next + 8 > end) return v
      next += 8
      return Number(dir.getBigUint64(next - 8, true))
    })
  }
  return values
}

/** wanted 挑的那幾個檔案。不是 zip(或下載不完整)回 null */
export async function zipEntries(file: Blob, wanted: (name: string) => boolean): Promise<Map<string, ZipEntry> | null> {
  const tail = await view(file, Math.max(0, file.size - TAIL), file.size)
  let end = tail.byteLength - 22
  while (end >= 0 && tail.getUint32(end, true) !== END) end--
  if (end < 0) return null
  const size = tail.getUint32(end + 12, true), start = tail.getUint32(end + 16, true)
  if (start === TOO_FAR) throw new Error('這個檔案超過 4 GB，讀不了。請在 Anki 匯出時不要勾「包含媒體檔」')

  const found = new Map<string, ZipEntry>()
  const dir = await view(file, start, start + size)
  for (let at = 0; at + 46 <= dir.byteLength && dir.getUint32(at, true) === ENTRY;) {
    const nameLength = dir.getUint16(at + 28, true)
    const next = at + 46 + nameLength + dir.getUint16(at + 30, true) + dir.getUint16(at + 32, true)
    if (next > dir.byteLength) return null
    const name = new TextDecoder().decode(new Uint8Array(dir.buffer, at + 46, nameLength))
    if (wanted(name)) {
      const extra = at + 46 + nameLength
      const [fullSize, size, from] = realValues(dir, extra, extra + dir.getUint16(at + 30, true), [24, 20, 42].map((o) => dir.getUint32(at + o, true)))
      found.set(name, { method: dir.getUint16(at + 10, true), size, fullSize, start: from })
    }
    at = next
  }
  return found
}

/** 解出一個檔案的內容;壞掉的回 null */
export async function readZipEntry(file: Blob, { method, size, fullSize, start }: ZipEntry): Promise<Uint8Array | null> {
  const header = await view(file, start, start + 30)
  if (header.byteLength < 30 || header.getUint32(0, true) !== LOCAL) return null
  const from = start + 30 + header.getUint16(26, true) + header.getUint16(28, true)
  const bytes = new Uint8Array(await file.slice(from, from + size).arrayBuffer())
  if (bytes.byteLength < size) return null
  if (method === 0) return bytes
  if (method !== 8) return null
  try {
    return inflateSync(bytes, { out: new Uint8Array(fullSize) })
  } catch {
    return null
  }
}

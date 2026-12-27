import { db } from './db'
import { liveNotesOf } from './queries'
import { createDeck, createNotes, fillExamples, fillProgress } from './repo'
import { dedupeRows, mergeCopies, noteKey, type ParsedRow } from '../lib/csv'
import { fillMissingAccents } from '../lib/accent'
import type { NoteRecord } from '../../shared/types'

/** 匯進哪一副:已有的 id / 「以名字找到或新建」(範本、分享;newPerDay 只用在新建的) / 一定新建(CSV、Anki 選了「建立新牌組」) */
export type ImportTarget = { id: string } | { name: string; newPerDay?: number } | { newName: string }

export interface ImportSummary {
  imported: number; skipped: ParsedRow[]
  /** 幫幾個原本就有、還沒有例句的字補上例句 */
  examples: number
  /** 幾個字接上了 Anki 的進度(新加的,和原本就有、還沒背過的) */
  progress: number
  /** 幾個字在 Anki 是暫停的,這裡也跟著「先不學」(同樣是新加的,和原本就有、還沒背過的) */
  paused: number
  annotated: number; missed: number; annotateSkipped: boolean
}

const keysOf = (notes: NoteRecord[]) => new Set(notes.map((n) => noteKey(n.expression, n.reading)))
const deckByName = (name: string) => db.decks.filter((d) => !d.deleted && d.name === name).first()

/**
 * 去重 → 自動標重音(離線或失敗照常匯入) → 寫入;CSV、apkg、範本、分享共用。
 * annotate 給 null:重音已經附在資料裡(範本),不查字典,離線也照樣匯入、不用等。
 * 先查字典補重音(可能好幾秒),查完才碰資料庫:找/建牌組、去重、寫入全在同一個交易裡。
 * 以前是先建好牌組再查字典 —— 那幾秒範本卡已經顯示「已經加入過了」,換頁回來再按一次,
 * 兩次匯入都拿空的牌組去重,每個字就進來兩次。
 */
export async function importRows(
  target: ImportTarget, source: ParsedRow[], reversed: boolean, annotate: typeof fillMissingAccents | null = fillMissingAccents,
): Promise<{ summary: ImportSummary; deckId: string }> {
  const rows = mergeCopies(source)
  // 先大略去重,只查真的要新增的字
  const knownId = 'id' in target ? target.id : 'name' in target ? (await deckByName(target.name))?.id : undefined
  const before = keysOf(knownId === undefined ? [] : await liveNotesOf(knownId).toArray())
  const first = dedupeRows(rows, before)

  let filled = first.toImport
  let annotated = 0, missed = 0, annotateSkipped = false
  if (annotate === null) {
    // 不查
  } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    annotateSkipped = true
  } else {
    try {
      const res = await annotate(first.toImport)
      filled = res.rows; annotated = res.filled; missed = res.missed
    } catch {
      annotateSkipped = true
    }
  }

  let deckId = ''
  let imported = 0, examples = 0, progress = 0, paused = 0
  let skipped: ParsedRow[] = []
  await db.transaction('rw', [db.decks, db.notes, db.cards], async () => {
    if ('id' in target) {
      // 選好之後牌組才被刪掉(別的分頁、同步拉下來的刪除):寫進去的字會跟著看不到,還以為匯入成功
      const d = await db.decks.get(target.id)
      if (d === undefined || d.deleted) throw new Error('這副牌組已經刪除了，請重新選擇')
    }
    deckId = 'id' in target ? target.id
      : 'name' in target ? (await deckByName(target.name))?.id ?? (await createDeck(target.name, target.newPerDay)).id
      : (await createDeck(target.newName)).id
    // 交易裡再比一次:查字典那幾秒內,別的匯入可能已經寫進同一副
    const existing = await liveNotesOf(deckId).toArray()
    const result = dedupeRows(filled, keysOf(existing))
    skipped = [...first.skipped, ...result.skipped]
    await createNotes(deckId, result.toImport.map((r) => ({ ...r, reversed })))
    imported = result.toImport.length
    progress = result.toImport.filter((r) => r.progress?.forward).length
    paused = result.toImport.filter((r) => r.progress?.suspended).length
    // 跳過的字如果還沒有例句、這份有,就補上:範本後來加了例句、單字表多了一欄例句,再匯入一次就拿得到。
    // 還沒背過的字也接上 Anki 的進度。其他欄位不動(意思、重音可能是自己改過的)
    const extras = <T>(of: (r: ParsedRow) => T | undefined): Map<string, T> => {
      const byKey = new Map(skipped.flatMap((r) => { const v = of(r); return v === undefined ? [] : [[noteKey(r.expression, r.reading), v] as const] }).reverse())
      return new Map(byKey.size === 0 ? [] : existing.flatMap((n) => {
        const v = byKey.get(noteKey(n.expression, n.reading))
        return v === undefined ? [] : [[n.id, v] as const]
      }))
    }
    const withExample = extras((r) => r.example || undefined)
    if (withExample.size > 0) examples = await fillExamples(withExample)
    const withProgress = extras((r) => r.progress)
    if (withProgress.size > 0) {
      const added = await fillProgress(deckId, withProgress)
      progress += added.filled
      paused += added.paused
    }
  })
  return { summary: { imported, skipped, examples, progress, paused, annotated, missed, annotateSkipped }, deckId }
}

import { describe, it, expect } from 'vitest'
import { zipSync, type Zippable } from 'fflate'
import { readFileSync } from 'node:fs'
import { zstdCompressSync } from 'node:zlib'
import initSqlJs from 'sql.js'
import { parseApkg } from '../src/lib/apkg'
import { decksIn } from '../src/lib/apkgMap'
import { DAY, dayStart } from '../src/lib/stats'

const SEP = '\u001f'

const zip = (files: Zippable) => new Blob([zipSync(files)])

const loadSql = () => initSqlJs({
  locateFile: (f: string) => new URL(`../node_modules/sql.js/dist/${f}`, import.meta.url).pathname,
})

async function newDb() {
  const SQL = await loadSql()
  return new SQL.Database()
}

/** schema 11:notetype 與 deck 都放在 col 這一列的 JSON 欄位裡 */
async function legacyDbBytes(): Promise<Uint8Array> {
  const db = await newDb()
  db.run(`
    CREATE TABLE col (id integer primary key, crt integer, models text, decks text);
    CREATE TABLE notes (id integer primary key, mid integer, flds text, sfld text);
    CREATE TABLE cards (id integer primary key, nid integer, did integer, odid integer);
  `)
  const models = {
    '1500000000000': { name: '日本語', flds: [{ name: 'Reading', ord: 1 }, { name: 'Expression', ord: 0 }, { name: 'Meaning', ord: 2 }] },
  }
  const decks = { '1600000000000': { name: 'Core::Stage1' } }
  db.run('INSERT INTO col VALUES (1, 0, ?, ?)', [JSON.stringify(models), JSON.stringify(decks)])
  db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [11, 1500000000000, ['食べる', 'たべる', '吃'].join(SEP), '食べる'])
  db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [12, 1500000000000, ['飲む', 'のむ', '喝'].join(SEP), '飲む'])
  db.run('INSERT INTO cards VALUES (1, 11, 1600000000000, 0)')
  db.run('INSERT INTO cards VALUES (2, 12, 1600000000000, 0)')
  const bytes = db.export()
  db.close()
  return bytes
}

/** schema 18:notetypes/fields/decks 各自成表,名稱是純文字欄位 */
async function modernDbBytes(): Promise<Uint8Array> {
  const db = await newDb()
  db.run(`
    CREATE TABLE notetypes (id integer primary key, name text, config blob);
    CREATE TABLE fields (ntid integer, ord integer, name text, config blob, primary key (ntid, ord));
    CREATE TABLE decks (id integer primary key, name text, common blob, kind blob);
    CREATE TABLE notes (id integer primary key, mid integer, flds text, sfld text);
    CREATE TABLE cards (id integer primary key, nid integer, did integer, odid integer);
  `)
  db.run("INSERT INTO notetypes VALUES (1500000000000, '日本語', x'00')")
  db.run("INSERT INTO notetypes VALUES (1500000000001, 'Basic', x'00')")
  for (const [ord, name] of [[0, 'Expression'], [1, 'Reading'], [2, 'Meaning']] as [number, string][]) {
    db.run('INSERT INTO fields VALUES (?, ?, ?, ?)', [1500000000000, ord, name, new Uint8Array()])
  }
  db.run('INSERT INTO fields VALUES (?, ?, ?, ?)', [1500000000001, 0, 'Front', new Uint8Array()])
  db.run('INSERT INTO fields VALUES (?, ?, ?, ?)', [1500000000001, 1, 'Back', new Uint8Array()])
  // 新版把巢狀牌組名以 0x1f 相接,不是 ::
  db.run('INSERT INTO decks VALUES (?, ?, ?, ?)', [1600000000000, ['Core', 'Stage1'].join(SEP), new Uint8Array(), new Uint8Array()])
  db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [11, 1500000000000, ['食べる', 'たべる', '吃'].join(SEP), '食べる'])
  db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [12, 1500000000000, ['飲む', 'のむ', '喝'].join(SEP), '飲む'])
  db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [13, 1500000000001, ['A', 'B'].join(SEP), 'A'])
  for (const [id, nid] of [[1, 11], [2, 12], [3, 13]]) {
    db.run('INSERT INTO cards VALUES (?, ?, ?, ?)', [id, nid, 1600000000000, 0])
  }
  const bytes = db.export()
  db.close()
  return bytes
}

/** Anki 每次匯出都會附一份只有提示訊息的假 collection.anki2 */
async function dummyAnki2Bytes(): Promise<Uint8Array> {
  const db = await newDb()
  db.run(`
    CREATE TABLE col (id integer primary key, crt integer, models text, decks text);
    CREATE TABLE notes (id integer primary key, mid integer, flds text, sfld text);
    CREATE TABLE cards (id integer primary key, nid integer, did integer, odid integer);
  `)
  const models = { '1': { name: 'Basic', flds: [{ name: 'Front', ord: 0 }, { name: 'Back', ord: 1 }] } }
  db.run('INSERT INTO col VALUES (1, 0, ?, ?)', [JSON.stringify(models), '{}'])
  db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [1, 1, ['Please update Anki', ''].join(SEP), 'Please update Anki'])
  const bytes = db.export()
  db.close()
  return bytes
}

describe('parseApkg', () => {
  it('讀得出舊版 collection.anki2 的欄位名(依 ord 排序)與 notes', async () => {
    const apkg = zip({ 'collection.anki2': await legacyDbBytes(), media: new Uint8Array() })
    const parsed = await parseApkg(apkg, loadSql)

    expect(parsed.notetypes).toHaveLength(1)
    expect(parsed.notetypes[0].name).toBe('日本語')
    expect(parsed.notetypes[0].fieldNames).toEqual(['Expression', 'Reading', 'Meaning'])
    expect(parsed.notes.map((n) => n.fields)).toEqual([
      ['食べる', 'たべる', '吃'],
      ['飲む', 'のむ', '喝'],
    ])
    expect(parsed.notes.map((n) => n.deck)).toEqual(['Core::Stage1', 'Core::Stage1'])
  })

  it('讀新版 collection.anki21b(zstd)而不是同一包裡的假 collection.anki2', async () => {
    const apkg = zip({
      'collection.anki21b': zstdCompressSync(await modernDbBytes()),
      'collection.anki2': await dummyAnki2Bytes(),
      meta: new Uint8Array([8, 3]),
    })
    const parsed = await parseApkg(apkg, loadSql)

    expect(parsed.notes).toHaveLength(3)
    expect(parsed.notes.some((n) => n.fields[0] === 'Please update Anki')).toBe(false)
    expect(parsed.notetypes.map((t) => t.name)).toEqual(['日本語', 'Basic'])
    expect(parsed.notes.map((n) => n.notetypeId)).toEqual(['1500000000000', '1500000000000', '1500000000001'])
    expect(parsed.notetypes[0].fieldNames).toEqual(['Expression', 'Reading', 'Meaning'])
  })

  it('新版牌組名的 0x1f 分隔符轉成 ::', async () => {
    const apkg = zip({
      'collection.anki21b': zstdCompressSync(await modernDbBytes()),
      'collection.anki2': await dummyAnki2Bytes(),
    })
    expect((await parseApkg(apkg, loadSql)).notes[0].deck).toBe('Core::Stage1')
  })

  it('勾了「支援舊版」時讀 collection.anki21,不讀假的 collection.anki2', async () => {
    const apkg = zip({
      'collection.anki21': await legacyDbBytes(),
      'collection.anki2': await dummyAnki2Bytes(),
    })
    const parsed = await parseApkg(apkg, loadSql)
    expect(parsed.notes).toHaveLength(2)
    expect(parsed.notetypes[0].name).toBe('日本語')
  })

  it('note 欄位數多於 notetype 定義時,以序號補上欄位名', async () => {
    const db = await newDb()
    db.run(`
      CREATE TABLE col (id integer primary key, crt integer, models text, decks text);
      CREATE TABLE notes (id integer primary key, mid integer, flds text, sfld text);
    `)
    db.run('INSERT INTO col VALUES (1, 0, ?, ?)', [
      JSON.stringify({ '7': { name: 'Old', flds: [{ name: 'Front', ord: 0 }] } }), '{}',
    ])
    db.run('INSERT INTO notes VALUES (?, ?, ?, ?)', [1, 7, ['a', 'b', 'c'].join(SEP), 'a'])
    const bytes = db.export()
    db.close()

    const parsed = await parseApkg(zip({ 'collection.anki2': bytes }), loadSql)
    expect(parsed.notetypes[0].fieldNames).toEqual(['Front', '欄位 2', '欄位 3'])
  })

  it('沒有 collection 檔時給明確錯誤', async () => {
    const apkg = zip({ media: new Uint8Array([1, 2, 3]) })
    await expect(parseApkg(apkg, loadSql)).rejects.toThrow('找不到單字資料')
  })

  it('不是 zip 時給明確錯誤', async () => {
    await expect(parseApkg(new Blob([new Uint8Array([1, 2, 3, 4, 5])]), loadSql)).rejects.toThrow('無法解開壓縮檔')
    await expect(parseApkg(new Blob(['x'.repeat(100_000)]), loadSql)).rejects.toThrow('無法解開壓縮檔')
    await expect(parseApkg(new Blob([]), loadSql)).rejects.toThrow('無法解開壓縮檔')
  })
})

describe('有語音、圖片的牌組(整包可能好幾百 MB)', () => {
  /** 記下讀了多少;整包讀進來就算錯 */
  class Watched extends Blob {
    read = 0
    override slice(start = 0, end = this.size) { this.read += Math.min(end, this.size) - start; return super.slice(start, end) }
    override arrayBuffer(): Promise<ArrayBuffer> { throw new Error('整包讀進記憶體了') }
  }
  const noise = (bytes: number) => Uint8Array.from({ length: bytes }, (_, i) => (i * 2654435761) >>> 24)
  /** 改掉目錄或結尾裡的一個數字 */
  const patched = (zipped: Uint8Array, signature: number, offset: number, value: number) => {
    const copy = zipped.slice(), v = new DataView(copy.buffer)
    let at = copy.length - 22
    while (v.getUint32(at, true) !== signature) at--
    v.setUint32(at + offset, value, true)
    return new Blob([copy])
  }

  it('只讀目錄和單字資料庫,語音不讀進記憶體', async () => {
    const collection = zstdCompressSync(await modernDbBytes())
    // 新版 Anki 裡面的檔案都另外壓過,zip 不再壓一次(level 0)
    const file = new Watched([zipSync({
      'collection.anki21b': [collection, { level: 0 }],
      'collection.anki2': await dummyAnki2Bytes(),
      ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [String(i), [noise(10_000), { level: 0 as const }]])),
    })])
    expect(file.size).toBeGreaterThan(3_000_000)
    expect((await parseApkg(file, loadSql)).notes).toHaveLength(3)
    expect(file.read).toBeLessThan(collection.length + 150_000)
  })

  it('zip 結尾有註解也找得到目錄', async () => {
    const zipped = zipSync({ 'collection.anki2': await legacyDbBytes() })
    new DataView(zipped.buffer).setUint16(zipped.length - 2, 40_000, true)
    expect((await parseApkg(new Blob([zipped, new Uint8Array(40_000)]), loadSql)).notes).toHaveLength(2)
  })

  it('下載到一半的、內容壞掉的:說清楚,不是「讀不出內容」', async () => {
    const zipped = zipSync({ 'collection.anki21b': [zstdCompressSync(await modernDbBytes()), { level: 0 }], 'a.mp3': [noise(50_000), { level: 0 }] })
    await expect(parseApkg(new Blob([zipped.slice(0, 40_000)]), loadSql)).rejects.toThrow('可能只下載了一半')
    const broken = zipped.slice().fill(7, 100, 600)
    await expect(parseApkg(new Blob([broken]), loadSql)).rejects.toThrow('可能只下載了一半')
    // 解得開、但不是資料庫的:不要把 SQLite 的英文訊息直接給人看
    await expect(parseApkg(zip({ 'collection.anki2': noise(5000) }), loadSql)).rejects.toThrow('這個牌組檔壞了')
  })

  it('單字資料庫太大、整包超過 4 GB:說明怎麼辦', async () => {
    const zipped = zipSync({ 'collection.anki2': await legacyDbBytes() })
    await expect(parseApkg(patched(zipped, 0x02014b50, 20, 61 * 1024 * 1024), loadSql)).rejects.toThrow('這副牌組的文字太多（61 MB），目前上限 60 MB')
    await expect(parseApkg(patched(zipped, 0x06054b50, 16, 0xffffffff), loadSql)).rejects.toThrow('超過 4 GB')
  })
})

/** test/fixtures/anki.colpkg:Anki 26.11 的「檔案 → 匯出」(整個收藏),在台灣建的,開了 7 個字 */
describe('真的由 Anki 匯出的檔案', () => {
  const file = () => new Blob([readFileSync(new URL('./fixtures/anki.colpkg', import.meta.url))])
  /** 這個收藏是 2025-11-22 建的;它的第 n 天從那天凌晨 4 點開始,和看的人在哪個時區無關 */
  const day = (n: number) => new Date(2025, 10, 22 + n, 4).getTime()

  it('牌組、欄位、每個字的進度都讀得出來', async () => {
    const parsed = await parseApkg(file(), loadSql)
    expect(decksIn(parsed.notes)).toEqual([
      { name: '日文', noteCount: 6 }, { name: '日文::N4', noteCount: 2 }, { name: '日文::N5', noteCount: 4 }, { name: '英文', noteCount: 1 },
    ])
    expect(parsed.notetypes.map((t) => [t.name, t.fieldNames])).toEqual([['日本語', ['Expression', 'Reading', 'Meaning']]])
    const of = (word: string) => parsed.notes.find((n) => n.fields[0] === word)!.progress
    for (const fresh of ['犬', '椅子', 'dog']) expect(of(fresh), fresh).toBeNull()
    expect(of('猫')).toEqual({
      forward: {
        stability: 45, difficulty: expect.closeTo(5.75, 2), due: day(435), state: 2, scheduled_days: 45,
        elapsed_days: 0, learning_steps: 0, reps: 6, lapses: 0, last_review: 1797510919000,
      },
      reverse: null, suspended: 0,
    })
    // 開了 FSRS 的
    expect(of('鳥')!.forward).toMatchObject({ stability: 28.5, difficulty: 6.25, due: day(428), scheduled_days: 30, lapses: 1 })
    // 兩種卡都背過的
    expect(of('魚')).toMatchObject({ forward: { due: day(485), scheduled_days: 90 }, reverse: { due: day(406), scheduled_days: 7 } })
    expect(of('机')).toMatchObject({ forward: { due: day(411), scheduled_days: 12 }, suspended: 1 })
  })
})

describe('舊版格式的進度', () => {
  /** schema 11 的 cards 表;卡片只給有差的欄位 */
  async function withCards(cards: Record<string, number | string>[], conf: string, columns = 'crt integer, conf text, models text, decks text') {
    const db = await newDb()
    db.run(`
      CREATE TABLE col (id integer primary key, ${columns});
      CREATE TABLE notes (id integer primary key, mid integer, flds text);
      CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, type integer, queue integer, due integer,
        ivl integer, factor integer, reps integer, lapses integer, odue integer, odid integer, data text);
    `)
    // 2024-01-10 凌晨 4 點(台灣)
    db.run('INSERT INTO col (id, crt, models, decks) VALUES (1, ?, ?, ?)', [Date.UTC(2024, 0, 9, 20) / 1000, '{}', '{"1":{"name":"預設"},"9":{"name":"先背這些"}}'])
    if (conf !== '') db.run('UPDATE col SET conf = ?', [conf])
    cards.forEach((over, i) => {
      const c = { id: i + 1, nid: i + 1, did: 1, ord: 0, type: 2, queue: 2, due: 30, ivl: 5, factor: 2500, reps: 3, lapses: 0, odue: 0, odid: 0, data: '', ...over }
      db.run(`INSERT INTO cards (${Object.keys(c).join()}) VALUES (${Object.keys(c).map(() => '?').join()})`, Object.values(c))
      db.run('INSERT INTO notes VALUES (?, 1, ?)', [i + 1, `字${i + 1}${SEP}意思`])
    })
    const bytes = db.export()
    db.close()
    return (await parseApkg(zip({ 'collection.anki21': bytes, 'collection.anki2': await dummyAnki2Bytes() }), loadSql)).notes
  }

  it('到期日照建牌組當時的時區算;沒記時區的(很舊的牌組)當作和這台一樣', async () => {
    const [taiwan] = await withCards([{}], '{"creationOffset":-480}')
    expect(taiwan.progress!.forward!.due).toBe(new Date(2024, 0, 10 + 30, 4).getTime())
    const [old] = await withCards([{}], '{}')
    const local = new Date(Date.UTC(2024, 0, 9, 20))
    expect(old.progress!.forward!.due).toBe(new Date(local.getFullYear(), local.getMonth(), local.getDate() + 30, 4).getTime())
  })

  it('被借去「篩選牌組」的卡:到期日和牌組都看原本的', async () => {
    const [note] = await withCards([{ did: 9, due: -100000, odid: 1, odue: 44 }], '{"creationOffset":-480}')
    expect(note.deck).toBe('預設')
    expect(note.progress!.forward!.due).toBe(new Date(2024, 0, 10 + 44, 4).getTime())
  })

  it('很舊的排程(V1):忘了、還沒背回來的卡今天就要再看,不會變成 1970 年背過的', async () => {
    const seconds = Date.UTC(2024, 1, 1) / 1000
    const notes = await withCards([{ queue: 1, due: seconds, ivl: 4 }, { queue: 3, due: 31, ivl: 4 }], '{"creationOffset":-480}')
    const today = dayStart(Date.now())
    for (const n of notes) expect(n.progress!.forward).toMatchObject({ due: today, scheduled_days: 4, last_review: today - 4 * DAY + 8 * 3600_000 })
  })

  it('讀不懂的(欄位少了、設定壞了):沒有進度,字照樣匯得進來', async () => {
    const broken = await withCards([{}, {}], '{壞掉')
    expect(broken.map((n) => [n.fields[0], n.progress])).toEqual([['字1', null], ['字2', null]])
    const noConf = await withCards([{}], '', 'crt integer, models text, decks text')
    expect(noConf.map((n) => [n.fields[0], n.progress])).toEqual([['字1', null]])
  })
})

import { readFileSync } from 'node:fs'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { parseApkg } from '../src/lib/apkg'
import { firstSheet, readExcel } from '../src/lib/xlsx'

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const relations = (list: [string, string, string][]) =>
  `${HEAD}<Relationships>${list.map(([id, kind, target]) => `<Relationship Id="${id}" Type="${OFFICE}/${kind}" Target="${target}"/>`).join('')}</Relationships>`

interface Parts { strings?: string; styles?: string; workbookPr?: string; sheets: { name?: string; state?: string; rows: string }[] }
/** 照 Excel 的格式組出來的檔案。真的 Excel、Google 試算表、Numbers、LibreOffice 存出來的,開發時另外對照過 */
function files({ strings = '', styles = '', workbookPr = '', sheets }: Parts): Record<string, string> {
  return {
    '[Content_Types].xml': `${HEAD}<Types/>`,
    '_rels/.rels': relations([['rId1', 'officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `${HEAD}<workbook xmlns:r="${OFFICE}">${workbookPr}<sheets>${sheets.map(({ name, state }, i) =>
      `<sheet name="${name ?? `工作表${i + 1}`}" sheetId="${i + 1}"${state === undefined ? '' : ` state="${state}"`} r:id="s${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relations([
      ['t', 'sharedStrings', 'sharedStrings.xml'], ['f', 'styles', 'styles.xml'],
      ...sheets.map((_, i) => [`s${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`] as [string, string, string]),
    ]),
    'xl/sharedStrings.xml': `${HEAD}<sst>${strings}</sst>`,
    'xl/styles.xml': `${HEAD}<styleSheet>${styles}</styleSheet>`,
    ...Object.fromEntries(sheets.map(({ rows }, i) => [`xl/worksheets/sheet${i + 1}.xml`, `${HEAD}<worksheet><cols><col min="1" max="3"/></cols><sheetData>${rows}</sheetData></worksheet>`])),
  }
}
const pack = (parts: Record<string, string>) => new Blob([zipSync(Object.fromEntries(Object.entries(parts).map(([n, s]) => [n, strToU8(s)])))])
const read = async (parts: Parts) => (await readExcel(pack(files(parts))))!
const text = (ref: string, s: string) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`

/** 不壓縮、大小與位置都寫在 zip64 附加欄位裡的 zip(Java 的 POI 串流寫出來的 Excel 檔長這樣) */
function zip64(parts: Record<string, string>): Blob {
  const chunks: Uint8Array[] = [], dir: Uint8Array[] = []
  let at = 0
  const block = (size: number, write: (v: DataView) => void) => { const b = new Uint8Array(size); write(new DataView(b.buffer)); return b }
  for (const [name, s] of Object.entries(parts)) {
    const n = strToU8(name), data = strToU8(s), start = at
    chunks.push(block(30, (v) => { v.setUint32(0, 0x04034b50, true); v.setUint16(26, n.length, true) }), n, data)
    at += 30 + n.length + data.length
    dir.push(
      block(46, (v) => {
        v.setUint32(0, 0x02014b50, true)
        for (const o of [20, 24, 42]) v.setUint32(o, 0xffffffff, true)
        v.setUint16(28, n.length, true); v.setUint16(30, 36, true)
      }), n,
      // 前面夾一個不相干的附加欄位(時間)
      block(36, (v) => {
        v.setUint16(0, 0x5455, true); v.setUint16(2, 4, true)
        v.setUint16(8, 1, true); v.setUint16(10, 24, true)
        for (const [i, x] of [data.length, data.length, start].entries()) v.setBigUint64(12 + i * 8, BigInt(x), true)
      }),
    )
  }
  const size = dir.reduce((sum, b) => sum + b.length, 0)
  return new Blob([...chunks, ...dir, block(22, (v) => { v.setUint32(0, 0x06054b50, true); v.setUint32(12, size, true); v.setUint32(16, at, true) })] as BlobPart[])
}

describe('讀 Excel 檔', () => {
  it('LibreOffice 存的檔案:標題、合併的格子、好幾種字型混在一格裡、一格好幾行;隱藏的工作表不算', async () => {
    const sheets = await readExcel(new Blob([readFileSync('test/fixtures/words.xlsx')]))
    expect(sheets).toEqual([
      { name: '說明', rows: [['第 1 課、第 2 課的單字'], ['紅色的是考試會考的']] },
      { name: '第1課', rows: [
        ['みんなの單字 第1課', '', '', '', ''],
        ['單字', '讀音', '中文意思', '重音', '例句'],
        ['切符', 'きっぷ', '車票', '0', '切符を買う。\n買車票。'],
        ['荷物', 'にもつ', '行李', '1', ''],
        ['駅', 'えき', '車站', '1', ''],
      ] },
      { name: '第2課', rows: [
        ['單字', '讀音', '中文意思', '重音', '例句'], ['地図', 'ちず', '地圖', '1', ''], ['出口', 'でぐち', '出口', '1', '出口はどこですか。\n出口在哪裡？'],
      ] },
    ])
    // 「說明」那張沒有表頭,先看第一張有的
    expect(firstSheet(sheets!)).toBe(1)
  })

  it('日文輸入法記下的假名不算在字裡;粗體、逸出字元、Windows 的換行', async () => {
    const [{ rows }] = await read({
      strings: `<si><t>漢字</t><rPh sb="0" eb="2"><t>カンジ</t></rPh><phoneticPr fontId="1"/></si>
        <si><r><t>食</t></r><r><rPr><b/></rPr><t xml:space="preserve">べる </t></r><rPh sb="0" eb="1"><t>タ</t></rPh></si>
        <si><t>a &lt;b&gt; &amp;amp; &quot;c&quot; &#39135;&#x3079;</t></si><si><t>一行_x000D_
二行&#10;三行 _x005F_x000D_</t></si><si/><si><t><![CDATA[<x> & y]]></t></si>`,
      sheets: [{ rows: `<row r="1">${[0, 1, 2, 3, 4, 5].map((i) => `<c r="${'ABCDEF'[i]}1" t="s"><v>${i}</v></c>`).join('')}</row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>漢字</t><rPh sb="0" eb="2"><t>カンジ</t></rPh></is></c><c r="B2" t="s"><v>99</v></c><c r="E2" t="str"><f>A1&amp;"x"</f><v>漢字x</v></c></row>` }],
    })
    expect(rows).toEqual([
      ['漢字', '食べる ', 'a <b> &amp; "c" 食べ', '一行\n二行\n三行 _x000D_', '', '<x> & y'],
      ['漢字', '', '', '', '漢字x', ''],
    ])
  })

  it('數字、是非、公式算出來的錯誤;日期照看得到的樣子', async () => {
    const styles = `<numFmts><numFmt numFmtId="176" formatCode="m&quot;月&quot;d&quot;日&quot;;@"/><numFmt numFmtId="177" formatCode="[$-404]e/m/d"/>
      <numFmt numFmtId="178" formatCode="&quot;第&quot;0&quot;day&quot;"/><numFmt numFmtId="179" formatCode="m&quot;月&quot;"/><numFmt numFmtId="180" formatCode="[Red]#,##0.00_);\\(\\d0\\)"/></numFmts>
      <cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${[0, 176, 177, 178, 179, 180, 14, 20].map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs>`
    const cells = (list: string[]) => ({ rows: `<row>${list.join('')}</row>` })
    const values = cells([
      '<c><v>0</v></c>', '<c><v>1.1000000000000001</v></c>', '<c t="b"><v>1</v></c>', '<c s="1"><v>46085</v></c>', '<c s="2"><v>46085</v></c>',
      '<c s="3"><v>2</v></c>', '<c s="4"><v>46085</v></c>', '<c s="5"><v>1234.5</v></c>', '<c s="6"><v>46085</v></c>', '<c s="7"><v>0.40625</v></c>',
      '<c t="e"><f>VLOOKUP(1,A:B,2)</f><v>#N/A</v></c>', '<c t="n"><v>1E-3</v></c>', '<c t="d"><v>2026-03-04</v></c>',
    ])
    expect((await read({ styles, sheets: [values] }))[0].rows).toEqual([
      ['0', '1.1', 'TRUE', '3月4日', '2026/3/4', '2', '3月', '1234.5', '2026/3/4', '9:45', '0.001', '2026-03-04'],
    ])
    // 以前 Mac 的 Excel 從 1904 年算
    expect((await read({ styles, workbookPr: '<workbookPr date1904="1"/>', sheets: [cells(['<c s="1"><v>44623</v></c>'])] }))[0].rows).toEqual([['3月4日']])
  })

  it('整列、整欄空白的拿掉,每列一樣長;位置可以省略;有前綴的標籤也讀得到', async () => {
    const [{ rows }] = await read({ sheets: [{ rows: `<x:row r="2"/><!-- <row><c><v>9</v></c></row> -->
      <x:row r="3"><x:c r="A3" s="3"/>${text('C3', '犬')}<x:c r="E3"><x:v>1</x:v></x:c></x:row>
      <row r="4">${text('C4', '  ')}</row><row r="1048576"><c><v>5</v></c>${text('C9', '猫')}<c><v>7</v></c></row>` }] })
    expect(rows).toEqual([['', '犬', '', '1'], ['5', '猫', '7', '']])
  })

  it('工作表照畫面上的順序;檔案的位置寫法不一,zip64、反斜線都讀得到', async () => {
    const parts = files({ sheets: [{ name: '第1課 &amp; "複習"'.replace(/"/g, '&quot;'), rows: `<row>${text('A1', 'い')}</row>` }, { rows: '<row r="1"><c r="A1" s="1"/></row>' }, { name: "Bob's", rows: `<row>${text('A1', 'ろ')}</row>` }, { state: 'veryHidden', rows: `<row>${text('A1', 'x')}</row>` }] })
    const names = [['第1課 & "複習"', 'い'], ["Bob's", 'ろ']]
    const got = async (blob: Blob) => (await readExcel(blob))!.map((s) => [s.name, s.rows[0][0]])
    expect(await got(pack(parts))).toEqual(names)
    expect(await got(zip64(parts))).toEqual(names)
    // 位置從最上層算起、檔名用反斜線、大小寫對不上、主檔不叫 workbook.xml
    const odd = Object.fromEntries(Object.entries(parts).map(([n, s]) => [n.replaceAll('/', '\\').replace('sheet1', 'Sheet1').replace('workbook', 'workbook22'), s]))
    odd['_rels\\.rels'] = relations([['rId1', 'officeDocument', '/xl/workbook22.xml']])
    odd['xl\\_rels\\workbook22.xml.rels'] = odd['xl\\_rels\\workbook22.xml.rels'].replaceAll('Target="', 'Target="/xl/')
    expect(await got(pack(odd))).toEqual(names)
  })

  it('自己匯出的 CSV 用 Excel 另存成 .xlsx:匯出時怕被當成公式加的「\'」拿掉;別人的檔案不動', async () => {
    const sheet = (head: string[], cells: string[]) => ({ rows: [head, cells].map((r) => `<row>${r.map((c, i) => text(`${'ABCDE'[i]}1`, c).replace(/ r="[^"]*"/, '')).join('')}</row>`).join('') })
    const cells = ["'-さん", "'''=", "'ing", '', "'@home"]
    const rows = async (head: string[]) => (await read({ sheets: [sheet(head, cells)] }))[0].rows[1]
    expect(await rows(['單字', '讀音', '意思', '重音', '例句'])).toEqual(['-さん', "''=", "'ing", '', '@home'])
    expect(await rows(['單字', '讀音', '意思', '重音', '備註'])).toEqual(cells)
  })

  it('讀不了的說清楚怎麼辦;文字檔交給 CSV 那一邊', async () => {
    for (const s of ['単語,たんご,單字', '', 'PK', '\uFEFF単語\t單字']) expect(await readExcel(new Blob([s]))).toBeNull()
    const ole = new Uint8Array(2048)
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    await expect(readExcel(new Blob([ole]))).rejects.toThrow('舊版的 Excel 檔')
    ole.set([...'EncryptedPackage'].flatMap((c) => [c.charCodeAt(0), 0]), 1152)
    await expect(readExcel(new Blob([ole]))).rejects.toThrow('設了密碼')
    const whole = pack(files({ sheets: [{ rows: `<row>${text('A1', 'い')}</row>` }] }))
    await expect(readExcel(whole.slice(0, whole.size - 40))).rejects.toThrow('不完整')
    await expect(read({ sheets: [{ rows: '' }] })).rejects.toThrow('沒有資料')
    await expect(readExcel(pack({ 'collection.anki2': 'x', media: '{}' }))).rejects.toThrow('切到上面的「Anki」')
    const others: Record<string, string>[] = [
      { 'Index/Document.iwa': 'x' }, { 'content.xml': '<x/>' },
      { '_rels/.rels': relations([['a', 'officeDocument', 'word/document.xml']]), 'word/document.xml': '<w:document/>' },
    ]
    for (const other of others) await expect(readExcel(pack(other))).rejects.toThrow('匯出成 .xlsx 或 CSV')
    // 反過來:在 Anki 那一頁選到 Excel 檔
    await expect(parseApkg(whole, () => { throw new Error('不該走到這裡') })).rejects.toThrow('切到上面的「Excel」')
  })

  it('三萬個字一下就好;內容再奇怪也不會卡住', async () => {
    const words = Array.from({ length: 30_000 }, (_, i) => `<row r="${i + 1}">${['単語', 'たんご', '單字', '0', '例文です。'].map((s, c) => `<c r="${'ABCDE'[c]}${i + 1}" t="s" s="1"><v>${i * 5 + c}</v></c>`).join('')}</row>`).join('')
    const strings = Array.from({ length: 150_000 }, (_, i) => `<si><t>字${i}</t></si>`).join('')
    const big = pack(files({ strings, sheets: [{ rows: words }] }))
    const start = performance.now()
    expect((await readExcel(big))![0].rows[29_999]).toEqual(['字149995', '字149996', '字149997', '字149998', '字149999'])
    expect(performance.now() - start).toBeLessThan(5_000)

    const many = 200_000
    for (const rows of [
      '<!--'.repeat(many), '<'.repeat(many), '<c '.repeat(many), `<${'a'.repeat(many)}`, `<${'a:'.repeat(many)}>`, '<![CDATA['.repeat(many),
      `<row><c${' r="'.repeat(many)}><v>1</v></c></row>`, `<row><c><v>${'&'.repeat(many)}</v></c></row>`, `<row><c t="str"><v>${'_x'.repeat(many)}</v></c></row>`,
      `<row><c${' '.repeat(many)}t="str"><v>1</v></c></row>`,
    ]) {
      const from = performance.now()
      await read({ sheets: [{ rows }] }).catch(() => null)
      expect(performance.now() - from, rows.slice(0, 30)).toBeLessThan(3_000)
    }
    // 格式也一樣,而且每一格都要看一次格式
    const cells = '<row><c s="1"><v>46085</v></c></row>'.repeat(20_000)
    for (const code of ['['.repeat(many), `${'\\'.repeat(many)}y`, `yyyy${'&quot;'.repeat(many + 1)}m`]) {
      const from = performance.now()
      await read({ styles: `<numFmts><numFmt numFmtId="176" formatCode="${code}"/></numFmts><cellXfs><xf/><xf numFmtId="176"/></cellXfs>`, sheets: [{ rows: cells }] })
      expect(performance.now() - from, code.slice(0, 30)).toBeLessThan(3_000)
    }
    // 右邊、下面都用到底的表:不去補成幾億格
    const far = Array.from({ length: 5_000 }, (_, i) => `<row><c r="${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${i + 1}"><v>1</v></c><c><v>${i}</v></c></row>`).join('')
    expect((await read({ sheets: [{ rows: far }] }))[0].rows).toHaveLength(5_000)
    await expect(read({ sheets: [{ rows: far.repeat(3) }] })).rejects.toThrow('太大')
  })
})

describe('一打開先看哪一張', () => {
  it('第一張認得出表頭的;都沒有表頭就第一張有兩欄以上的', () => {
    const sheet = (...rows: string[][]) => ({ name: '', rows })
    expect(firstSheet([sheet(['說明']), sheet(['犬', '狗']), sheet(['單字', '意思'], ['犬', '狗'])])).toBe(2)
    expect(firstSheet([sheet(['說明']), sheet(['犬', '狗']), sheet(['猫', '貓'])])).toBe(1)
    expect(firstSheet([sheet(['N5 單字表', ''], ['單字', '意思']), sheet(['單字', '意思'])])).toBe(0)
    expect(firstSheet([sheet(['說明'])])).toBe(0)
  })
})

// 內建範本牌組:讓新使用者不用自己準備單字表就能開始。
// 欄位是 單字/讀音/意思/重音/例句/例句翻譯。重音先查好附在裡面(取自 kanjium,見「授權與資料來源」頁):
// 匯入不必等查字典,離線也加得進來;整句的招呼語(おはようございます)和五十音的單一假名不標。
// 五十音那兩副的「意思」是羅馬字,「例句」是一個用到那個音的字 —— 還不會唸的人看句子沒有用。
//
// 範本一律是本 App 自己整理的單字與例句,不放教材或別人分享的牌組:那些的收錄與編排、翻譯都有著作權,
// 打包進 App 散布出去就是重製(App 要上架,這是會被檢舉下架的那一種)。
//
// 一副一個檔案放在 ./decks,用動態 import 拉:匯入頁本身會被預先 prefetch,單字表留到點開那一副才讀
// (每副都會預先快取,離線也打得開)。
// 資料改動時記得跑 test/templates.test.ts(筆數、預覽、讀音、例句、無重複都有驗)。
// 例句裡那個字的唸法要和卡片的讀音一樣(四 よん 就不能用「四時」)—— 這一點測不出來,要人看。
import { autoMapHeaders, mapRows, parseCsv, type ParsedRow } from '../lib/csv'

export interface DeckTemplate {
  id: string
  name: string
  /** 以前用過的名稱:那時候加進去的牌組還叫這個名字,要認得出是同一副(不然會說還沒加過、再加一副一樣的) */
  formerNames?: readonly string[]
  description: string
  /** 預期筆數(不含表頭);測試會驗證與 csv 實際筆數一致 */
  count: number
  /** 列表上的前幾個字,讓人一眼看出內容;與 csv 前三列同步(測試會驗) */
  preview: string
  /** 反向卡考什麼;沒寫就是「看中文意思，想出日文單字」 */
  reverseHint?: string
  loadCsv: () => Promise<string>
}

export interface TemplateGroup {
  title: string
  /** 寫在這一組底下的說明 */
  footer?: string
  decks: readonly DeckTemplate[]
}

type RawModule = { default: string }
const raw = (load: () => Promise<RawModule>) => () => load().then((m) => m.default)

export const TEMPLATE_GROUPS: readonly TemplateGroup[] = [
  {
    title: '五十音',
    footer: '還不會唸假名的話先背這兩副；已經會了就跳過。',
    decks: [
      {
        id: 'hiragana', name: '平假名', count: 106,
        description: 'あいうえお到拗音，每個音配一個用得到的字。日文的基礎，不會唸的人從這副開始。',
        preview: 'あ、い、う…', reverseHint: '反向卡：看羅馬字，寫得出平假名。',
        loadCsv: raw(() => import('./decks/hiragana.csv?raw')),
      },
      {
        id: 'katakana', name: '片假名', count: 118,
        description: '外來語、菜單、招牌都用這一套，連同ファ、ティ這些外來語才有的音。',
        preview: 'ア、イ、ウ…', reverseHint: '反向卡：看羅馬字，寫得出片假名。',
        loadCsv: raw(() => import('./decks/katakana.csv?raw')),
      },
    ],
  },
  {
    title: '入門單字',
    decks: [
      {
        id: 'greetings', name: '招呼與常用句', count: 32,
        description: '早安、謝謝、我回來了，每天都會用到的一句話。',
        preview: 'おはようございます、こんにちは、こんばんは…',
        loadCsv: raw(() => import('./decks/greetings.csv?raw')),
      },
      {
        id: 'pointing-asking', name: '指示詞與疑問詞', count: 32,
        description: '這個、那個、哪裡、什麼時候，問路、問價錢都用得到。',
        preview: 'これ、それ、あれ…',
        loadCsv: raw(() => import('./decks/pointing-asking.csv?raw')),
      },
      {
        id: 'numbers-time', name: '數字與時間', formerNames: ['數字與時間 40'], count: 40,
        description: '數字、星期、今天明天、上週下週。',
        preview: '一、二、三…',
        loadCsv: raw(() => import('./decks/numbers-time.csv?raw')),
      },
      {
        id: 'people', name: '家人與稱呼', count: 36,
        description: '家人、朋友、男生女生；自己的家人和別人的家人說法不一樣。',
        preview: '家族、父、母…',
        loadCsv: raw(() => import('./decks/people.csv?raw')),
      },
    ],
  },
  {
    title: '動詞、形容詞、副詞',
    decks: [
      {
        id: 'n5-verbs', name: 'N5 動詞', formerNames: ['N5 動詞 50'], count: 50,
        description: '吃、喝、去、來，最常用的動詞，辭書形。',
        preview: '食べる、飲む、行く…',
        loadCsv: raw(() => import('./decks/n5-verbs.csv?raw')),
      },
      {
        id: 'n5-adjectives', name: 'N5 形容詞', formerNames: ['N5 形容詞 45'], count: 45,
        description: '大小、冷熱、顏色、心情，基本形容詞。',
        preview: '大きい、小さい、新しい…',
        loadCsv: raw(() => import('./decks/n5-adjectives.csv?raw')),
      },
      {
        id: 'adverbs', name: '副詞與連接詞', count: 40,
        description: '很、不太、已經、還沒、所以、可是，讓句子接得起來。',
        preview: 'とても、あまり、全然…',
        loadCsv: raw(() => import('./decks/adverbs.csv?raw')),
      },
      {
        id: 'more-verbs', name: '進階動詞', count: 52,
        description: '開始、結束、決定、尋找，N4 前後常見的動詞。',
        preview: '始まる、始める、終わる…',
        loadCsv: raw(() => import('./decks/more-verbs.csv?raw')),
      },
      {
        id: 'more-adjectives', name: '進階形容詞', count: 36,
        description: '正確、危險、安靜、拿手，形容人、東西和狀況。',
        preview: '正しい、珍しい、恥ずかしい…',
        loadCsv: raw(() => import('./decks/more-adjectives.csv?raw')),
      },
    ],
  },
  {
    title: '生活主題',
    decks: [
      {
        id: 'food', name: '食物與飲料', count: 42,
        description: '三餐、食材、飲料、調味料，還有甜、辣、苦。',
        preview: 'ご飯、朝ご飯、昼ご飯…',
        loadCsv: raw(() => import('./decks/food.csv?raw')),
      },
      {
        id: 'home', name: '居家與隨身物品', count: 40,
        description: '房間、家電、家具，和每天帶出門的東西。',
        preview: '家、部屋、玄関…',
        loadCsv: raw(() => import('./decks/home.csv?raw')),
      },
      {
        id: 'town', name: '交通與地點', count: 40,
        description: '搭車、問路、街上的店和設施。',
        preview: '駅、電車、地下鉄…',
        loadCsv: raw(() => import('./decks/town.csv?raw')),
      },
      {
        id: 'travel', name: '旅行與購物', count: 41,
        description: '機場、住宿、點餐、結帳、免稅，去日本玩之前先背。',
        preview: '旅行、空港、予約…',
        loadCsv: raw(() => import('./decks/travel.csv?raw')),
      },
      {
        id: 'counters', name: '量詞與日期', count: 47,
        description: '一個、一瓶、一張、一隻，還有唸法特別的日期和時間。',
        preview: '一つ、二つ、三つ…',
        loadCsv: raw(() => import('./decks/counters.csv?raw')),
      },
      {
        id: 'body-health', name: '身體與看病', count: 34,
        description: '身體部位、症狀、看醫生會用到的字。',
        preview: '体、頭、顔…',
        loadCsv: raw(() => import('./decks/body-health.csv?raw')),
      },
      {
        id: 'nature-weather', name: '天氣與自然', count: 40,
        description: '晴雨、四季、山海、動物和植物。',
        preview: '天気、天気予報、晴れ…',
        loadCsv: raw(() => import('./decks/nature-weather.csv?raw')),
      },
      {
        id: 'school-work', name: '學校與工作', count: 42,
        description: '上課、考試、開會、加班。',
        preview: '学校、大学、教室…',
        loadCsv: raw(() => import('./decks/school-work.csv?raw')),
      },
    ],
  },
]

export const DECK_TEMPLATES: readonly DeckTemplate[] = TEMPLATE_GROUPS.flatMap((g) => g.decks)

/** 讀出範本裡的字(預覽和匯入共用);檔案抓不到時講人話 */
export async function templateRows(t: DeckTemplate): Promise<ParsedRow[]> {
  let csv: string
  try {
    csv = await t.loadCsv()
  } catch {
    throw new Error('範本資料載入失敗，請連上網路後再試一次')
  }
  const rows = parseCsv(csv)
  const mapping = autoMapHeaders(rows[0])
  if (!mapping) throw new Error('範本表頭無法解析')
  return mapRows(rows.slice(1), mapping)
}

/** 這份範本加進去的那副牌組(認名稱,改過名就認不出來);以前的名稱也算 */
export function templateDeck<T extends { name: string }>(t: DeckTemplate, decks: readonly T[]): T | undefined {
  return decks.find((d) => d.name === t.name) ?? decks.find((d) => t.formerNames?.includes(d.name))
}

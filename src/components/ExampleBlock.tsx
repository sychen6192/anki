import { exampleLines, markWord } from '../lib/example'
import { isSpeechSupported } from '../lib/speak'
import { SpeakerIcon } from './SpeakerIcon'
import type { NoteRecord } from '../../shared/types'

/**
 * 複習卡背面的例句:日文那行標出這個字、後面一顆發音鈕;翻譯小一階。沒有例句就什麼都不畫。
 * hidden:正面時先佔好位置但看不見(見 Review.tsx 的 answerBlock),按鈕也不能用 Tab 走到。
 */
export function ExampleBlock({ note, hidden, onSpeak }: { note: NoteRecord; hidden: boolean; onSpeak: (text: string) => void }) {
  const lines = exampleLines(note.example)
  if (lines.length === 0) return null
  return (
    <div className="card-example">
      {lines.map(({ text, ja }, i) => {
        if (!ja) return <p key={i} className="example-tr">{text}</p>
        const hit = markWord(text, note.expression, note.reading)
        return (
          <p key={i} className="example-ja" lang="ja">
            {hit === null ? text : <>{text.slice(0, hit[0])}<b>{text.slice(hit[0], hit[1])}</b>{text.slice(hit[1])}</>}
            {isSpeechSupported() && (
              // 卡片本身點了會翻面:這裡的點擊不往外傳
              <button type="button" className="example-speak" aria-label="播放例句" tabIndex={hidden ? -1 : 0}
                onClick={(e) => { e.stopPropagation(); onSpeak(text) }}><SpeakerIcon size={17} /></button>
            )}
          </p>
        )
      })}
    </div>
  )
}

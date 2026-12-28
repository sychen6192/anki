import { useState } from 'react'
import { exampleLines, markParts, markWord, readShowRuby } from '../lib/example'
import { isSpeechSupported } from '../lib/speak'
import { SpeakerIcon } from './SpeakerIcon'
import type { NoteRecord } from '../../shared/types'

type Part = ReturnType<typeof markParts>[number]

const Piece = ({ part: { text, ruby, mark } }: { part: Part }) => {
  // 讀螢幕唸漢字就好,不必再唸一次讀音
  const body = ruby === undefined ? text : <ruby>{text}<rt aria-hidden="true">{ruby}</rt></ruby>
  return mark ? <b>{body}</b> : <span>{body}</span>
}

/** 最後面幾個字另外切出來,和發音鈕綁在一起:不綁的話,剛好放不下時只有發音鈕自己掉到下一行 */
function splitTail(parts: Part[]): [Part[], Part] {
  const last = parts[parts.length - 1], chars = Array.from(last.text)
  if (last.ruby !== undefined || chars.length <= 8) return [parts.slice(0, -1), last]
  return [[...parts.slice(0, -1), { ...last, text: chars.slice(0, -3).join('') }], { ...last, text: chars.slice(-3).join('') }]
}

/**
 * 複習卡背面的例句:日文那行標出這個字、後面一顆發音鈕;翻譯小一階。漢字上面的假名在設定裡可以關。
 * 沒有例句就什麼都不畫。hidden:正面時先佔好位置但看不見(見 Review.tsx 的 answerBlock),按鈕也不能用 Tab 走到。
 */
export function ExampleBlock({ note, hidden, onSpeak }: { note: NoteRecord; hidden: boolean; onSpeak: (text: string) => void }) {
  const [showRuby] = useState(readShowRuby)
  const lines = exampleLines(note.example)
  if (lines.length === 0) return null
  return (
    <div className="card-example">
      {lines.map(({ text, ja, parts }, i) => {
        const shown = markParts(showRuby ? parts : [{ text }], ja ? markWord(text, note.expression, note.reading) : null)
        const withRuby = shown.some((p) => p.ruby !== undefined)
        const [head, tail] = splitTail(shown)
        return (
          <p key={i} className={`${ja ? 'example-ja' : 'example-tr'}${withRuby ? ' with-ruby' : ''}`} lang={ja ? 'ja' : undefined}>
            {head.map((p, k) => <Piece key={k} part={p} />)}
            {!ja || !isSpeechSupported() ? <Piece part={tail} /> : (
              <span className="nowrap">
                <Piece part={tail} />
                {/* 卡片本身點了會翻面:這裡的點擊不往外傳 */}
                <button type="button" className="example-speak" aria-label="播放例句" tabIndex={hidden ? -1 : 0}
                  onClick={(e) => { e.stopPropagation(); onSpeak(text) }}><SpeakerIcon size={17} /></button>
              </span>
            )}
          </p>
        )
      })}
    </div>
  )
}

import { useId } from 'react'
import { MAX_FIELD_CHARS } from '../../shared/limits'
import { EXAMPLE_PLACEHOLDER } from '../lib/example'

/** 例句的輸入框(牌組頁和複習中的編輯面板共用) */
export function ExampleField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const hint = useId()
  return (
    <>
      <label className="field"><span className="field-label">例句（可空）</span>
        {/* 日文和翻譯在同一格:字形照日文(學的是日文字形) */}
        <textarea lang="ja" rows={2} placeholder={EXAMPLE_PLACEHOLDER} value={value} maxLength={MAX_FIELD_CHARS}
          aria-describedby={hint} onChange={(e) => onChange(e.target.value)} />
      </label>
      <p className="field-hint example-hint" id={hint}>
        日文一行，翻譯寫在下一行。漢字後面加 [讀音]，像 <span lang="ja" className="nowrap">毎日[まいにち]</span>，複習時就標在字的上面。
      </p>
    </>
  )
}

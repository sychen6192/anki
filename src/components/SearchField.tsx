import type { Ref } from 'react'
import { isImeKey } from '../lib/formKeys'
import { MAX_FIELD_CHARS } from '../../shared/limits'
import { CloseIcon, SearchIcon } from './icons'

/** 搜尋框:放大鏡 + 清除鈕 */
export function SearchField({ value, onChange, label, ref }: {
  value: string
  onChange: (value: string) => void
  /** 讀螢幕唸的名稱 */
  label: string
  ref?: Ref<HTMLInputElement>
}) {
  return (
    <div className="search-field">
      <SearchIcon />
      {/* 按鍵盤的「搜尋」就收起鍵盤,結果才不會被擋住一半(日文選字時的 Enter 不算) */}
      <input ref={ref} type="search" placeholder="搜尋單字、讀音或意思" value={value} aria-label={label} enterKeyHint="search"
        autoCapitalize="off" autoCorrect="off" spellCheck={false} maxLength={MAX_FIELD_CHARS}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !isImeKey(e)) e.currentTarget.blur() }} />
      {value !== '' && (
        <button className="search-clear" aria-label="清除搜尋" onClick={() => onChange('')}><CloseIcon size={16} /></button>
      )}
    </div>
  )
}

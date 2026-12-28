/**
 * 文字大小:設定頁可以放大(只存在這台裝置)。iPhone 主畫面上的 App 不會跟著系統的文字大小走,
 * 也沒有 Safari 的「大小」可以按,只能自己給。寫進 <html data-text>,大小在 base.css;
 * 下次打開由 public/boot.js 在畫第一格之前套好。
 */
import { readLocal, writeLocal } from './localStore'

export type TextSize = 'normal' | 'large' | 'xlarge'

const KEY = 'text-size'

export function getTextSize(): TextSize {
  const v = readLocal(KEY)
  return v === 'large' || v === 'xlarge' ? v : 'normal'
}

export function saveTextSize(size: TextSize): void {
  writeLocal(KEY, size === 'normal' ? null : size)
  if (size === 'normal') delete document.documentElement.dataset.text
  else document.documentElement.dataset.text = size
}

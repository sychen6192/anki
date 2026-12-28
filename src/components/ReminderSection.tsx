import { useRef, useState } from 'react'
import {
  refreshReminder, REMINDER_PROBLEM_TEXT, reminderBlocked, reminderOn, reminderSupport, reminderTime, setReminderTime,
  turnOffReminder, turnOnReminder, type ReminderProblem,
} from '../lib/reminder'
import { ListSection, Switch } from './controls'

/** 設定頁的「提醒」。只管這台裝置,不同步:手機要提醒、電腦不要,是很常見的用法 */
export function ReminderSection() {
  const support = reminderSupport()
  const [on, setOn] = useState(() => reminderOn() && !reminderBlocked())
  const [time, setTime] = useState(reminderTime)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<ReminderProblem | null>(() => reminderOn() && reminderBlocked() ? 'denied' : null)
  const saveTimer = useRef<number>(undefined)
  if (support === 'no') return null

  const toggle = async (next: boolean) => {
    if (busy) return
    setBusy(true)
    setOn(next)
    setProblem(null)
    // 問通知權限要在點擊當下,前面不能先等別的
    const failed = next ? await turnOnReminder() : await turnOffReminder().then(() => null, () => null)
    setProblem(failed)
    setOn(next && failed === null)
    setBusy(false)
  }

  const changeTime = (value: string) => {
    // 按了「清除」:時間一定要有,留著原本的
    if (value === '') return
    setTime(value)
    setReminderTime(value)
    // iPhone 的滾輪每停一格就算改了一次,停下來再送
    clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      void refreshReminder().then((ok) => setProblem(ok ? null : 'offline'))
    }, 800)
  }

  return (
    <ListSection header="提醒" footer={
      <>
        {support === 'install'
          ? 'iPhone 和 iPad 要從主畫面打開字卡才收得到通知：Safari 的「分享」→「加入主畫面」，再從那裡打開這一頁。'
          : '每天在你選的時間，這台裝置會跳通知說今天還有幾張。已經背完的日子不會提醒。'}
        <span className={`footer-status${problem !== null ? ' error' : ''}`} role="status" aria-live="polite">
          {busy ? '設定中…' : problem !== null ? REMINDER_PROBLEM_TEXT[problem] : ''}
        </span>
      </>
    }>
      <label className={`row${support === 'install' ? ' disabled' : ''}`}>
        <span className="row-main"><span className="row-title">每天提醒我複習</span></span>
        <Switch label="每天提醒我複習" checked={on} disabled={support === 'install'} onChange={(v) => void toggle(v)} />
      </label>
      {on && !busy && (
        <label className="row">
          <span className="row-main"><span className="row-title">時間</span></span>
          <input type="time" className="time-input" aria-label="提醒時間" value={time} onChange={(e) => changeTime(e.target.value)} />
        </label>
      )}
    </ListSection>
  )
}

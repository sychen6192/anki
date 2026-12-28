/// <reference types="vite/client" />

/** 建置時帶進來的值(見 vite.config.ts 與 README「版本與聯絡方式」);開發、測試時可能沒有 */
interface ImportMetaEnv {
  readonly VITE_APP_VERSION?: string
  readonly VITE_SUPPORT_EMAIL?: string
  readonly VITE_OPERATOR_NAME?: string
  readonly VITE_NOTICE?: string
}

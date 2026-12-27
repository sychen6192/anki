// 在主程式載入前就套好深淺色(規則同 src/lib/theme.ts):深色模式冷啟動不會先閃一下淺色。
// 放成檔案而不寫在 index.html 裡:public/_headers 的 CSP 不准頁面裡的 inline script
try {
  var pref = localStorage.getItem('theme')
  var dark = pref === 'dark' || (pref !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
} catch (e) {}

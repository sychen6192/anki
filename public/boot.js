// 主程式(src/main.tsx)之前先跑的一小段。放成檔案而不寫在 index.html 裡:public/_headers 的 CSP 不准頁面裡的 inline script。
// 只用很舊的語法(var、function):瀏覽器太舊、看不懂主程式的時候,就靠這裡把話說出來

// 先套好文字大小(同 src/lib/textSize.ts)和深淺色(同 src/lib/theme.ts):冷啟動不會先閃一下別的樣子
try {
  var text = localStorage.getItem('text-size')
  if (text === 'large' || text === 'xlarge') document.documentElement.dataset.text = text
  var pref = localStorage.getItem('theme')
  var dark = pref === 'dark' || (pref !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
} catch (e) {}

// 主程式沒跑起來(瀏覽器太舊、網路斷在一半、程式有錯)時,畫面原本是一片空白:說原因,給一顆重新載入
;(function () {
  var html = document.documentElement
  // 少不了的功能裡最晚到齊的兩個:產生代號(Chrome 92)和對話框(iOS 15.4、Firefox 98)。
  // 要和 vite.config.ts 的 TARGET、README「支援的瀏覽器」一致。
  // 不是 https 的網址(開發時用手機連電腦)沒有 randomUUID,那不是太舊
  var tooOld = !window.HTMLDialogElement || (window.isSecureContext && !(window.crypto && crypto.randomUUID))
  // main.tsx 看到就不往下跑:開得起來、按下去卻沒反應,比直接說不能用更糟
  if (tooOld) html.dataset.boot = 'old'

  // React 畫出東西之前,#root 是空的,或是這裡寫的話。畫出來時 React 會自己把這裡寫的清掉
  function blank() {
    var root = document.getElementById('root')
    return root !== null && (root.firstChild === null || root.firstChild.id === 'boot')
  }

  function add(parent, tag, className, text) {
    var el = document.createElement(tag)
    el.className = className
    if (text) el.textContent = text
    return parent.appendChild(el)
  }

  function show(title, text, button) {
    var root = document.getElementById('root')
    root.textContent = ''
    var box = add(root, 'div', '')
    box.id = 'boot'
    // 樣式檔也可能沒下載到:最基本的自己寫
    box.style.cssText = 'max-width: 560px; margin: 0 auto; padding: 0 20px; font-family: system-ui, sans-serif'
    var crash = add(box, 'div', 'crash')
    crash.setAttribute('role', 'alert')
    add(crash, 'h1', '', title)
    for (var i = 0; i < text.length; i++) add(crash, 'p', 'hint', text[i])
    var retry = add(add(crash, 'div', 'btn-stack'), 'button', 'btn', button)
    retry.onclick = function () { retry.disabled = true; reload() }
  }

  // 背景程式(service worker)存著的那一版可能就是壞的,只重新整理會一直拿到它:
  // 連得到伺服器時先把它拿掉,整個 App 重新下載。牌組和進度不受影響,每天的提醒 App 會自己補訂
  function reload() {
    var again = function () { location.reload() }
    if (!navigator.serviceWorker || !window.fetch) return again()
    setTimeout(again, 5000)
    fetch('/api/health', { cache: 'no-store' })
      .then(function () { return navigator.serviceWorker.getRegistrations() })
      .then(function (all) { return Promise.all(all.map(function (r) { return r.unregister() })) })
      .then(again, again)
  }

  // 只回報程式的問題。主程式跑到能自己回報的話(src/lib/errorReport.ts)就交給它
  function report(e) {
    try {
      if (html.dataset.boot === 'reporting' || localStorage.getItem('error-reports') === 'off') return
      // 引號裡的字、中文日文可能是使用者的內容(例如讀到一半壞掉的資料),不送
      var message = e.message.replace(/(["'\x60])[^"'\x60]*\1/g, '…').replace(/[^\x20-\x7e]+/g, '…').slice(0, 300)
      var stack = String((e.error && e.error.stack) || '').match(/[\w.-]+\.js:\d+:\d+/g) || [e.filename.split('/').pop() + ':' + e.lineno + ':' + e.colno]
      fetch('/api/errors', {
        method: 'POST',
        referrerPolicy: 'no-referrer', // 不附上網址:裡面有牌組代號、分享代碼
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'boot', name: (e.error && e.error.name) || 'Error', message: message, stack: stack.slice(0, 10) }),
      }).catch(function () {})
    } catch (x) {}
  }

  function sayTooOld() {
    show('這個瀏覽器的版本太舊', [
      '字卡在這個版本上跑不起來。更新瀏覽器之後再打開一次。',
      'iPhone、iPad 要更新系統，iOS 15.4 以上才能用。其他裝置要 Chrome 或 Edge 92、Firefox 98、Safari 15.4 以上。',
    ], '重新載入')
  }

  window.addEventListener('error', function (e) {
    var assets = location.origin + '/assets/'
    if (e.target && e.target.tagName === 'SCRIPT') {
      // 主程式沒下載到:網路斷了,或剛好在換版、舊的檔案已經不在
      if (e.target.src.indexOf(assets) === 0 && blank() && !tooOld) show('字卡沒有載入完成', ['確認網路之後再試一次。你的牌組和進度都還在。'], '重新載入')
      return
    }
    // 主程式還在下載時,瀏覽器外掛塞進來的程式出錯不算;主程式跑起來之後畫面變空白,就是整個 App 掛了
    if ((!e.filename || e.filename.indexOf(assets) !== 0) && html.dataset.boot !== 'reporting') return
    // 等 React 把畫面收掉(整個 App 掛掉時)再看是不是空的
    setTimeout(function () {
      if (!blank()) return
      if (tooOld) return sayTooOld()
      show('字卡打不開', ['你的牌組和進度都還在。先重新載入試試；還是一樣的話，換一個瀏覽器，或晚一點再打開。'], '重新載入')
      report(e)
    }, 0)
  }, true)

  // 解析完、主程式開始跑之前
  document.addEventListener('readystatechange', function parsed() {
    document.removeEventListener('readystatechange', parsed)
    if (tooOld) sayTooOld()
  })

  // 第一次打開、網路慢的時候,主程式要好幾秒才下載得完
  setTimeout(function () {
    var root = document.getElementById('root')
    if (root === null || root.firstChild !== null) return
    var box = add(root, 'p', 'loading', '載入中…')
    box.id = 'boot'
    box.style.cssText = 'text-align: center; font-family: system-ui, sans-serif'
  }, 1000)
})()

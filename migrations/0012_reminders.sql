-- 每天提醒複習(Web Push,見 worker/reminders.ts):瀏覽器給的推播位址、幾點、哪個時區、下一次該送的時間。
-- 不連到同步金鑰,也沒有牌組內容 —— 通知裡的張數是裝置自己算的。
-- failed_at:上次有送到就是 0,不然是最近一次送不到的時間(還沒送過的是設定的時間)。送的時候 0 的先送
CREATE TABLE reminders (
  endpoint TEXT PRIMARY KEY,
  time TEXT NOT NULL,
  tz TEXT NOT NULL,
  next_at INTEGER NOT NULL,
  failed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_reminders_next ON reminders(next_at);
-- 推播服務靠這組金鑰(VAPID)認出「是這個網站送的」。第一次用到時產生,只會有一列;換掉的話所有人都要重新訂閱
CREATE TABLE push_keys (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_key TEXT NOT NULL,
  private_jwk TEXT NOT NULL,
  subject TEXT NOT NULL
);

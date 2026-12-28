-- 每個來源 IP 一天上傳了多少(worker/budget.ts),隔天清掉。day 是從 1970 年算起的第幾天(UTC)
CREATE TABLE upload_usage (
  who TEXT NOT NULL,
  day INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (who, day)
);
-- 拉資料都帶著空間找,用的是 0003 加的 (namespace, server_seq);只有 server_seq 的這幾個從那之後就沒用到,
-- 每寫一列卻都要多維護一份(D1 的寫入按列數收費,索引也算)
DROP INDEX idx_decks_seq;
DROP INDEX idx_notes_seq;
DROP INDEX idx_cards_seq;
DROP INDEX idx_logs_seq;

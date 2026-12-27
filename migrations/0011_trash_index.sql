-- 每天的清理(worker/cleanup.ts)要找「刪掉很久、還留著文字內容」的列。只索引這種列:清過就離開索引,
-- 平常的寫入不多花力氣,找的時候也不必掃整張表
CREATE INDEX idx_decks_trash ON decks(updated_at) WHERE deleted <> 0 AND name <> '';
CREATE INDEX idx_notes_trash ON notes(updated_at) WHERE deleted <> 0 AND expression <> '';
CREATE INDEX idx_shares_created ON shares(created_at);

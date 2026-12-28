-- 例句(選填,可以多行:日文一行、翻譯一行)。舊 client 推上來的列沒有這欄:
-- 新的列用預設值,已經有的列留著原本的例句(見 worker/index.ts 的 buildRowStatements)。
ALTER TABLE notes ADD COLUMN example TEXT NOT NULL DEFAULT '';

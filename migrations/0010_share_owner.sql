-- 收回分享的連結:建立時給分享的人一組隨機的憑證,這裡只存它的 SHA-256。以前的分享沒有(NULL),照舊 180 天後清掉。
ALTER TABLE shares ADD COLUMN owner_hash TEXT;

ALTER TABLE users ADD COLUMN telegram_id TEXT;
ALTER TABLE users ADD COLUMN telegram_username TEXT;
ALTER TABLE users ADD COLUMN telegram_photo_url TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS users_telegram_id_unique
  ON users(telegram_id)
  WHERE telegram_id IS NOT NULL;

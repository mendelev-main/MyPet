ALTER TABLE mypet.accounts ADD COLUMN telegram_user_id text;
CREATE UNIQUE INDEX accounts_telegram_user_id ON mypet.accounts (telegram_user_id);

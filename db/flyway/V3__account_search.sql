ALTER TABLE mypet.accounts
  ADD COLUMN directory_id text NOT NULL DEFAULT gen_random_uuid()::text,
  ADD COLUMN display_name text NOT NULL DEFAULT '',
  ADD COLUMN name_key text NOT NULL DEFAULT '',
  ADD COLUMN telegram_username text;

CREATE UNIQUE INDEX accounts_directory_id ON mypet.accounts (directory_id);
CREATE INDEX accounts_name_key ON mypet.accounts (name_key text_pattern_ops);
CREATE INDEX accounts_telegram_username ON mypet.accounts (telegram_username);

UPDATE mypet.accounts a
SET display_name = recent.name, name_key = lower(trim(recent.name))
FROM (
  SELECT DISTINCT ON (owner) owner, name
  FROM mypet.sessions ORDER BY owner, expires DESC, token
) AS recent
WHERE a.owner = recent.owner;

GRANT SELECT ON mypet.accounts TO mypet_app;

CREATE TABLE IF NOT EXISTS mypet.accounts (
  owner text PRIMARY KEY,
  email text
);
CREATE INDEX IF NOT EXISTS accounts_email ON mypet.accounts (email);

CREATE TABLE IF NOT EXISTS mypet.pet_shares (
  id text PRIMARY KEY,
  pet_id text NOT NULL REFERENCES mypet.pets (id) ON DELETE CASCADE,
  member text NOT NULL REFERENCES mypet.accounts (owner) ON DELETE CASCADE,
  shared_email text NOT NULL,
  UNIQUE (pet_id, member)
);
CREATE INDEX IF NOT EXISTS pet_shares_member ON mypet.pet_shares (member, pet_id);

GRANT SELECT, INSERT, UPDATE ON mypet.accounts TO mypet_app;
GRANT SELECT, INSERT, DELETE ON mypet.pet_shares TO mypet_app;

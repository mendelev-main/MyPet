ALTER TABLE mypet.pet_shares
  ADD COLUMN full_access smallint NOT NULL DEFAULT 0
  CHECK (full_access IN (0, 1));

GRANT UPDATE (full_access) ON mypet.pet_shares TO mypet_app;

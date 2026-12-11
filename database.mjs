import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';

export function openDatabase({ connection, dataDir, production, privateDocker }) {
  if (production && !connection) throw new Error('DATABASE_URL is required in production');

  if (connection) {
    const url = new URL(connection);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
      throw new Error('DATABASE_URL must be a PostgreSQL connection URI');
    }
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (privateDocker) {
      if (url.hostname !== 'mypet-postgres' || url.pathname !== '/mypet' || url.username !== 'mypet_app') {
        throw new Error('Private Docker mode requires the dedicated My Pet database endpoint');
      }
      url.search = '?sslmode=disable';
    } else if (production || !local) {
      // The hosted connection must validate both the CA and the hostname.
      url.searchParams.set('sslmode', 'verify-full');
      url.searchParams.delete('uselibpqcompat');
    }
    const pool = new Pool({
      connectionString: url.toString(),
      connectionTimeoutMillis: 5000,
      query_timeout: 8000,
      max: 5,
    });
    pool.on('error', (error) => console.error('Idle PostgreSQL connection failed', error.code));
    return {
      schema: 'mypet.',
      petOrder: 'position',
      mergePetData: "p.data || $1::jsonb",
      setTherapy: `jsonb_set(p.data, '{therapy}',
        COALESCE(p.data->'therapy', '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb))`,
      setTherapyMark: `jsonb_set(p.data, '{therapyMarks}',
        COALESCE(p.data->'therapyMarks', '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb))`,
      appendVaccination: `jsonb_set(p.data, '{vaccinations}',
        jsonb_build_object($3::text, $4::jsonb) || COALESCE(p.data->'vaccinations', '{}'::jsonb))`,
      query: async (sql, ...parameters) => (await pool.query(sql, parameters)).rows,
    };
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'mypet.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS pets (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS pets_owner ON pets(owner);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts (owner TEXT PRIMARY KEY, email TEXT);
    CREATE INDEX IF NOT EXISTS accounts_email ON accounts(email);
    CREATE TABLE IF NOT EXISTS pet_shares (
      id TEXT PRIMARY KEY,
      pet_id TEXT NOT NULL REFERENCES pets(id) ON DELETE CASCADE,
      member TEXT NOT NULL REFERENCES accounts(owner) ON DELETE CASCADE,
      shared_email TEXT NOT NULL,
      UNIQUE (pet_id, member)
    );
    CREATE INDEX IF NOT EXISTS pet_shares_member ON pet_shares(member, pet_id);
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(pet_shares)').all().some(column => column.name === 'full_access')) {
      db.exec('ALTER TABLE pet_shares ADD COLUMN full_access INTEGER NOT NULL DEFAULT 0 CHECK (full_access IN (0, 1))');
    }
    if (!db.prepare('PRAGMA table_info(accounts)').all().some(column => column.name === 'directory_id')) {
      db.exec(`
        ALTER TABLE accounts ADD COLUMN directory_id TEXT;
        ALTER TABLE accounts ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE accounts ADD COLUMN name_key TEXT NOT NULL DEFAULT '';
        ALTER TABLE accounts ADD COLUMN telegram_username TEXT;
        UPDATE accounts SET directory_id = lower(hex(randomblob(16)));
        CREATE UNIQUE INDEX accounts_directory_id ON accounts(directory_id);
        CREATE INDEX accounts_name_key ON accounts(name_key);
        CREATE INDEX accounts_telegram_username ON accounts(telegram_username);
      `);
      const update = db.prepare('UPDATE accounts SET display_name = ?, name_key = ? WHERE owner = ?');
      for (const { owner, name } of db.prepare('SELECT owner, name FROM sessions ORDER BY expires, token').all()) {
        update.run(name, name.trim().toLowerCase(), owner);
      }
    }
    if (!db.prepare('PRAGMA table_info(accounts)').all().some(column => column.name === 'telegram_user_id')) {
      db.exec('ALTER TABLE accounts ADD COLUMN telegram_user_id TEXT');
      db.exec('CREATE UNIQUE INDEX accounts_telegram_user_id ON accounts(telegram_user_id)');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return {
    schema: '',
    petOrder: 'rowid',
    mergePetData: `json_set($1,
      '$.vaccinations', json(COALESCE(json_extract(p.data, '$.vaccinations'), '{}')),
      '$.therapy', json(COALESCE(json_extract(p.data, '$.therapy'), '{}')),
      '$.therapyMarks', json(COALESCE(json_extract(p.data, '$.therapyMarks'), '{}')))`,
    setTherapy: `json_set(p.data, '$.therapy',
      json_set(COALESCE(json_extract(p.data, '$.therapy'), '{}'), '$.' || $3, json($4)))`,
    setTherapyMark: `json_set(p.data, '$.therapyMarks',
      json_set(COALESCE(json_extract(p.data, '$.therapyMarks'), '{}'), '$."' || $3 || '"', json($4)))`,
    appendVaccination: `json_set(p.data, '$.vaccinations',
      json_patch(json_object($3, json($4)), COALESCE(json_extract(p.data, '$.vaccinations'), '{}')))`,
    query: (sql, ...parameters) => db.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(Object.fromEntries(parameters.map((value, index) => ['?' + (index + 1), value]))),
  };
}

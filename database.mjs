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
      query: async (sql, ...parameters) => (await pool.query(sql, parameters)).rows,
    };
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'mypet.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS pets (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS pets_owner ON pets(owner);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  return {
    schema: '',
    petOrder: 'rowid',
    query: (sql, ...parameters) => db.prepare(sql.replace(/\$\d+/g, '?')).all(...parameters),
  };
}

import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const origin = new URL(process.env.APP_ORIGIN || 'http://localhost:3000').origin;
const port = Number(process.env.PORT || 3000);
const demo = process.env.DEMO_ENABLED === 'true';
const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const google = Boolean(clientId && clientSecret);
const redirectUri = origin + '/auth/google/callback';
const secure = origin.startsWith('https:') ? '; Secure' : '';
const dataDir = process.env.DATA_DIR || 'data';
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(dataDir + '/mypet.sqlite');
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS pets (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS pets_owner ON pets(owner);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS oauth (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
`);

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
].map(([path, [file, type]]) => [path, { type, body: readFileSync(new URL('./public/' + file, import.meta.url)) }]));

const nonce = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value).digest('base64url');
const cookie = (key, value, age) => `${key}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
const json = (res, status, value) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
const redirect = (res, location) => res.writeHead(303, { Location: location }).end();
const fail = (status, message) => Object.assign(new Error(message), { status });
const insertSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
const deleteSession = db.prepare('DELETE FROM sessions WHERE token = ?');

function startSession(res, cookies, owner, name) {
  const token = nonce();
  const age = 30 * 24 * 60 * 60;
  db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
  deleteSession.run(hash(cookies.session || ''));
  insertSession.run(hash(token), owner, name, Date.now() + age * 1000);
  res.setHeader('Set-Cookie', [cookie('session', token, age), cookie('oauth_state', '', 0)]);
  redirect(res, '/');
}

async function body(req) {
  const limit = 2_500_000;
  if (Number(req.headers['content-length']) > limit) throw fail(413, 'Фото слишком большое.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw fail(413, 'Фото слишком большое.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw fail(400, 'Не удалось прочитать данные карточки.');
  }
}

function petData(input) {
  if (!input || typeof input !== 'object') throw fail(400, 'Заполните карточку.');
  const pet = {};
  for (const [field, max] of Object.entries({ name: 60, species: 40, breed: 80, sex: 20, birthday: 10, notes: 1000 })) {
    const value = input[field] ?? '';
    if (typeof value !== 'string' || value.length > max) throw fail(400, 'Проверьте длину полей.');
    pet[field] = value.trim();
  }
  if (!pet.name || !pet.species) throw fail(400, 'Укажите имя и вид питомца.');
  if (pet.birthday) {
    const parsed = new Date(pet.birthday + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pet.birthday) || !Number.isFinite(+parsed) ||
        parsed.toISOString().slice(0, 10) !== pet.birthday || pet.birthday > new Date().toISOString().slice(0, 10)) {
      throw fail(400, 'Укажите корректную дату рождения.');
    }
  }
  pet.weight = input.weight === '' ? null : (input.weight ?? null);
  if (pet.weight !== null && (typeof pet.weight !== 'number' || !(pet.weight > 0 && pet.weight <= 5000))) {
    throw fail(400, 'Укажите вес от 0 до 5000 кг.');
  }
  pet.photo = input.photo ?? '';
  if (typeof pet.photo !== 'string' || pet.photo.length > 2_000_000 ||
      (pet.photo && !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(pet.photo))) {
    throw fail(400, 'Выберите другое фото.');
  }
  return pet;
}

async function googleLogin(req, res, url, cookies) {
  if (!google) throw fail(404, 'Вход через Google пока не настроен.');
  if (url.pathname === '/auth/google') {
    const state = nonce();
    const verifier = nonce();
    db.prepare('DELETE FROM oauth WHERE expires <= ?').run(Date.now());
    db.prepare('INSERT INTO oauth VALUES (?, ?, ?)').run(hash(state), verifier, Date.now() + 600_000);
    res.setHeader('Set-Cookie', cookie('oauth_state', state, 600));
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid profile',
      state, code_challenge_method: 'S256', code_challenge: hash(verifier),
    });
    return redirect(res, 'https://accounts.google.com/o/oauth2/v2/auth?' + query);
  }

  res.setHeader('Set-Cookie', cookie('oauth_state', '', 0));
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!state || state !== cookies.oauth_state) return redirect(res, '/?login=failed');
  const flow = db.prepare('DELETE FROM oauth WHERE state = ? RETURNING verifier, expires').get(hash(state));
  if (!code || !flow || flow.expires <= Date.now()) return redirect(res, '/?login=failed');
  try {
    const token = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri,
        code_verifier: flow.verifier, grant_type: 'authorization_code',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!token.ok) return redirect(res, '/?login=failed');
    const { access_token: accessToken } = await token.json();
    if (!accessToken) return redirect(res, '/?login=failed');
    const profile = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + accessToken },
      signal: AbortSignal.timeout(10_000),
    });
    if (!profile.ok) return redirect(res, '/?login=failed');
    const { sub, name } = await profile.json();
    if (typeof sub !== 'string' || !sub) return redirect(res, '/?login=failed');
    return startSession(res, cookies, 'google:' + sub, name || 'Пользователь Google');
  } catch {
    return redirect(res, '/?login=failed');
  }
}

async function route(req, res) {
  const url = new URL(req.url, origin);
  const { pathname: path } = url;
  const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(part => part.trim().split('=', 2)));
  if (req.method !== 'GET' && req.headers.origin !== origin) throw fail(403, 'Запрос отклонён.');
  if (req.method === 'GET') {
    const asset = assets.get(path);
    if (asset) return res.writeHead(200, { 'Content-Type': asset.type }).end(asset.body);
    if (path === '/auth/google' || path === '/auth/google/callback') return googleLogin(req, res, url, cookies);
  }
  if (req.method === 'POST' && path === '/auth/demo' && demo) {
    const previous = db.prepare('SELECT owner FROM sessions WHERE token = ? AND expires > ?').get(hash(cookies.session || ''), Date.now());
    if (previous?.owner.startsWith('demo:')) return redirect(res, '/');
    return startSession(res, cookies, 'demo:' + randomUUID(), 'Демо');
  }
  if (req.method === 'POST' && path === '/auth/logout') {
    deleteSession.run(hash(cookies.session || ''));
    res.setHeader('Set-Cookie', cookie('session', '', 0));
    return redirect(res, '/');
  }

  const session = db.prepare('SELECT owner, name FROM sessions WHERE token = ? AND expires > ?').get(hash(cookies.session || ''), Date.now());
  if (req.method === 'GET' && path === '/api/session') {
    return json(res, 200, { name: session?.name ?? null, demo, google });
  }
  if (path === '/api/pets' && ['GET', 'POST'].includes(req.method)) {
    if (!session) throw fail(401, 'Войдите в личный кабинет.');
    if (req.method === 'GET') {
      const pets = db.prepare('SELECT id, data FROM pets WHERE owner = ? ORDER BY rowid DESC').all(session.owner);
      return json(res, 200, pets.map(({ id, data }) => ({ id, ...JSON.parse(data) })));
    }
    const pet = petData(await body(req));
    const id = randomUUID();
    db.prepare('INSERT INTO pets VALUES (?, ?, ?)').run(id, session.owner, JSON.stringify(pet));
    return json(res, 201, { id, ...pet });
  }

  const match = /^\/api\/pets\/([0-9a-f-]{36})$/.exec(path);
  if (match && ['PUT', 'DELETE'].includes(req.method)) {
    if (!session) throw fail(401, 'Войдите в личный кабинет.');
    const [, id] = match;
    if (req.method === 'DELETE') {
      const result = db.prepare('DELETE FROM pets WHERE id = ? AND owner = ?').run(id, session.owner);
      if (!result.changes) throw fail(404, 'Карточка не найдена.');
      return res.writeHead(204).end();
    }
    const pet = petData(await body(req));
    const result = db.prepare('UPDATE pets SET data = ? WHERE id = ? AND owner = ?').run(JSON.stringify(pet), id, session.owner);
    if (!result.changes) throw fail(404, 'Карточка не найдена.');
    return json(res, 200, { id, ...pet });
  }
  throw fail(404, 'Страница не найдена.');
}

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
  try {
    await route(req, res);
  } catch (error) {
    if (!error.status) console.error(error);
    json(res, error.status || 500, error.status ? error.message : 'Ошибка сервера.');
  }
}).listen(port, process.env.HOST || '127.0.0.1', () => console.log('My Pet: ' + origin));

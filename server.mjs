import { startReminders } from './reminders.mjs';
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { openDatabase } from './database.mjs';
import { telegramUserId, verifyTelegramLaunch } from './telegram-mini.mjs';

const production = process.env.NODE_ENV === 'production';
const origin = new URL(process.env.APP_ORIGIN || 'http://localhost:3000').origin;
if (production && !origin.startsWith('https://')) throw new Error('An HTTPS APP_ORIGIN is required in production');
const port = Number(process.env.PORT || 3000);
const demo = !production && process.env.DEMO_ENABLED === 'true';
const telegramIssuer = 'https://oauth.telegram.org';
const telegramKeys = createRemoteJWKSet(new URL(telegramIssuer + '/.well-known/jwks.json'));
const providers = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    scope: 'openid profile email', cookie: 'oauth_state',
  },
  telegram: {
    clientId: process.env.TELEGRAM_CLIENT_ID, clientSecret: process.env.TELEGRAM_CLIENT_SECRET,
    authorize: telegramIssuer + '/auth', token: telegramIssuer + '/token',
    scope: 'openid profile', cookie: 'telegram_oauth_state',
  },
};
const google = Boolean(providers.google.clientId && providers.google.clientSecret);
const telegram = /^[0-9]+$/.test(providers.telegram.clientId || '') && Boolean(providers.telegram.clientSecret);
const secure = origin.startsWith('https:') ? '; Secure' : '';
const { query, schema, petOrder, mergePetData, appendVaccination, setTherapy, setTherapyMark } = openDatabase({
  connection: process.env.DATABASE_URL,
  dataDir: process.env.DATA_DIR || 'data',
  production,
  privateDocker: process.env.DATABASE_PRIVATE_DOCKER === 'true',
});
const tables = Object.fromEntries(['pets', 'sessions', 'oauth', 'accounts', 'pet_shares'].map(name => [name, schema + name]));

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/loading-dog.webp', ['loading-dog.webp', 'image/webp']],
].map(([path, [file, type]]) => [path, { type, body: readFileSync(new URL('./public/' + file, import.meta.url)) }]));

const nonce = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value).digest('base64url');
const cookie = (key, value, age) => `${key}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
const json = (res, status, value) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
const redirect = (res, location) => res.writeHead(303, { Location: location }).end();
const fail = (status, message) => Object.assign(new Error(message), { status });
async function sessionFor(token) {
  if (!token) return undefined;
  const [session] = await query(
    `SELECT owner, name FROM ${tables.sessions} WHERE token = $1 AND expires > $2`, hash(token), Date.now(),
  );
  return session;
}

async function startSession(res, cookies, owner, name, returnJson = false) {
  const token = nonce();
  const age = 30 * 24 * 60 * 60;
  const now = Date.now();
  await query(`INSERT INTO ${tables.sessions} (token, owner, name, expires) VALUES ($1, $2, $3, $4)`,
    hash(token), owner, name, now + age * 1000);
  await query(`DELETE FROM ${tables.sessions} WHERE expires <= $1 OR token = $2`, now, hash(cookies.session || ''));
  res.setHeader('Set-Cookie', [cookie('session', token, age), cookie('oauth_state', '', 0), cookie('telegram_oauth_state', '', 0)]);
  if (returnJson) return json(res, 200, { name });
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

async function googleIdentity(token) {
  if (typeof token.access_token !== 'string' || !token.access_token) return null;
  const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: 'Bearer ' + token.access_token },
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!response.ok) return null;
  const claims = await response.json();
  return { sub: claims.sub, name: claims.name, email: claims.email_verified === true ? normalizeEmail(claims.email) : null };
}

async function telegramIdentity(token, clientId) {
  if (typeof token.id_token !== 'string') return null;
  const { payload } = await jwtVerify(token.id_token, telegramKeys, {
    algorithms: ['RS256'], issuer: telegramIssuer, audience: clientId,
    requiredClaims: ['sub', 'iat', 'exp'], maxTokenAge: '1 hour', clockTolerance: '10 seconds',
  });
  return { sub: payload.sub, name: payload.name || payload.preferred_username, email: null, username: normalizeTelegramUsername(payload.preferred_username), telegramId: telegramUserId(payload.id) };
}

async function oauthLogin(res, url, cookies, id) {
  const available = id === 'google' ? google : telegram;
  const providerName = id === 'google' ? 'Google' : 'Telegram';
  if (!available) throw fail(404, 'Вход через ' + providerName + ' пока не настроен.');
  const provider = providers[id];
  const redirectUri = origin + '/auth/' + id + '/callback';
  const failurePath = id === 'google' ? '/?login=failed' : '/?login=telegram';
  // Keep the deployed Google state keys compatible during an in-flight sign-in.
  const keyForState = (state) => hash(id === 'google' ? state : id + ':' + state);
  if (!url.pathname.endsWith('/callback')) {
    const state = nonce();
    const verifier = nonce();
    const now = Date.now();
    await query(`DELETE FROM ${tables.oauth} WHERE expires <= $1`, now);
    await query(`INSERT INTO ${tables.oauth} (state, verifier, expires) VALUES ($1, $2, $3)`, keyForState(state), verifier, now + 600_000);
    res.setHeader('Set-Cookie', cookie(provider.cookie, state, 600));
    const parameters = new URLSearchParams({
      client_id: provider.clientId, redirect_uri: redirectUri, response_type: 'code', scope: provider.scope,
      state, code_challenge_method: 'S256', code_challenge: hash(verifier),
    });
    return redirect(res, provider.authorize + '?' + parameters);
  }

  res.setHeader('Set-Cookie', cookie(provider.cookie, '', 0));
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!state || state !== cookies[provider.cookie]) return redirect(res, failurePath);
  const [flow] = await query(`DELETE FROM ${tables.oauth} WHERE state = $1 RETURNING verifier, expires`, keyForState(state));
  if (!code || !flow || flow.expires <= Date.now()) return redirect(res, failurePath);
  try {
    const parameters = new URLSearchParams({
      client_id: provider.clientId, code, redirect_uri: redirectUri,
      code_verifier: flow.verifier, grant_type: 'authorization_code',
    });
    const headers = {};
    if (id === 'google') parameters.set('client_secret', provider.clientSecret);
    else headers.Authorization = 'Basic ' + Buffer.from(provider.clientId + ':' + provider.clientSecret).toString('base64');
    const response = await fetch(provider.token, {
      method: 'POST', headers, body: parameters, signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
    if (!response.ok) return redirect(res, failurePath);
    const token = await response.json();
    const identity = await (id === 'google' ? googleIdentity(token) : telegramIdentity(token, provider.clientId));
    if (typeof identity?.sub !== 'string' || !identity.sub || identity.sub.length > 255) return redirect(res, failurePath);
    const providerOwner = id + ':' + identity.sub;
    let owner = providerOwner;
    let telegramId = identity.telegramId ?? null;
    if (telegramId) {
      const accounts = await query(`SELECT owner, telegram_user_id FROM ${tables.accounts}
        WHERE owner = $1 OR telegram_user_id = $2`, providerOwner, telegramId);
      const legacy = accounts.find(account => account.owner === providerOwner);
      const linked = accounts.find(account => account.telegram_user_id === telegramId);
      if (!legacy && linked) owner = linked.owner;
      // Preserve an existing browser profile if it predates the verified ID and both profiles contain user data.
      if (legacy && linked && linked.owner !== legacy.owner) telegramId = null;
    }
    const name = (typeof identity.name === 'string' ? identity.name.trim().slice(0, 100) : '') || 'Пользователь ' + providerName;
    await query(`INSERT INTO ${tables.accounts} (owner, email, directory_id, display_name, name_key, telegram_username, telegram_user_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (owner) DO UPDATE SET email = excluded.email, display_name = excluded.display_name,
        name_key = excluded.name_key, telegram_username = excluded.telegram_username,
        telegram_user_id = COALESCE(excluded.telegram_user_id, accounts.telegram_user_id)`,
    owner, identity.email, randomUUID(), name, name.toLowerCase(), identity.username ?? null, telegramId);
    return await startSession(res, cookies, owner, name || 'Пользователь ' + providerName);
  } catch {
    return redirect(res, failurePath);
  }
}

async function telegramMiniLogin(req, res, cookies) {
  if (!telegram) throw fail(404, 'Вход через Telegram пока не настроен.');
  const launch = verifyTelegramLaunch((await body(req))?.initData, providers.telegram.clientId);
  if (!launch) throw fail(401, 'Закройте и заново откройте My Pet через бота Telegram.');

  await query(`DELETE FROM ${tables.oauth} WHERE expires <= $1`, Date.now());
  const [claim] = await query(`INSERT INTO ${tables.oauth} (state, verifier, expires) VALUES ($1, $2, $3)
    ON CONFLICT (state) DO NOTHING RETURNING state`, hash('mini-app:' + launch.signature), '', launch.expires);
  if (!claim) throw fail(401, 'Закройте и заново откройте My Pet через бота Telegram.');
  const username = normalizeTelegramUsername(launch.username);
  const name = launch.name || username || 'Пользователь Telegram';
  await query(`INSERT INTO ${tables.accounts}
    (owner, email, directory_id, display_name, name_key, telegram_username, telegram_user_id)
    VALUES ($1, NULL, $2, $3, $4, $5, $6)
    ON CONFLICT (telegram_user_id) DO NOTHING`,
  'telegram:mini:' + launch.id, randomUUID(), name, name.toLowerCase(), username, launch.id);
  const [account] = await query(`SELECT owner, display_name FROM ${tables.accounts} WHERE telegram_user_id = $1`, launch.id);
  return startSession(res, cookies, account.owner, account.display_name || 'Пользователь Telegram', true);
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

const fullPetAccess = (actor) => `(p.owner = ${actor} OR EXISTS (
  SELECT 1 FROM ${tables.pet_shares} permission
  WHERE permission.pet_id = p.id AND permission.member = ${actor} AND permission.full_access = 1
))`;

function sharePermission(value) {
  if (typeof value !== 'boolean') throw fail(400, 'Укажите уровень доступа.');
  return Number(value);
}

function normalizeTelegramUsername(value) {
  if (typeof value !== 'string') return null;
  const username = value.trim().replace(/^(?:https:\/\/)?t\.me\//i, '').replace(/^@/, '').replace(/\/$/, '').toLowerCase();
  return /^[a-z0-9_]{3,32}$/.test(username) ? username : null;
}

function accountCard(account) {
  const provider = account.owner.startsWith('telegram:') ? 'Telegram' : 'Google';
  return { name: account.display_name || 'Пользователь ' + provider, provider, username: account.telegram_username };
}

async function searchShareAccounts(res, session, petId, raw) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const input = (raw || '').trim().toLowerCase();
  if (input.length < 3 || input.length > 254) throw fail(400, 'Введите от 3 до 254 символов для поиска.');
  const [allowed] = await query(`SELECT p.id FROM ${tables.pets} p WHERE p.id = $1 AND ${fullPetAccess('$2')}
    AND EXISTS (SELECT 1 FROM ${tables.accounts} actor WHERE actor.owner = $2)`, petId, session.owner);
  if (!allowed) throw fail(404, 'Карточка не найдена.');
  const email = normalizeEmail(input);
  const handle = normalizeTelegramUsername(input);
  const exact = Boolean(email || input.startsWith('@') || /^(https:\/\/)?t\.me\//.test(input));
  const prefix = exact ? null : input.replace(/[!%_]/g, '!$&') + '%';
  const matches = await query(`SELECT a.owner, a.directory_id, a.display_name, a.telegram_username
    FROM ${tables.accounts} a JOIN ${tables.pets} p ON p.id = $1
    WHERE a.owner <> $2 AND a.owner <> p.owner AND a.directory_id IS NOT NULL AND ${fullPetAccess('$2')}
      AND NOT EXISTS (SELECT 1 FROM ${tables.pet_shares} s WHERE s.pet_id = p.id AND s.member = a.owner)
      AND (a.email = $3 OR a.telegram_username = $4 OR a.name_key LIKE $5 ESCAPE '!')
    ORDER BY a.name_key, a.directory_id LIMIT 8`, petId, session.owner, email, handle, prefix);
  return json(res, 200, matches.map(account => ({ id: account.directory_id, ...accountCard(account) })));
}

async function sharePet(req, res, session, petId, shareId) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const [pet] = await query(`SELECT p.owner FROM ${tables.pets} p WHERE p.id = $1 AND ${fullPetAccess('$2')}`, petId, session.owner);
  if (!pet) throw fail(404, 'Карточка не найдена.');
  if (req.method === 'GET') {
    const shares = await query(`SELECT s.id, s.shared_email, s.full_access, a.owner, a.display_name, a.telegram_username
      FROM ${tables.pet_shares} s JOIN ${tables.accounts} a ON a.owner = s.member
      WHERE s.pet_id = $1 AND s.member <> $2 ORDER BY a.name_key, s.shared_email`, petId, session.owner);
    return json(res, 200, shares.map(account => ({
      id: account.id, ...accountCard(account), email: account.shared_email, fullAccess: Boolean(account.full_access),
    })));
  }

  if (shareId) {
    const allowed = `EXISTS (SELECT 1 FROM ${tables.pets} p WHERE p.id = $2 AND ${fullPetAccess('$3')})`;
    let changed;
    if (req.method === 'DELETE') {
      [changed] = await query(`DELETE FROM ${tables.pet_shares}
        WHERE id = $1 AND pet_id = $2 AND member <> $3 AND ${allowed} RETURNING id`, shareId, petId, session.owner);
    } else {
      const mode = sharePermission((await body(req))?.fullAccess);
      [changed] = await query(`UPDATE ${tables.pet_shares} SET full_access = $4
        WHERE id = $1 AND pet_id = $2 AND member <> $3 AND ${allowed} RETURNING id`, shareId, petId, session.owner, mode);
    }
    if (!changed) throw fail(404, 'Доступ не найден.');
    return res.writeHead(204).end();
  }

  const [account] = await query(`SELECT email FROM ${tables.accounts} WHERE owner = $1`, session.owner);
  if (!account) throw fail(403, 'Войдите через Google или Telegram, чтобы поделиться питомцем.');
  const input = await body(req);
  const mode = sharePermission(input?.fullAccess ?? false);
  let matches;
  let sharedEmail = '';
  if (typeof input?.recipientId === 'string' && /^[0-9a-f-]{32,36}$/.test(input.recipientId)) {
    matches = await query(`SELECT owner, email FROM ${tables.accounts} WHERE directory_id = $1`, input.recipientId);
  } else {
    const email = normalizeEmail(input?.email);
    if (!email) throw fail(400, 'Выберите аккаунт пользователя.');
    sharedEmail = email;
    matches = await query(`SELECT owner, email FROM ${tables.accounts} WHERE email = $1 LIMIT 2`, email);
  }
  if (matches.length !== 1) throw fail(404, 'Аккаунт не найден. Попросите получателя войти в My Pet.');
  const recipient = matches[0];
  if (recipient.owner === pet.owner || recipient.owner === session.owner) {
    throw fail(400, 'У этого пользователя уже есть доступ к питомцу.');
  }
  await query(`INSERT INTO ${tables.pet_shares} (id, pet_id, member, shared_email, full_access)
    SELECT $1, p.id, $2, $3, $6 FROM ${tables.pets} p WHERE p.id = $4 AND ${fullPetAccess('$5')}
    ON CONFLICT (pet_id, member) DO NOTHING`, randomUUID(), recipient.owner, sharedEmail, petId, session.owner, mode);
  return res.writeHead(204).end();
}

function vaccinationData(input) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const givenOn = input?.givenOn;
  const validityMonths = input?.validityMonths;
  const date = typeof givenOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(givenOn)
    ? new Date(givenOn + 'T00:00:00Z') : new Date(NaN);
  const latest = new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10);
  if (!name || name.length > 100) throw fail(400, 'Укажите название вакцины до 100 символов.');
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== givenOn || givenOn < '1900-01-01' || givenOn > latest) {
    throw fail(400, 'Укажите корректную дату прививки.');
  }
  if (!Number.isInteger(validityMonths) || validityMonths < 1 || validityMonths > 120) {
    throw fail(400, 'Укажите срок действия от 1 до 120 месяцев.');
  }
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + validityMonths);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return { name, givenOn, validityMonths, dueOn: date.toISOString().slice(0, 10) };
}

async function addVaccination(req, res, session, petId, vaccinationId) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const input = await body(req);
  const vaccine = vaccinationData(input);
  if (input.previousId !== undefined) {
    if (typeof input.previousId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.previousId)) {
      throw fail(400, 'Не удалось определить предыдущее напоминание.');
    }
    const [existing] = await query(`SELECT p.data FROM ${tables.pets} p WHERE p.id = $1 AND ${fullPetAccess('$2')}`, petId, session.owner);
    if (!existing) throw fail(404, 'Карточка не найдена.');
    const data = typeof existing.data === 'string' ? JSON.parse(existing.data) : existing.data;
    const previous = data.vaccinations?.[input.previousId];
    if (!previous || vaccine.givenOn < previous.givenOn) throw fail(400, 'Дата новой прививки должна быть не раньше предыдущей.');
    const key = createHash('sha256').update('vaccination:' + input.previousId).digest('hex').slice(0, 32);
    vaccinationId = key.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }
  const [updated] = await query(`UPDATE ${tables.pets} AS p SET data = ${appendVaccination}
    WHERE p.id = $1 AND ${fullPetAccess('$2')} RETURNING data`, petId, session.owner, vaccinationId, JSON.stringify(vaccine));
  if (!updated) throw fail(404, 'Карточка не найдена.');
  const data = typeof updated.data === 'string' ? JSON.parse(updated.data) : updated.data;
  return json(res, 200, data.vaccinations ?? {});
}

function therapyDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1900-01-01') return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}

function therapyData(input) {
  if (!input || typeof input !== 'object') throw fail(400, 'Заполните курс терапии.');
  const fields = {};
  for (const [field, max] of Object.entries({ name: 100, dose: 80, method: 80, instructions: 500 })) {
    const value = input[field] ?? '';
    if (typeof value !== 'string' || value.length > max) throw fail(400, 'Проверьте длину полей терапии.');
    fields[field] = value.trim();
  }
  if (!fields.name) throw fail(400, 'Укажите название препарата.');
  const { startOn, endOn = '', times, meal = '' } = input;
  if (!therapyDate(startOn) || (endOn !== '' && (!therapyDate(endOn) || endOn < startOn))) {
    throw fail(400, 'Проверьте даты курса. Окончание не может быть раньше начала.');
  }
  if (!Array.isArray(times) || times.length < 1 || times.length > 24 ||
      times.some(time => typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) ||
      new Set(times).size !== times.length) {
    throw fail(400, 'Укажите разное время для каждого приёма.');
  }
  if (!['', 'before', 'with', 'after', 'either'].includes(meal)) throw fail(400, 'Проверьте выбранное условие приёма.');
  return { ...fields, startOn, endOn, times: [...times].sort(), meal };
}

async function saveTherapy(req, res, session, petId, therapyId) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const record = therapyData(await body(req));
  const [updated] = await query(`UPDATE ${tables.pets} AS p SET data = ${setTherapy}
    WHERE p.id = $1 AND ${fullPetAccess('$2')} RETURNING data`, petId, session.owner, therapyId, JSON.stringify(record));
  if (!updated) throw fail(404, 'Карточка не найдена.');
  const data = typeof updated.data === 'string' ? JSON.parse(updated.data) : updated.data;
  return json(res, 200, data.therapy);
}

const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

async function completeTherapy(session, petId, therapyId, input) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const { day, time } = input ?? {};
  let { actualTime } = input ?? {};
  if (actualTime && reminders.enabled) {
    const [zone] = await query('SELECT zone FROM mypet.bot_zones WHERE pet=$1',petId);
    if(zone) actualTime=new Intl.DateTimeFormat('en-GB',{timeZone:zone.zone,hour:'2-digit',minute:'2-digit'}).format(new Date());
  }
  const latest = new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10);
  if (!therapyDate(day) || day > latest || typeof time !== 'string' || !clockTime.test(time) ||
      (actualTime !== null && (typeof actualTime !== 'string' || !clockTime.test(actualTime)))) {
    throw fail(400, 'Проверьте дату и время приёма.');
  }
  const [pet] = await query(`SELECT p.data FROM ${tables.pets} p WHERE p.id = $1 AND ${fullPetAccess('$2')}`, petId, session.owner);
  if (!pet) throw fail(404, 'Карточка не найдена.');
  const data = typeof pet.data === 'string' ? JSON.parse(pet.data) : pet.data;
  const key = [therapyId, day, time].join('/');
  const course = data.therapy?.[therapyId];
  const previous = data.therapyMarks?.[key];
  if ((!previous || (actualTime && !previous.actualTime)) && (!course || course.startOn > day || (course.endOn && course.endOn < day) || !course.times.includes(time))) {
    throw fail(404, 'Назначение на это время не найдено.');
  }
  if (actualTime && previous?.actualTime) return previous;
  const mark = { day, time, therapyId, actor: session.name, name: previous?.name ?? course.name, dose: previous?.dose ?? course.dose, actualTime };
  const available = schema ? "(p.data->'therapyMarks'->$3->>'actualTime') IS NULL"
    : "json_extract(p.data, '$.therapyMarks.' || char(34) || $3 || char(34) || '.actualTime') IS NULL";
  const [updated] = await query(`UPDATE ${tables.pets} AS p SET data = ${setTherapyMark}
    WHERE p.id = $1 AND ${fullPetAccess('$2')} ${actualTime ? 'AND '+available : ''} RETURNING id`, petId, session.owner, key, JSON.stringify(mark));
  if (updated) return mark;
  const [latestPet] = await query(`SELECT p.data FROM ${tables.pets} p WHERE p.id=$1 AND ${fullPetAccess('$2')}`,petId,session.owner);
  if (!latestPet) throw fail(404,'Карточка недоступна.');
  const latestData = typeof latestPet.data==='string' ? JSON.parse(latestPet.data) : latestPet.data;
  return latestData.therapyMarks[key];
}

const reminders = startReminders({query,origin,complete:completeTherapy,fail});

async function route(req, res) {
  const url = new URL(req.url, origin);
  const { pathname: path } = url;
  const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(part => part.trim().split('=', 2)));
  if (req.method !== 'GET' && req.headers.origin !== origin) throw fail(403, 'Запрос отклонён.');
  if (req.method === 'GET') {
    if (path === '/healthz') {
      try {
        await query(`SELECT
          EXISTS (SELECT 1 FROM ${tables.pets}),
          EXISTS (SELECT 1 FROM ${tables.sessions}),
          EXISTS (SELECT 1 FROM ${tables.oauth}),
          EXISTS (SELECT directory_id, telegram_user_id FROM ${tables.accounts}),
          EXISTS (SELECT full_access FROM ${tables.pet_shares})`);
        return json(res, 200, { ok: true });
      } catch {
        return json(res, 503, { ok: false });
      }
    }
    const asset = assets.get(path === '/mini-app' ? '/' : path);
    if (asset) {
      const headers = { 'Content-Type': asset.type };
      if (['/', '/mini-app', '/app.js', '/style.css'].includes(path)) headers['Cache-Control'] = 'no-cache';
      return res.writeHead(200, headers).end(asset.body);
    }
    const login = /^\/auth\/(google|telegram)(?:\/callback)?$/.exec(path);
    if (login) return oauthLogin(res, url, cookies, login[1]);
  }
  if (req.method === 'POST' && path === '/auth/telegram/mini-app') return telegramMiniLogin(req, res, cookies);
  if (req.method === 'POST' && path === '/auth/demo' && demo) {
    const previous = await sessionFor(cookies.session);
    if (previous?.owner.startsWith('demo:')) return redirect(res, '/');
    return startSession(res, cookies, 'demo:' + randomUUID(), 'Демо');
  }
  if (req.method === 'POST' && path === '/auth/logout') {
    if (cookies.session) await query(`DELETE FROM ${tables.sessions} WHERE token = $1`, hash(cookies.session));
    res.setHeader('Set-Cookie', cookie('session', '', 0));
    return redirect(res, '/');
  }

  const session = await sessionFor(cookies.session);
  if (req.method === 'POST' && path === '/auth/telegram/return') {
    const { code } = (await body(req)) ?? {};
    const account = await reminders.redeemReturn(code, session?.owner);
    if (!account) throw fail(401, 'Ссылка на вход недействительна или срок её действия истёк.');
    return startSession(res, cookies, account.owner, account.display_name || 'Пользователь Telegram', true);
  }
  if (req.method === 'GET' && path === '/api/session') {
    return json(res, 200, { name: session?.name ?? null, demo, google, telegram, reminders:reminders.enabled && !session?.owner.startsWith('demo:') });
  }
  const reminderApi = /^\/api\/reminders(?:\/(link|confirm|subscribe))?$/.exec(path);
  if (reminderApi && req.method === (reminderApi[1] ? 'POST' : 'GET')) {
    if (!session || session.owner.startsWith('demo:')) throw fail(401,'Войдите в аккаунт.');
    return json(res,200,await reminders.settings(session.owner,reminderApi[1],reminderApi[1] === 'subscribe' ? await body(req) : {}));
  }
  const members = /^\/api\/pets\/([0-9a-f-]{36})\/members$/.exec(path);
  if (members && req.method === 'GET') {
    if (!session) throw fail(401,'Войдите в аккаунт.');
    const subscribed = reminders.enabled ? 'EXISTS(SELECT 1 FROM mypet.bot_recipients r WHERE r.pet=$1 AND r.owner=m.member)' : '0';
    const rows = await query(`WITH visible AS (SELECT p.owner FROM ${tables.pets} p WHERE p.id=$1 AND
      (p.owner=$2 OR EXISTS(SELECT 1 FROM ${tables.pet_shares} a WHERE a.pet_id=p.id AND a.member=$2))),
      members AS (SELECT owner AS member,2 AS level FROM visible UNION ALL SELECT s.member,s.full_access
      FROM ${tables.pet_shares} s,visible WHERE s.pet_id=$1)
      SELECT a.display_name,m.level,${subscribed} AS subscribed FROM members m LEFT JOIN ${tables.accounts} a ON a.owner=m.member
      ORDER BY m.level DESC,a.display_name`,members[1],session.owner);
    if (!rows.length) throw fail(404,'Карточка недоступна.');
    return json(res,200,rows.map(r=>({name:r.display_name||'Владелец',level:r.level,subscribed:Boolean(r.subscribed)})));
  }
  const accountSearch = /^\/api\/pets\/([0-9a-f-]{36})\/share-accounts$/.exec(path);
  if (accountSearch && req.method === 'GET') return searchShareAccounts(res, session, accountSearch[1], url.searchParams.get('q'));
  const shares = /^\/api\/pets\/([0-9a-f-]{36})\/shares(?:\/([0-9a-f-]{36}))?$/.exec(path);
  if (shares && (shares[2] ? ['PUT', 'DELETE'].includes(req.method) : ['GET', 'POST'].includes(req.method))) {
    return sharePet(req, res, session, shares[1], shares[2]);
  }
  const vaccination = /^\/api\/pets\/([0-9a-f-]{36})\/vaccinations\/([0-9a-f-]{36})$/.exec(path);
  if (vaccination && req.method === 'PUT') return addVaccination(req, res, session, vaccination[1], vaccination[2]);
  const therapy = /^\/api\/pets\/([0-9a-f-]{36})\/therapy\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(path);
  if (therapy && req.method === 'PUT') return saveTherapy(req, res, session, therapy[1], therapy[2]);
  const therapyMark = /^\/api\/pets\/([0-9a-f-]{36})\/therapy\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/mark$/.exec(path);
  if (therapyMark && req.method === 'PUT') return json(res,200,await completeTherapy(session,therapyMark[1],therapyMark[2],await body(req)));
  if (path === '/api/pets' && ['GET', 'POST'].includes(req.method)) {
    if (!session) throw fail(401, 'Войдите в личный кабинет.');
    if (req.method === 'GET') {
      const pets = await query(`SELECT p.id, p.data, p.owner, s.full_access FROM ${tables.pets} p
        LEFT JOIN ${tables.pet_shares} s ON s.pet_id = p.id AND s.member = $1
        WHERE p.owner = $1 OR s.member IS NOT NULL ORDER BY p.${petOrder} DESC`, session.owner);
      return json(res, 200, pets.map(({ id, data, owner, full_access }) => ({
        id, ...(typeof data === 'string' ? JSON.parse(data) : data), shared: owner !== session.owner, fullAccess: owner === session.owner || Boolean(full_access),
      })));
    }
    const pet = petData(await body(req));
    const id = randomUUID();
    await query(`INSERT INTO ${tables.pets} (id, owner, data) VALUES ($1, $2, $3)`, id, session.owner, JSON.stringify(pet));
    return json(res, 201, { id, ...pet });
  }

  const match = /^\/api\/pets\/([0-9a-f-]{36})$/.exec(path);
  if (match && ['PUT', 'DELETE'].includes(req.method)) {
    if (!session) throw fail(401, 'Войдите в личный кабинет.');
    const [, id] = match;
    if (req.method === 'DELETE') {
      const [removed] = await query(`DELETE FROM ${tables.pets} AS p WHERE p.id = $1 AND ${fullPetAccess('$2')} RETURNING id`, id, session.owner);
      if (!removed) throw fail(404, 'Карточка не найдена.');
      return res.writeHead(204).end();
    }
    const pet = petData(await body(req));
    const [updated] = await query(`UPDATE ${tables.pets} AS p SET data = ${mergePetData} WHERE p.id = $2 AND ${fullPetAccess('$3')} RETURNING id`, JSON.stringify(pet), id, session.owner);
    if (!updated) throw fail(404, 'Карточка не найдена.');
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
}).listen(port, process.env.HOST || (production ? '0.0.0.0' : '127.0.0.1'), () => console.log('My Pet: ' + origin));

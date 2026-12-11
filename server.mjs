import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { openDatabase } from './database.mjs';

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

async function startSession(res, cookies, owner, name) {
  const token = nonce();
  const age = 30 * 24 * 60 * 60;
  const now = Date.now();
  await query(`INSERT INTO ${tables.sessions} (token, owner, name, expires) VALUES ($1, $2, $3, $4)`,
    hash(token), owner, name, now + age * 1000);
  await query(`DELETE FROM ${tables.sessions} WHERE expires <= $1 OR token = $2`, now, hash(cookies.session || ''));
  res.setHeader('Set-Cookie', [cookie('session', token, age), cookie('oauth_state', '', 0), cookie('telegram_oauth_state', '', 0)]);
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
  return { sub: payload.sub, name: payload.name || payload.preferred_username, email: null };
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
    const owner = id + ':' + identity.sub;
    await query(`INSERT INTO ${tables.accounts} (owner, email) VALUES ($1, $2)
      ON CONFLICT (owner) DO UPDATE SET email = excluded.email`, owner, identity.email);
    const name = typeof identity.name === 'string' ? identity.name.trim().slice(0, 100) : '';
    return await startSession(res, cookies, owner, name || 'Пользователь ' + providerName);
  } catch {
    return redirect(res, failurePath);
  }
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

async function sharePet(req, res, session, petId, shareId) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const [pet] = await query(`SELECT p.owner FROM ${tables.pets} p WHERE p.id = $1 AND ${fullPetAccess('$2')}`, petId, session.owner);
  if (!pet) throw fail(404, 'Карточка не найдена.');
  if (req.method === 'GET') {
    const shares = await query(`SELECT id, shared_email AS email, full_access FROM ${tables.pet_shares}
      WHERE pet_id = $1 AND member <> $2 ORDER BY shared_email`, petId, session.owner);
    return json(res, 200, shares.map(({ id, email, full_access }) => ({ id, email, fullAccess: Boolean(full_access) })));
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
  if (!account?.email) throw fail(403, 'Войдите заново через Google, чтобы подтвердить свой email.');
  const input = await body(req);
  const email = normalizeEmail(input?.email);
  const mode = sharePermission(input?.fullAccess ?? false);
  if (!email) throw fail(400, 'Введите корректный email.');
  if (email === account.email) throw fail(400, 'У вас уже есть доступ к этому питомцу.');
  const matches = await query(`SELECT owner FROM ${tables.accounts} WHERE email = $1 LIMIT 2`, email);
  if (matches.length !== 1) {
    throw fail(404, 'Не удалось добавить пользователя. Проверьте адрес и попросите его войти в My Pet через Google.');
  }
  if (matches[0].owner === pet.owner) throw fail(400, 'У создателя уже есть полный доступ.');
  await query(`INSERT INTO ${tables.pet_shares} (id, pet_id, member, shared_email, full_access)
    SELECT $1, p.id, $2, $3, $6 FROM ${tables.pets} p WHERE p.id = $4 AND ${fullPetAccess('$5')}
    ON CONFLICT (pet_id, member) DO NOTHING`, randomUUID(), matches[0].owner, email, petId, session.owner, mode);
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

async function markTherapy(req, res, session, petId, therapyId) {
  if (!session) throw fail(401, 'Войдите в личный кабинет.');
  const { day, time, actualTime } = (await body(req)) ?? {};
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
  if (!previous && (!course || course.startOn > day || (course.endOn && course.endOn < day) || !course.times.includes(time))) {
    throw fail(404, 'Назначение на это время не найдено.');
  }
  const mark = { day, time, therapyId, name: previous?.name ?? course.name, dose: previous?.dose ?? course.dose, actualTime };
  const [updated] = await query(`UPDATE ${tables.pets} AS p SET data = ${setTherapyMark}
    WHERE p.id = $1 AND ${fullPetAccess('$2')} RETURNING id`, petId, session.owner, key, JSON.stringify(mark));
  if (!updated) throw fail(404, 'Карточка не найдена.');
  return json(res, 200, mark);
}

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
          EXISTS (SELECT 1 FROM ${tables.accounts}),
          EXISTS (SELECT full_access FROM ${tables.pet_shares})`);
        return json(res, 200, { ok: true });
      } catch {
        return json(res, 503, { ok: false });
      }
    }
    const asset = assets.get(path);
    if (asset) return res.writeHead(200, { 'Content-Type': asset.type }).end(asset.body);
    const login = /^\/auth\/(google|telegram)(?:\/callback)?$/.exec(path);
    if (login) return oauthLogin(res, url, cookies, login[1]);
  }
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
  if (req.method === 'GET' && path === '/api/session') {
    return json(res, 200, { name: session?.name ?? null, demo, google, telegram });
  }
  const shares = /^\/api\/pets\/([0-9a-f-]{36})\/shares(?:\/([0-9a-f-]{36}))?$/.exec(path);
  if (shares && (shares[2] ? ['PUT', 'DELETE'].includes(req.method) : ['GET', 'POST'].includes(req.method))) {
    return sharePet(req, res, session, shares[1], shares[2]);
  }
  const vaccination = /^\/api\/pets\/([0-9a-f-]{36})\/vaccinations\/([0-9a-f-]{36})$/.exec(path);
  if (vaccination && req.method === 'PUT') return addVaccination(req, res, session, vaccination[1], vaccination[2]);
  const therapy = /^\/api\/pets\/([0-9a-f-]{36})\/therapy\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(path);
  if (therapy && req.method === 'PUT') return saveTherapy(req, res, session, therapy[1], therapy[2]);
  const therapyMark = /^\/api\/pets\/([0-9a-f-]{36})\/therapy\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/mark$/.exec(path);
  if (therapyMark && req.method === 'PUT') return markTherapy(req, res, session, therapyMark[1], therapyMark[2]);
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

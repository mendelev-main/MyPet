import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const port = '3013';
const origin = 'http://127.0.0.1:' + port;
const dataDir = await mkdtemp(join(tmpdir(), 'mypet-test-'));
const database = process.env.TEST_DATABASE_URL || '';
if (database && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname)) {
  throw new Error('Storage checks require a local test database');
}
const server = spawn(process.execPath, ['server.mjs'], {
  env: {
    ...process.env, HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin,
    NODE_ENV: 'test', DATA_DIR: dataDir, DATABASE_URL: database, DEMO_ENABLED: 'true',
    GOOGLE_CLIENT_ID: 'test-oauth-client', GOOGLE_CLIENT_SECRET: 'test-oauth-secret',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const exited = new Promise((resolve) => server.once('close', resolve));

function call(path, method = 'GET', cookie = '', data) {
  return fetch(origin + path, {
    method,
    redirect: 'manual',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

async function login() {
  const response = await call('/auth/demo', 'POST');
  assert.equal(response.status, 303);
  return response.headers.getSetCookie()[0].split(';')[0];
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 30 && server.exitCode === null; attempt += 1) {
    const health = await call('/healthz').catch(() => undefined);
    if (health?.ok) {
      ready = true;
      break;
    }
    await delay(100);
  }
  assert.ok(ready, 'The fixture server must pass its storage health check');
  assert.equal((await call('/api/pets')).status, 401);

  const oauth = await call('/auth/google');
  assert.equal(oauth.status, 303);
  const authorization = new URL(oauth.headers.get('location'));
  assert.equal(authorization.origin, 'https://accounts.google.com');
  assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/auth/google/callback');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  const oauthState = authorization.searchParams.get('state');
  assert.ok(oauthState);
  const oauthCookie = oauth.headers.getSetCookie()[0].split(';')[0];
  assert.equal(oauthCookie, 'oauth_state=' + oauthState);
  const declined = await call('/auth/google/callback?state=' + oauthState + '&error=access_denied', 'GET', oauthCookie);
  assert.equal(declined.status, 303);
  assert.equal(declined.headers.get('location'), '/?login=failed');


  const first = await login();
  const second = await login();
  const pet = { name: 'Луна', species: 'Кошка', weight: 4.2, photo: 'data:image/jpeg;base64,/9j/2Q==' };
  const creation = await call('/api/pets', 'POST', first, pet);
  assert.equal(creation.status, 201);
  const added = await creation.json();
  assert.equal(added.photo, pet.photo);
  const another = await call('/api/pets', 'POST', first, { ...pet, name: 'Туча' });
  assert.equal(another.status, 201);

  const entry = '/api/pets/' + added.id;
  assert.deepEqual(await (await call('/api/pets', 'GET', second)).json(), []);
  assert.equal((await call(entry, 'PUT', second, pet)).status, 404);
  assert.equal((await call(entry, 'DELETE', second)).status, 404);
  const edit = await call(entry, 'PUT', first, { ...pet, weight: 4.5 });
  assert.equal(edit.status, 200);
  const list = await (await call('/api/pets', 'GET', first)).json();
  assert.deepEqual(list.map(({ name, weight, photo }) => [name, weight, photo]), [
    ['Туча', 4.2, pet.photo], ['Луна', 4.5, pet.photo],
  ]);
  assert.equal((await call(entry, 'DELETE', first)).status, 204);
  const remaining = await another.json();
  assert.equal((await call('/api/pets/' + remaining.id, 'DELETE', first)).status, 204);
  assert.equal((await call('/auth/logout', 'POST', first)).status, 303);
  assert.equal((await call('/auth/logout', 'POST', second)).status, 303);
  assert.equal((await call('/api/pets', 'GET', first)).status, 401);

  console.log((database ? 'PostgreSQL' : 'SQLite') + ' storage checks passed.');
} finally {
  server.kill();
  await exited;
  await rm(dataDir, { recursive: true, force: true });
}

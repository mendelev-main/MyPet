import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Client } from 'pg';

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

async function withGoogleFixtures(check) {
  const postgres = database ? new Client({ connectionString: database }) : null;
  const sqlite = database ? null : new DatabaseSync(join(dataDir, 'mypet.sqlite'));
  const schema = database ? 'mypet.' : '';
  const accounts = ['owner', 'viewer'].map(name => ({
    owner: 'google:test-' + randomUUID(), token: randomUUID(), email: name + '-' + randomUUID() + '@example.test',
  }));
  function insert(sql, args) {
    return postgres ? postgres.query(sql, args) : sqlite.prepare(sql.replace(/\$\d+/g, '?')).run(...args);
  }
  try {
    await postgres?.connect();
    for (const { owner, email, token } of accounts) {
      await insert(`INSERT INTO ${schema}accounts (owner, email) VALUES ($1, $2)`, [owner, email]);
      await insert(`INSERT INTO ${schema}sessions (token, owner, name, expires) VALUES ($1, $2, $3, $4)`,
        [createHash('sha256').update(token).digest('base64url'), owner, email, Date.now() + 60_000]);
    }
    await check(accounts[0], accounts[1]);
  } finally {
    await postgres?.end();
    sqlite?.close();
  }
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
  assert.ok(authorization.searchParams.get('scope').split(' ').includes('email'));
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

  await withGoogleFixtures(async (owner, viewer) => {
    const ownerCookie = 'session=' + owner.token;
    const viewerCookie = 'session=' + viewer.token;
    const created = await call('/api/pets', 'POST', ownerCookie, pet);
    assert.equal(created.status, 201);
    const path = '/api/pets/' + (await created.json()).id;
    const sharePath = path + '/shares';
    assert.equal((await call(sharePath, 'GET', viewerCookie)).status, 404);
    assert.equal((await call(sharePath, 'POST', viewerCookie, { email: owner.email })).status, 404);
    assert.equal((await call(sharePath, 'POST', ownerCookie, { email: 'absent@example.test' })).status, 404);
    assert.equal((await call(sharePath, 'POST', ownerCookie, { email: owner.email })).status, 400);
    assert.equal((await call(sharePath, 'POST', ownerCookie, { email: viewer.email.toUpperCase() })).status, 204);
    assert.equal((await call(sharePath, 'POST', ownerCookie, { email: viewer.email })).status, 204);
    const members = await (await call(sharePath, 'GET', ownerCookie)).json();
    assert.equal(members.length, 1);
    assert.equal(members[0].email, viewer.email);
    const cards = await (await call('/api/pets', 'GET', viewerCookie)).json();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].name, pet.name);
    assert.equal(cards[0].shared, true);
    assert.equal((await call(path, 'PUT', viewerCookie, pet)).status, 404);
    assert.equal((await call(path, 'DELETE', viewerCookie)).status, 404);
    const revokePath = sharePath + '/' + members[0].id;
    assert.equal((await call(revokePath, 'DELETE', viewerCookie)).status, 404);
    assert.equal((await call(revokePath, 'DELETE', ownerCookie)).status, 204);
    assert.deepEqual(await (await call('/api/pets', 'GET', viewerCookie)).json(), []);
    assert.equal((await call(sharePath, 'POST', ownerCookie, { email: viewer.email })).status, 204);
    assert.equal((await call(path, 'DELETE', ownerCookie)).status, 204);
    assert.deepEqual(await (await call('/api/pets', 'GET', viewerCookie)).json(), []);
  });

  console.log((database ? 'PostgreSQL' : 'SQLite') + ' storage checks passed.');
} finally {
  server.kill();
  await exited;
  await rm(dataDir, { recursive: true, force: true });
}

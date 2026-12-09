// The server's own guards: headers on every response, a CSRF token on every state
// change, tokens with scopes and an expiry, a session that can be revoked, and a
// demo mode that cannot open a public host.
//
// Run with: npm test

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 3213;
const DEMO_PORT = 3214;
const BASE = `http://127.0.0.1:${PORT}`;
const DEMO_BASE = `http://127.0.0.1:${DEMO_PORT}`;
const PASSWORD = 'test-password';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'instinct-dashboard-server-'));
const DEMO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'instinct-dashboard-demo-'));

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

const PUSH_ONLY = 'push-only-token';
const WITH_COMMANDS = 'commands-token';
const EXPIRED = 'expired-token';

function passHash(password) {
  const salt = crypto.randomBytes(16);
  const value = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64'), value.toString('base64')].join(':');
}

const children = [];

async function start(port, dataDir, env) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DASH_AGENT_TOKEN: '',
      DASH_PASS_HASH: passHash(PASSWORD),
      DASH_SESSION_SECRET: 'test-session-secret',
      DEMO: '',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  children.push(child);
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return child;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the server on ${port} did not start`);
}

before(async () => {
  fs.writeFileSync(
    path.join(DATA_DIR, 'tokens.json'),
    JSON.stringify({
      tokens: [
        { id: 'tok_push', name: 'push', hash: hash(PUSH_ONLY), scopes: ['push'], expires_at: null, revoked_at: null },
        {
          id: 'tok_both',
          name: 'both',
          hash: hash(WITH_COMMANDS),
          scopes: ['push', 'commands'],
          expires_at: new Date(Date.now() + 86400000).toISOString(),
          revoked_at: null,
        },
        {
          id: 'tok_expired',
          name: 'expired',
          hash: hash(EXPIRED),
          scopes: ['push', 'commands'],
          expires_at: new Date(Date.now() - 60000).toISOString(),
          revoked_at: null,
        },
      ],
    }),
    { mode: 0o600 },
  );
  await start(PORT, DATA_DIR, {});
  await start(DEMO_PORT, DEMO_DIR, { DEMO: '1' });
});

after(() => {
  for (const child of children) child.kill('SIGTERM');
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(DEMO_DIR, { recursive: true, force: true });
});

async function login() {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const status = await (await fetch(`${BASE}/api/status`, { headers: { cookie } })).json();
  return { cookie, csrf: status.csrf, setCookie: res.headers.get('set-cookie') };
}

test('every response carries the security headers', async () => {
  const res = await fetch(`${BASE}/healthz`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('a push token pushes status but cannot drain the queue', async () => {
  const push = await fetch(`${BASE}/api/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${PUSH_ONLY}` },
    body: JSON.stringify({ generated_at: new Date().toISOString(), streams: [] }),
  });
  assert.equal(push.status, 200);

  const drain = await fetch(`${BASE}/api/commands/next`, {
    method: 'POST',
    headers: { authorization: `Bearer ${PUSH_ONLY}` },
  });
  assert.equal(drain.status, 403, 'a push-only token must not claim commands');

  const allowed = await fetch(`${BASE}/api/commands/next`, {
    method: 'POST',
    headers: { authorization: `Bearer ${WITH_COMMANDS}` },
  });
  assert.equal(allowed.status, 200);
});

test('an expired or unknown token is refused', async () => {
  for (const token of [EXPIRED, 'never-issued']) {
    const res = await fetch(`${BASE}/api/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ generated_at: new Date().toISOString() }),
    });
    assert.equal(res.status, 401, `${token} must not authenticate`);
  }
});

test('two sign-ins get two different sessions, and sign-out revokes the session', async () => {
  const first = await login();
  const second = await login();
  assert.notEqual(first.cookie, second.cookie, 'sessions must not be byte-identical');
  assert.match(first.setCookie, /HttpOnly/);
  assert.match(first.setCookie, /Max-Age=43200/);

  const out = await fetch(`${BASE}/api/logout`, {
    method: 'POST',
    headers: { cookie: first.cookie, 'x-csrf-token': first.csrf },
  });
  assert.equal(out.status, 200);

  const reused = await fetch(`${BASE}/api/status`, { headers: { cookie: first.cookie } });
  assert.equal(reused.status, 401, 'a revoked session must stop working');
});

test('sign-out is not a GET', async () => {
  const { cookie } = await login();
  const res = await fetch(`${BASE}/api/logout`, { headers: { cookie } });
  assert.equal(res.status, 405);
});

test('a state change needs the CSRF token, and a cross-origin post is refused', async () => {
  const { cookie, csrf } = await login();

  const noToken = await fetch(`${BASE}/api/commands`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'refresh' }),
  });
  assert.equal(noToken.status, 403, 'no CSRF token, no command');

  const crossSite = await fetch(`${BASE}/api/commands`, {
    method: 'POST',
    headers: {
      cookie,
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    },
    body: JSON.stringify({ text: 'refresh' }),
  });
  assert.equal(crossSite.status, 403, 'a sibling origin must not post a command');

  const ok = await fetch(`${BASE}/api/commands`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf, origin: BASE },
    body: JSON.stringify({ text: 'refresh' }),
  });
  assert.equal(ok.status, 201);
  const created = await ok.json();
  assert.equal(created.command.needs_confirmation, false, 'refresh is a built-in verb');
});

test('a command the word list has never heard of waits for a click', async () => {
  const { cookie, csrf } = await login();
  const res = await fetch(`${BASE}/api/commands`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ text: 'purge the old caches' }),
  });
  assert.equal(res.status, 201);
  const { command } = await res.json();
  assert.equal(command.needs_confirmation, true, 'unknown text is held for confirmation');

  const confirmed = await fetch(`${BASE}/api/commands/${command.id}/confirm`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ text: 'purge the old caches' }),
  });
  assert.equal(confirmed.status, 200);

  const wrongText = await fetch(`${BASE}/api/commands/${command.id}/confirm`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ text: 'something else' }),
  });
  assert.notEqual(wrongText.status, 200);
});

test('the state files are private to the account running the server', async () => {
  const mode = fs.statSync(path.join(DATA_DIR, 'status.json')).mode & 0o777;
  assert.equal(mode.toString(8), '600', 'the payload holds work text and must not be world readable');
  const dirMode = fs.statSync(DATA_DIR).mode & 0o777;
  assert.equal(dirMode.toString(8), '700', 'the data directory must not be listable by others');
});

test('demo mode serves without a login and refuses to change anything', async () => {
  const page = await fetch(`${DEMO_BASE}/`);
  assert.equal(page.status, 200, 'demo on loopback needs no login');

  const command = await fetch(`${DEMO_BASE}/api/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'refresh' }),
  });
  assert.equal(command.status, 403, 'demo is read-only');
});

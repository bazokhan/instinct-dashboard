// The two ways an untrusted string used to decide a security outcome:
// the caller's own X-Forwarded-For decided which lockout counter it landed on,
// and a payload's link decided what scheme the page rendered into an href.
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
const PORT = 3212;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-agent-token';
const PASSWORD = 'test-password';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'instinct-dashboard-test-'));

function passHash(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64'), hash.toString('base64')].join(':');
}

let child;

before(async () => {
  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DASH_AGENT_TOKEN: TOKEN,
      DASH_PASS_HASH: passHash(PASSWORD),
      DASH_SESSION_SECRET: 'test-session-secret',
      DATA_DIR,
      DEMO: '',
      TRUSTED_PROXY_HOPS: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the server did not start');
});

after(() => {
  if (child) child.kill('SIGTERM');
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('a payload link with a javascript: scheme never reaches the page', async () => {
  const payload = {
    generated_at: new Date().toISOString(),
    streams: [
      {
        slug: 'demo',
        name: 'Demo',
        state: 'working',
        links: [
          { label: 'evil', url: 'javascript:alert(document.cookie)' },
          { label: 'also evil', url: 'data:text/html,<script>alert(1)</script>' },
          { label: 'repo', url: 'https://github.com/IMohy/instinct-dashboard' },
        ],
      },
    ],
  };
  const pushed = await fetch(`${BASE}/api/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
  });
  assert.equal(pushed.status, 200);

  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const served = await (await fetch(`${BASE}/api/status`, { headers: { cookie } })).json();
  const links = served.payload.streams[0].links;
  assert.equal(links.length, 1, `only the http(s) link survives, got ${JSON.stringify(links)}`);
  assert.equal(links[0].url, 'https://github.com/IMohy/instinct-dashboard');
});

test('the login lockout cannot be bypassed with a forged X-Forwarded-For', async () => {
  // What the proxy sends: the caller's own header, then the peer it actually saw.
  // Forging the first entry used to give every attempt its own counter.
  const codes = [];
  for (let i = 0; i < 8; i += 1) {
    const res = await fetch(`${BASE}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${i}, 127.0.0.1` },
      body: JSON.stringify({ password: 'wrong' }),
    });
    codes.push(res.status);
  }
  assert.ok(
    codes.includes(429),
    `expected the lock to fire within 8 attempts from one real peer, got ${codes.join(', ')}`,
  );

  // The lock is keyed on the peer the proxy saw, not on the forged prefix: a new
  // forged prefix from a different real peer is still only a wrong password.
  const other = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.9, 127.0.0.2' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(other.status, 401, 'a different real peer must not inherit the lock');
});

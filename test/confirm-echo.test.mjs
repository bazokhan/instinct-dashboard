// A confirmation exists so the click confirms the text that was read. The guard
// compared the echoed text only when there was one, so a request that sent no text
// at all moved the command on unconfirmed. This pins all four cases.
//
// Run with: npm test

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 3231;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'test-password';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'instinct-dashboard-confirm-'));

function passHash(password) {
  const salt = crypto.randomBytes(16);
  const value = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64'), value.toString('base64')].join(':');
}

const children = [];

async function start(port, dataDir) {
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

after(() => {
  for (const child of children) child.kill();
});

async function signedIn() {
  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const status = await (await fetch(`${BASE}/api/status`, { headers: { cookie } })).json();
  const headers = { 'content-type': 'application/json', cookie, 'x-csrf-token': status.csrf };
  return headers;
}

async function queue(headers, text) {
  const res = await fetch(`${BASE}/api/commands`, { method: 'POST', headers, body: JSON.stringify({ text }) });
  assert.equal(res.status, 201);
  const { command } = await res.json();
  assert.equal(command.state, 'needs_confirmation');
  return command;
}

const act = (headers, id, action, body) =>
  fetch(`${BASE}/api/commands/${id}/${action}`, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test('a confirmation with no echoed text is refused', async () => {
  await start(PORT, DATA_DIR);
  const headers = await signedIn();
  const command = await queue(headers, 'purge the old caches');

  const empty = await act(headers, command.id, 'confirm', {});
  assert.equal(empty.status, 409);
  const emptyBody = await empty.json();
  assert.match(emptyBody.error, /echo the exact command text/);

  const view = await (await fetch(`${BASE}/api/commands`, { headers })).json();
  assert.equal(
    view.commands.find((c) => c.id === command.id).state,
    'needs_confirmation',
    'the command is still waiting for its confirmation',
  );
});

test('a confirmation with the wrong text is refused and the exact text is accepted', async () => {
  const headers = await signedIn();
  const command = await queue(headers, 'purge the stale caches');

  const wrong = await act(headers, command.id, 'confirm', { text: 'pause something else' });
  assert.equal(wrong.status, 409);
  assert.equal((await wrong.json()).text, 'purge the stale caches');

  const exact = await act(headers, command.id, 'confirm', { text: 'purge the stale caches' });
  assert.equal(exact.status, 200);
  assert.equal((await exact.json()).command.state, 'received');
});

test('cancelling still needs no text', async () => {
  const headers = await signedIn();
  const command = await queue(headers, 'purge the old caches');
  const res = await act(headers, command.id, 'cancel');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).command.state, 'canceled');
});

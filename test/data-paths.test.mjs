// The data volume holds the operator's work text, the queued instructions and the
// session records. A fresh install gets 0700/0600 from the first write, but an
// install that predates the change kept whatever mode its paths were created with,
// and a file that is only ever read never got rewritten at all. Both are corrected
// on open now, so this test starts from a world with the old modes in place.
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
const PORT = 3221;
const PASSWORD = 'test-password';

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

const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);

after(() => {
  for (const child of children) child.kill();
});

test('an install that already exists is tightened on boot, including files that are never written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instinct-dashboard-paths-'));
  fs.chmodSync(dir, 0o755);
  // the modes an earlier version left behind: a readable directory, world-readable files
  const files = {
    'status.json': { payload: null, received_at: null, ingest: [] },
    'commands.json': { commands: [], paused: {} },
    'sessions.json': { sessions: {} },
    'tokens.json': { tokens: [] },
  };
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(body), { mode: 0o644 });
    fs.chmodSync(path.join(dir, name), 0o644);
    assert.equal(mode(path.join(dir, name)), '644', `${name} starts world-readable`);
  }
  assert.equal(mode(dir), '755', 'the directory starts world-readable');

  await start(PORT, dir);

  assert.equal(mode(dir), '700', 'the directory is 0700 after boot');
  for (const name of Object.keys(files)) {
    // none of these files is written during this test: the read itself has to fix them
    assert.equal(mode(path.join(dir, name)), '600', `${name} is 0600 after boot`);
  }
});

test('a fresh directory comes up private, and a write keeps it that way', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instinct-dashboard-paths-new-'));
  fs.rmdirSync(dir);
  await start(PORT + 1, dir);
  assert.equal(mode(dir), '700', 'a created directory is 0700');

  const res = await fetch(`http://127.0.0.1:${PORT + 1}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  assert.equal(mode(path.join(dir, 'sessions.json')), '600', 'a written file is 0600');
});

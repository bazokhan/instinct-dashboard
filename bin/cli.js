#!/usr/bin/env node
// Entry point. Zero configuration: on first boot this generates the login
// password, one agent token and the session secret, writes them to a state file
// only you can read, and prints what to tell an agent.
//
//   npx --yes github:IMohy/instinct-dashboard                   # start it
//   npx --yes github:IMohy/instinct-dashboard token add --name claude
//   npx --yes github:IMohy/instinct-dashboard connect           # what to paste to an agent
//
// The password is for the person. The agent credential is a named token with
// scopes and an expiry, minted by the person and handed over on purpose: it
// pushes state in, and only a token with the commands scope takes commands out.
// Anything you set in the environment wins over the generated values.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const command = args.find((a) => !a.startsWith('-')) || 'start';

function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  const next = i >= 0 ? args[i + 1] : undefined;
  return next && !next.startsWith('--') ? next : fallback;
}

const home = process.env.DASH_HOME || path.join(os.homedir(), '.instinct-dashboard');
const stateFile = path.join(home, 'state.json');
// The server reads the same file from its data directory, which defaults to the
// same place.
const dataDir = process.env.DATA_DIR || home;
const tokensFile = path.join(dataDir, 'tokens.json');
const SCOPES = ['push', 'commands'];
const port = String(flag('port', process.env.PORT || 3000));
const host = flag('host', '');
const baseUrl = `http://${host || 'localhost'}:${port}`;

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function humanPassword() {
  const group = () => Array.from(crypto.randomBytes(4))
    .map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return `${group()}-${group()}-${group()}`;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64'), hash.toString('base64')].join(':');
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function readTokens() {
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
    return { tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [] };
  } catch {
    return { tokens: [] };
  }
}

function writeTokens(data) {
  fs.mkdirSync(path.dirname(tokensFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokensFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tokensFile, 0o600);
  } catch { /* best effort */ }
}

// Only the hash is stored: a token that leaks can be revoked, and no copy of it
// sits in a file afterwards. This is the only moment the value exists.
function mintToken({ name, scopes, days }) {
  const value = crypto.randomBytes(24).toString('base64url');
  const now = new Date();
  const entry = {
    id: 'tok_' + crypto.randomBytes(4).toString('hex'),
    name: String(name || 'agent').slice(0, 40),
    hash: crypto.createHash('sha256').update(value).digest('hex'),
    scopes: scopes && scopes.length ? scopes : SCOPES.slice(),
    created_at: now.toISOString(),
    expires_at: days > 0 ? new Date(now.getTime() + days * 86400000).toISOString() : null,
    revoked_at: null,
  };
  const data = readTokens();
  data.tokens = [entry, ...data.tokens];
  writeTokens(data);
  return { entry, value };
}

function ensureState() {
  const existing = readState();
  if (existing) return { state: existing, fresh: false };
  const state = {
    created_at: new Date().toISOString(),
    password: humanPassword(),
    pass_hash: null,
    session_secret: crypto.randomBytes(32).toString('hex'),
  };
  state.pass_hash = hashPassword(state.password);
  writeState(state);
  // A fresh install gets one scoped token so the first agent has something to
  // use, printed once below and never stored in the clear.
  const minted = mintToken({ name: 'setup', scopes: SCOPES, days: 90 });
  return { state, fresh: true, minted };
}

function connectText(state, url, minted) {
  const tokenLine = minted
    ? `The token for this agent, shown once:\n\n  ${minted.value}\n\n  It has the ${minted.entry.scopes.join(' + ')} scope and expires ${minted.entry.expires_at ? minted.entry.expires_at.slice(0, 10) : 'never'}.`
    : `Mint one for this agent and paste it to it yourself:\n\n  npx --yes github:IMohy/instinct-dashboard token add --name <agent name>`;
  return `
Tell your agent (paste this):

  The Instinct Dashboard is running at ${url}. Read SETUP.md in
  https://github.com/IMohy/instinct-dashboard, then push a status payload to
  ${url}/api/status every ten minutes and drain ${url}/api/commands/next on the
  same tick. Ask me for the agent token and wait for me to paste it: never take a
  credential on your own. Ask me before anything that changes data or reaches
  another person.

${tokenLine}

The login password is separate and belongs to you, not the agent.
`;
}

function banner(state, fresh, url) {
  const lines = [
    '',
    '  Instinct Dashboard',
    '  ──────────────────────────────────────────────',
    `  open        ${url}`,
  ];
  if (fresh) lines.push(`  password    ${state.password}`);
  else lines.push('  password    (already generated; see state.json below)');
  lines.push(
    `  state       ${home}`,
    '',
    '  agent token mint one per agent, with a scope and an expiry:',
    '              npx --yes github:IMohy/instinct-dashboard token add --name <agent>',
    '',
  );
  return lines.join('\n');
}

if (command === 'help' || command === '--help' || command === '-h') {
  console.log(`instinct-dashboard

  start            run the dashboard (default)
  connect          print what to paste to an agent
  connect --json   print { url, state_file, tokens_file } with no credential
  token add        mint a token: --name <agent> [--scopes push,commands] [--days 90]
  token list       list tokens: id, name, scopes, expiry, revoked
  token revoke ID  stop one token without touching the others
  state            print where the state file lives

Options
  --port N         listen port (default 3000, or $PORT)
  --host NAME      host to print in the connect instructions

Environment overrides: DASH_PASS_HASH, DASH_AGENT_TOKEN, DASH_SESSION_SECRET,
DASH_REPOS, GITHUB_TOKEN, DATA_DIR, DASH_HOME.
`);
  process.exit(0);
}

const { state, fresh, minted } = ensureState();

if (command === 'connect') {
  // No credential here unless it was asked for by name: the operator hands the
  // token over, an agent that runs this on its own gets instructions instead.
  const withToken = args.includes('--with-token');
  if (args.includes('--json')) {
    const payload = {
      url: baseUrl,
      state_file: stateFile,
      tokens_file: tokensFile,
      repo: 'https://github.com/IMohy/instinct-dashboard',
      token: null,
    };
    if (withToken) {
      const made = mintToken({ name: 'connect-' + new Date().toISOString().slice(0, 10), scopes: SCOPES, days: 90 });
      payload.token = made.value;
      payload.scopes = made.entry.scopes;
      payload.expires_at = made.entry.expires_at;
      console.error('Minted a new token with both scopes, valid until ' + made.entry.expires_at + '.');
    }
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(connectText(state, baseUrl, minted));
  }
  process.exit(0);
}

if (command === 'token') {
  const rest = args.slice(args.indexOf('token') + 1);
  const action = rest.find((a) => !a.startsWith('-')) || 'list';
  const data = readTokens();

  if (action === 'add' || action === 'new') {
    const scopes = String(flag('scopes', SCOPES.join(',')))
      .split(',')
      .map((scope) => scope.trim())
      .filter(Boolean);
    const unknown = scopes.filter((scope) => !SCOPES.includes(scope));
    if (!scopes.length || unknown.length) {
      console.error(`scopes must be a comma list of: ${SCOPES.join(', ')}`);
      process.exit(2);
    }
    const days = Number(flag('days', 90));
    const made = mintToken({ name: flag('name', 'agent'), scopes, days });
    console.log('');
    console.log(`  token       ${made.value}`);
    console.log(`  id          ${made.entry.id}`);
    console.log(`  name        ${made.entry.name}`);
    console.log(`  scopes      ${made.entry.scopes.join(', ')}`);
    console.log(`  expires     ${made.entry.expires_at ? made.entry.expires_at.slice(0, 10) : 'never'}`);
    console.log('');
    console.log('  This is the only time the value is printed. Hand it to that agent,');
    console.log(`  and revoke it with: token revoke ${made.entry.id}`);
    console.log('');
    process.exit(0);
  }

  if (action === 'revoke') {
    const id = rest.find((a) => a.startsWith('tok_')) || flag('id', '');
    const entry = data.tokens.find((token) => token.id === id);
    if (!entry) {
      console.error(`no token with id ${id || '(none given)'}; token list shows the ids`);
      process.exit(2);
    }
    entry.revoked_at = new Date().toISOString();
    writeTokens(data);
    console.log(`revoked ${entry.id} (${entry.name}); it stops working on the next request`);
    process.exit(0);
  }

  // list
  const live = data.tokens.filter((token) => !token.revoked_at);
  if (!data.tokens.length) {
    console.log('no tokens yet: token add --name <agent>');
  } else {
    for (const token of data.tokens) {
      const state_ = token.revoked_at ? 'revoked' : 'live';
      console.log(
        `${token.id}  ${state_.padEnd(8)}  ${String(token.name).padEnd(16)}  ` +
          `${(token.scopes || []).join('+').padEnd(14)}  expires ${token.expires_at ? token.expires_at.slice(0, 10) : 'never'}`,
      );
    }
    console.log('');
    console.log(`${live.length} live, ${data.tokens.length - live.length} revoked`);
  }
  process.exit(0);
}

if (command === 'state') {
  console.log(stateFile);
  process.exit(0);
}

process.env.DASH_PASS_HASH ||= state.pass_hash;
process.env.DASH_SESSION_SECRET ||= state.session_secret;
// Old state files carry a single agent token; keep accepting it so an existing
// install does not break, and say at boot that a scoped one is better.
if (!process.env.DASH_AGENT_TOKEN && state.agent_token) process.env.DASH_AGENT_TOKEN = state.agent_token;
process.env.DATA_DIR ||= dataDir;
process.env.PORT = port;

console.log(banner(state, fresh, baseUrl));
if (fresh) {
  console.log(`  This is the only time the password is printed. It is stored in ${stateFile}`);
  console.log('  (mode 600). Delete that file to start over with a new password and token.\n');
}
console.log(connectText(state, baseUrl));

await import('../server.js');

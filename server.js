import http from 'node:http';
import { readFile, writeFile, mkdir, chmod, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The Vite build lands in dist/. A source checkout without a build still works
// from public/, which is what the dev server uses.
const PUBLIC = existsSync(path.join(__dirname, 'dist', 'index.html'))
  ? path.join(__dirname, 'dist')
  : path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'status.json');
const PORT = Number(process.env.PORT || 3000);

const PASS_HASH = String(process.env.DASH_PASS_HASH || '').trim();
const SESSION_SECRET = String(process.env.DASH_SESSION_SECRET || '').trim();
// One token for the agent: it pushes state in and takes commands out. The human
// login password is separate and never needs to reach the agent. The old
// DASH_PUSH_TOKEN / DASH_RUNNER_TOKEN names are still accepted so an existing
// deployment keeps working.
const AGENT_TOKEN = String(
  process.env.DASH_AGENT_TOKEN || process.env.DASH_PUSH_TOKEN || process.env.DASH_RUNNER_TOKEN || '',
).trim();
const REPOS = String(process.env.DASH_REPOS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const GH_TOKEN = String(process.env.GITHUB_TOKEN || '').trim();
// DEMO=1 serves the bundled example payload with no login, so the page can be
// looked at before a collector is wired. It answers on loopback only: one
// inherited environment variable must not be able to open a public host, so
// serving it anywhere else takes a second, explicit flag.
const DEMO = /^(1|true|yes)$/i.test(String(process.env.DEMO || '').trim());
const DEMO_PUBLIC = /^(1|true|yes)$/i.test(String(process.env.DEMO_PUBLIC || '').trim());
const DEMO_FILE = path.join(__dirname, 'demo', 'status.example.json');

const COMMANDS_FILE = path.join(DATA_DIR, 'commands.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const TOKENS_FILE = path.join(DATA_DIR, 'tokens.json');
const MAX_COMMANDS = 200;
const COMMAND_MAX_CHARS = 400;

// The three built-in verbs are the only commands that run without a click. The
// word list below is a second trigger, never the only one: a regex over free text
// cannot tell "purge the old caches" from "please don't delete anything", so the
// default is confirmation and the list only adds to it.
const BUILTIN_RE = /^(refresh|status)$/i;
const STREAM_VERB_RE = /^(pause|resume)\s+\S+$/i;
const DESTRUCTIVE_RE = new RegExp(
  '\\b(' + [
    'delete', 'remove', 'drop', 'wipe', 'erase', 'reset', 'revert', 'rollback', 'revoke', 'rotate',
    'force', 'overwrite', 'cancel', 'stop', 'kill', 'terminate', 'destroy', 'unpublish', 'archive',
    'spend', 'pay', 'buy', 'order', 'refund', 'transfer', 'send', 'publish', 'deploy', 'merge',
    'close', 'share', 'invite', 'rename', 'move', 'disable',
  ].join('|') + ')\\b',
  'i',
);

// The __Host- prefix pins the cookie to this exact host: only this origin can set
// it, no subdomain can shadow it, and the browser only accepts it with Path=/ and
// no Domain. Plain http cannot set a __Host- cookie, so a local run keeps the
// plain name and gains the prefix the moment it is served over https.
const COOKIE = 'dash_session';
const HOST_COOKIE = '__Host-dash_session';
const SESSION_TTL = 12 * 3600; // seconds, kept alive while the session is used
const SESSION_REFRESH_MS = 30_000; // how often last_seen is written back
const MAX_BODY = 1024 * 1024;

let state = { payload: null, received_at: null, ingest: [] };
const MAX_INGEST = 200;
let store = { commands: [], paused: {} };
const loginFails = new Map(); // ip -> { count, until }
// Every address shares this one, so rotating the key you are counted under buys
// nothing: the lockout is about the password, not about the caller's identity.
let loginFailTotal = { count: 0, until: 0 };
const commandRate = new Map(); // ip -> [timestamps]

let demoDelta = 0;

function shiftIso(iso, deltaMs) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + deltaMs).toISOString() : iso;
}

// In demo mode the example payload is moved forward so the page looks live:
// every timestamp shifts by the same amount the payload's own age implies.
async function loadDemo() {
  const parsed = JSON.parse(await readFile(DEMO_FILE, 'utf8'));
  const now = Date.now();
  const delta = now - (Date.parse(parsed.generated_at) || now);
  demoDelta = delta;
  parsed.generated_at = new Date(now).toISOString();
  for (const stream of parsed.streams || []) stream.last_active = shiftIso(stream.last_active, delta);
  for (const item of parsed.activity || []) item.ts = shiftIso(item.ts, delta);
  if (parsed.morning) {
    parsed.morning.from = shiftIso(parsed.morning.from, delta);
    parsed.morning.to = shiftIso(parsed.morning.to, delta);
    for (const entry of parsed.morning.entries || []) entry.ts = shiftIso(entry.ts, delta);
  }
  for (const agent of (parsed.agents && parsed.agents.items) || []) {
    agent.last_active = shiftIso(agent.last_active, delta);
  }
  if (parsed.usage) {
    parsed.usage.updated_at = shiftIso(parsed.usage.updated_at, delta);
    const end = new Date(now);
    end.setHours(23, 59, 59, 999);
    parsed.usage.day_end = end.toISOString();
  }
  const demoIngest = [
    ['2026-01-01T08:52:00Z', 'Claude Code', 'Refactored the auth guard, tests green', 'working', 0.4],
    ['2026-01-01T08:31:00Z', 'Cursor', 'Split the billing module out of the API package', 'working', 0.2],
    ['2026-01-01T07:58:00Z', 'GitHub Action', 'Nightly build passed on main', 'quiet', null],
  ].map(([ts, agent, line, state, pct]) => {
    const item = { ts: shiftIso(ts, delta), agent, line, state };
    if (pct != null) item.cost_pct = pct;
    return item;
  });
  state = { payload: parsed, received_at: new Date(now).toISOString(), ingest: demoIngest };
  console.log('[dashboard] DEMO mode: serving demo/status.example.json (no login, no live push)');
}

async function demoGithub() {
  try {
    const data = JSON.parse(await readFile(path.join(__dirname, 'demo', 'github.example.json'), 'utf8'));
    data.fetched_at = new Date().toISOString();
    for (const repo of data.repos || []) {
      for (const commit of repo.commits || []) commit.date = shiftIso(commit.date, demoDelta);
      for (const pr of (repo.prs && repo.prs.items) || []) pr.updated_at = shiftIso(pr.updated_at, demoDelta);
    }
    return data;
  } catch {
    return { fetched_at: new Date().toISOString(), repos: [] };
  }
}

// A field from a JSON body has to be a string before it reaches String(): a
// deeply nested array recurses through Array.prototype.toString, overflows the
// stack and used to exit the process on a single POST /api/ingest.
function text(value, max) {
  if (typeof value === 'string') return value.trim().slice(0, max);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, max);
  return '';
}

// One event from any tool. Only these five fields are read, everything is
// clipped, and nothing is fetched or followed, so a rogue caller can add a line
// to a feed but cannot reach the page's markup, its links or its state file.
function normalizeIngest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be an object' };
  const agent = text(body.agent ?? body.who, 60);
  const line = text(body.line ?? body.text, 300);
  if (!agent) return { error: 'agent is required' };
  if (!line) return { error: 'line is required' };
  const when = Date.parse(body.ts);
  const ts = Number.isFinite(when) ? new Date(when).toISOString() : new Date().toISOString();
  const wanted = text(body.state, 20).toLowerCase();
  const event = {
    ts,
    agent,
    line,
    state: ['working', 'waiting', 'quiet', 'stopped'].includes(wanted) ? wanted : 'working',
  };
  const pct = Number(body.cost_pct);
  if (Number.isFinite(pct) && pct >= 0) event.cost_pct = Math.round(pct * 100) / 100;
  return event;
}

async function loadState() {
  try {
    const raw = await readPrivate(DATA_FILE);
    const parsed = JSON.parse(raw);
    state = {
      payload: parsed.payload || null,
      received_at: parsed.received_at || null,
      ingest: Array.isArray(parsed.ingest) ? parsed.ingest : [],
    };
    console.log('[dashboard] loaded stored status');
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[dashboard] could not read stored status:', err.message);
  }
}

async function loadStore() {
  try {
    const raw = await readPrivate(COMMANDS_FILE);
    const parsed = JSON.parse(raw);
    store = {
      commands: Array.isArray(parsed.commands) ? parsed.commands : [],
      paused: parsed.paused && typeof parsed.paused === 'object' ? parsed.paused : {},
    };
    const running = store.commands.filter((c) => c.state === 'running');
    for (const cmd of running) {
      // a restart loses whatever was mid-flight; say so instead of leaving it hanging
      cmd.state = 'failed';
      cmd.outcome = { message: 'interrupted by a restart', at: new Date().toISOString() };
      cmd.updated_at = new Date().toISOString();
    }
    console.log('[dashboard] loaded %d commands', store.commands.length);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[dashboard] could not read commands:', err.message);
  }
}

// The data volume holds the operator's own work text, the queued instructions and
// now the session records, so the files are private to the account that runs the
// server: 0700 for the directory, 0600 for the files. An existing file keeps the
// mode it was created with, so the mode is set again after every write.
// A file that is only ever read never gets the mode its first write would set, and
// a directory that already existed is not re-created with 0700. Both are corrected
// on open, so an install that predates this change is fixed too, not only a new one.
async function readPrivate(file) {
  const raw = await readFile(file, 'utf8');
  await chmod(file, 0o600).catch(() => {});
  return raw;
}

async function hardenPaths() {
  try {
    await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    await chmod(DATA_DIR, 0o700);
  } catch (err) {
    console.error('[dashboard] could not tighten the data directory:', err.message);
  }
  for (const file of [DATA_FILE, COMMANDS_FILE, SESSIONS_FILE, TOKENS_FILE]) {
    await chmod(file, 0o600).catch((err) => {
      if (err.code !== 'ENOENT') console.error('[dashboard] could not tighten %s:', path.basename(file), err.message);
    });
  }
}

async function writePrivate(file, obj) {
  const body = JSON.stringify(obj);
  try {
    await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    await writeFile(file, body, { encoding: 'utf8', mode: 0o600 });
    await chmod(file, 0o600).catch(() => {});
  } catch (err) {
    console.error('[dashboard] could not persist %s:', path.basename(file), err.message);
  }
}

async function saveStore() {
  store.commands = store.commands.slice(0, MAX_COMMANDS);
  await writePrivate(COMMANDS_FILE, store);
}

function newCommandId() {
  return 'cmd_' + crypto.randomBytes(6).toString('hex');
}

// Atomic claim: a command leaves 'received' exactly once, so nothing runs twice.
function claimNext() {
  const cmd = store.commands
    .filter((c) => c.state === 'received')
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
  if (!cmd) return null;
  const now = new Date().toISOString();
  cmd.state = 'running';
  cmd.claimed_at = now;
  cmd.updated_at = now;
  return cmd;
}

function commandRateOk(ip) {
  const now = Date.now();
  const hits = (commandRate.get(ip) || []).filter((t) => now - t < 60_000);
  if (hits.length >= 10) return false;
  hits.push(now);
  commandRate.set(ip, hits);
  return true;
}

async function saveState() {
  await writePrivate(DATA_FILE, state);
}

/* ---------- auth ---------- */

function verifyPassword(password) {
  const parts = PASS_HASH.split(':');
  if (parts.length !== 6) return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  let got;
  try {
    got = crypto.scryptSync(password, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
  } catch {
    return false;
  }
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}

/* A session is a random id the server keeps, not only a signed timestamp: that is
   what makes sign-out mean something, and it lets one leaked cookie be revoked
   without rotating the secret and signing everybody out. The cookie carries the
   id, an expiry and an HMAC over both; the record carries when it was last used,
   and 12 hours without a request ends it. */

let sessions = new Map(); // id -> { created_at, last_seen }

function pruneSessions() {
  const now = Date.now();
  let dropped = 0;
  for (const [id, record] of sessions) {
    const seen = Date.parse(record?.last_seen || record?.created_at || '') || 0;
    if (!seen || now - seen > SESSION_TTL * 1000) {
      sessions.delete(id);
      dropped += 1;
    }
  }
  return dropped;
}

async function loadSessions() {
  try {
    const parsed = JSON.parse(await readPrivate(SESSIONS_FILE));
    sessions = new Map(Object.entries(parsed.sessions || {}));
    const dropped = pruneSessions();
    console.log(
      '[dashboard] loaded %d session(s)%s',
      sessions.size,
      dropped ? `, dropped ${dropped} idle` : '',
    );
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[dashboard] could not read sessions:', err.message);
  }
}

async function saveSessions() {
  await writePrivate(SESSIONS_FILE, { sessions: Object.fromEntries(sessions) });
}

function issueSession() {
  const id = crypto.randomBytes(18).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const now = new Date().toISOString();
  sessions.set(id, { created_at: now, last_seen: now });
  return { id, exp, value: `${id}.${exp}.${sign(`${id}.${exp}`)}` };
}

function sessionFrom(token) {
  if (!token || !SESSION_SECRET) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [id, expRaw, mac] = parts;
  // Compare bytes, not characters. A header arrives as latin1, so one character
  // above 0x7f is two bytes in the buffer: the string length matched, the buffer
  // length did not, and timingSafeEqual throws when they differ. That throw left
  // the handler and an unhandled rejection took the whole process down.
  const given = Buffer.from(mac);
  const expected = Buffer.from(sign(`${id}.${expRaw}`));
  if (given.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(given, expected)) return null;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return null;
  if (!sessions.has(id)) return null;
  return { id, exp, value: token };
}

function touchSession(id) {
  const record = sessions.get(id);
  if (!record) return;
  const now = Date.now();
  if (now - (Date.parse(record.last_seen || '') || 0) < SESSION_REFRESH_MS) return;
  record.last_seen = new Date(now).toISOString();
  saveSessions().catch(() => {});
}

// Keeps the cookie's own expiry ahead of a session that is being used, so an
// active session does not die at the 12 hour mark.
function refreshCookie(res, req, session) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (session.exp - nowSec > 3600) return;
  const exp = nowSec + SESSION_TTL;
  res.setHeader(
    'set-cookie',
    sessionCookie(req, `${session.id}.${exp}.${sign(`${session.id}.${exp}`)}`, SESSION_TTL),
  );
}

function sessionCookie(req, value, maxAge) {
  const name = isSecure(req) ? HOST_COOKIE : COOKIE;
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (isSecure(req)) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookies(req) {
  return [
    sessionCookie(req, '', 0),
    `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    `${HOST_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`,
  ];
}

// The CSRF token is derived from the session value, so it dies with the session
// and a cross-site page can never read it.
function csrfFor(sessionValue) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(`csrf:${sessionValue}`).digest('base64url');
}

function csrfOk(req, sessionValue) {
  const raw = String(req.headers['x-csrf-token'] || '');
  if (!raw || !sessionValue) return false;
  // Bytes again, for the same reason as sessionFrom: a non-ASCII header is one
  // character and two bytes, and the compare must not throw.
  const sent = Buffer.from(raw);
  const want = Buffer.from(csrfFor(sessionValue));
  return sent.length === want.length && crypto.timingSafeEqual(sent, want);
}

function cookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k) out[k] = rest.join('=');
  }
  return out;
}

function isSecure(req) {
  return (
    req.socket.encrypted ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
  );
}

// The proxy in front of this app appends the peer it actually saw, so the entry
// worth trusting is counted from the end of X-Forwarded-For. The first entry is
// whatever the caller decided to send, and using it handed every attempt its own
// counter: a fresh X-Forwarded-For per request and the lockout never fired.
const TRUSTED_PROXY_HOPS = Math.max(1, Number(process.env.TRUSTED_PROXY_HOPS || 1) || 1);

function clientIp(req) {
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (chain.length) {
    return chain[Math.max(0, chain.length - TRUSTED_PROXY_HOPS)] || req.socket.remoteAddress || 'unknown';
  }
  return req.socket.remoteAddress || 'unknown';
}

const LOGIN_MAX_FAILS = 6;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_GLOBAL_MAX = 30;
const LOGIN_FAIL_DELAY_MS = 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function throttled(ip) {
  const entry = loginFails.get(ip);
  if (entry && entry.until > Date.now()) return true;
  return loginFailTotal.until > Date.now();
}

function noteFailure(ip) {
  const entry = loginFails.get(ip) || { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_FAILS) {
    entry.until = Date.now() + LOGIN_LOCK_MS;
    entry.count = 0;
  }
  loginFails.set(ip, entry);
  loginFailTotal.count += 1;
  if (loginFailTotal.count >= LOGIN_GLOBAL_MAX) {
    loginFailTotal = { count: 0, until: Date.now() + LOGIN_LOCK_MS };
  }
}

/* ---------- helpers ---------- */

const ASSET_RE = /\.(css|js|mjs|woff2?|png|jpe?g|webp|svg|ico|txt|map)$/i;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function bearer(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

/* ---------- agent tokens ----------
   The agent credential is a list of named tokens with scopes and an expiry, and
   only their sha256 hashes are stored: one that leaks can be revoked on its own,
   a push token cannot drain the queue, and none of them live forever. The old
   single DASH_AGENT_TOKEN still works so an existing install keeps running, and
   boot says out loud that it has both scopes and no expiry. */

const TOKEN_SCOPES = ['push', 'commands'];
// at: -1 so the first lookup always loads, even when there is no tokens file
const tokenCache = { at: -1, tokens: [] };

function hashToken(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

async function agentTokens() {
  let mtime = 0;
  try {
    mtime = (await stat(TOKENS_FILE)).mtimeMs;
  } catch {
    mtime = 0;
  }
  if (mtime !== tokenCache.at) {
    const tokens = [];
    if (mtime) {
      try {
        const parsed = JSON.parse(await readPrivate(TOKENS_FILE));
        for (const token of parsed.tokens || []) {
          if (!token || typeof token.hash !== 'string' || !token.hash) continue;
          tokens.push({
            id: String(token.id || ''),
            name: String(token.name || 'token'),
            hash: Buffer.from(token.hash, 'hex'),
            scopes: Array.isArray(token.scopes) ? token.scopes : [],
            expires_at: token.expires_at || null,
            revoked_at: token.revoked_at || null,
          });
        }
      } catch (err) {
        console.error('[dashboard] could not read tokens:', err.message);
      }
    }
    if (AGENT_TOKEN) {
      tokens.push({
        id: 'env',
        name: 'DASH_AGENT_TOKEN',
        hash: hashToken(AGENT_TOKEN),
        scopes: TOKEN_SCOPES.slice(),
        expires_at: null,
        revoked_at: null,
      });
    }
    tokenCache.tokens = tokens;
    tokenCache.at = mtime;
  }
  return tokenCache.tokens;
}

// The matching record, or the status and message to answer with. Every candidate
// is compared in constant time, and the loop does not stop at the first match, so
// the time taken does not say which token was presented.
async function authAgent(req) {
  const presented = bearer(req);
  if (!presented) return { status: 401, error: 'agent token required' };
  const tokens = await agentTokens();
  if (!tokens.length) return { status: 503, error: 'no agent token is configured' };
  const digest = hashToken(presented);
  let match = null;
  for (const token of tokens) {
    if (token.hash.length === digest.length && crypto.timingSafeEqual(token.hash, digest)) match = token;
  }
  if (!match) return { status: 401, error: 'agent token not recognised' };
  if (match.revoked_at) return { status: 401, error: 'agent token revoked' };
  if (match.expires_at && Date.parse(match.expires_at) <= Date.now()) {
    return { status: 401, error: 'agent token expired' };
  }
  return { token: match };
}

// Answers 401/403 and returns true when the request must stop here.
function agentDenied(res, auth, scope) {
  if (!auth.token) {
    sendJson(res, auth.status || 401, { error: auth.error || 'agent token required' });
    return true;
  }
  if (scope && !auth.token.scopes.includes(scope)) {
    sendJson(res, 403, { error: `this token has no ${scope} scope` });
    return true;
  }
  return false;
}

const ghCache = { at: 0, data: null };

async function fetchJson(url) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'instinct-dashboard' };
  if (GH_TOKEN) headers.authorization = `Bearer ${GH_TOKEN}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function githubData() {
  if (ghCache.data && Date.now() - ghCache.at < 60_000) return ghCache.data;
  const out = { fetched_at: new Date().toISOString(), repos: [] };
  for (const repo of REPOS) {
    const item = { repo, commits: [], open_prs: null, prs: null, error: null };
    try {
      const commits = await fetchJson(`https://api.github.com/repos/${repo}/commits?per_page=5`);
      item.commits = (Array.isArray(commits) ? commits : []).map((c) => ({
        sha: String(c.sha || '').slice(0, 7),
        message: String(c.commit?.message || '').split('\n')[0].slice(0, 120),
        date: c.commit?.author?.date || null,
      }));
      // Pull requests are read live, never carried in the pushed payload, so the
      // counts are current even when the producer has gone quiet.
      const prs = { open: null, merged: null, items: [] };
      try {
        const open = await fetchJson(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=50`);
        if (Array.isArray(open)) {
          prs.open = open.length;
          prs.items = open.slice(0, 6).map((pr) => ({
            number: pr.number,
            title: String(pr.title || '').slice(0, 120),
            draft: Boolean(pr.draft),
            author: pr.user?.login || '',
            updated_at: pr.updated_at || null,
            state: 'open',
          }));
        }
      } catch { prs.open = null; }
      try {
        const search = await fetchJson(
          `https://api.github.com/search/issues?q=repo:${repo}+is:pr+is:merged&per_page=1`,
        );
        prs.merged = typeof search.total_count === 'number' ? search.total_count : null;
      } catch { prs.merged = null; }
      item.prs = prs;
      item.open_prs = prs.open;
    } catch (err) {
      item.error = err.message || 'unavailable';
    }
    out.repos.push(item);
  }
  ghCache.at = Date.now();
  ghCache.data = out;
  return out;
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'cache-control': pathname === '/' ? 'no-store' : 'private, max-age=60',
      'content-length': body.length,
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { location, 'cache-control': 'no-store', ...headers });
  res.end();
}

// One set of headers on every response: the page builds most of the board with
// innerHTML, so the CSP is the backstop behind esc(), the frame rules stop a
// click being positioned over "Confirm", and nosniff stops a sniffed type.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function applySecurityHeaders(req, res) {
  const headers = {
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
  };
  if (isSecure(req)) headers['strict-transport-security'] = 'max-age=15552000; includeSubDomains';
  const writeHead = res.writeHead.bind(res);
  res.writeHead = (status, a, b) => {
    const extra = (a && typeof a === 'object' && a) || (b && typeof b === 'object' && b) || {};
    if (a && typeof a === 'object') return writeHead(status, { ...headers, ...extra });
    if (b && typeof b === 'object') return writeHead(status, a, { ...headers, ...extra });
    return writeHead(status, { ...headers, ...extra });
  };
}

// SameSite=Lax is evaluated on the registrable domain, so a sibling subdomain is
// "same site": it could post a command with the session cookie attached. The
// browser tells us where the request really came from, and anything that is not
// this origin is refused before a handler sees it.
function sameOrigin(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = String(req.headers.origin || '');
  if (!origin) return true;
  let host = '';
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const seen = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim();
  return Boolean(host) && host === seen;
}

// DEMO answers without a login, so it is for looking at the page on the machine
// it runs on: loopback only, unless the operator sets DEMO_PUBLIC=1 out loud. One
// inherited environment variable must not open a public host.
function demoActive(req) {
  if (!DEMO) return false;
  if (DEMO_PUBLIC) return true;
  const local = String(req.socket.localAddress || '');
  return local === '127.0.0.1' || local === '::1' || local === '::ffff:127.0.0.1';
}

// The page puts a stream's links straight into an href, so a payload must not be
// able to decide what scheme that is. esc() escapes entities, not protocols, so
// a javascript: or data: URL survived to the click. Only http(s) gets through
// here, and an optional host allow-list narrows it further.
const LINK_HOSTS = String(process.env.DASH_LINK_HOSTS || '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);

function safeLink(link) {
  if (!link || typeof link !== 'object') return null;
  if (typeof link.url !== 'string') return null;
  let url;
  try {
    url = new URL(link.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (LINK_HOSTS.length && !LINK_HOSTS.includes(url.hostname.toLowerCase())) return null;
  return { label: text(link.label, 60) || url.hostname.slice(0, 60), url: url.toString() };
}

function sanitizePayload(payload) {
  if (!payload || !Array.isArray(payload.streams)) return payload;
  payload.streams = payload.streams.map((stream) => {
    if (!stream || typeof stream !== 'object' || !Array.isArray(stream.links)) return stream;
    return { ...stream, links: stream.links.map(safeLink).filter(Boolean).slice(0, 2) };
  });
  return payload;
}

/* ---------- server ---------- */

// Nothing a caller sends may end the process. Two one-request crashes lived in
// here: a Host header the URL parser rejects, and a cookie whose MAC was not
// plain ASCII. Both threw out of an async handler, and an unhandled rejection
// takes Node down, so one anonymous request was enough to stop the board.
// Every request now runs inside this catch, and the URL is parsed defensively.
const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[dashboard] request failed:', err && err.message);
    try {
      if (res.headersSent) res.end();
      else sendJson(res, 500, { error: 'request failed' });
    } catch {
      /* the socket is already gone */
    }
  });
});

async function handle(req, res) {
  applySecurityHeaders(req, res);
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'bad request' });
  }
  const pathname = url.pathname;
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
    return sendJson(res, 403, { error: 'cross-origin request refused' });
  }
  const jar = cookies(req);
  const session = sessionFrom(jar[HOST_COOKIE] || jar[COOKIE]);
  const authed = Boolean(session);
  const demo = demoActive(req);
  if (session) {
    touchSession(session.id);
    refreshCookie(res, req, session);
  }

  if (pathname === '/healthz') return sendJson(res, 200, { ok: true });

  // Static assets are public in the repo and carry no work data, so the login
  // page can load its own script and stylesheet before anyone is signed in. The
  // HTML itself stays behind the gate below.
  if (pathname !== '/' && ASSET_RE.test(pathname)) {
    return serveStatic(req, res, pathname);
  }

  if (pathname === '/api/login') {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const ip = clientIp(req);
    if (throttled(ip)) return sendJson(res, 429, { error: 'too many attempts, wait a few minutes' });
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    if (!PASS_HASH || !SESSION_SECRET) {
      return sendJson(res, 503, { error: 'login is not configured' });
    }
    if (!body || typeof body.password !== 'string' || !verifyPassword(body.password)) {
      noteFailure(ip);
      await sleep(LOGIN_FAIL_DELAY_MS);
      return sendJson(res, 401, { error: 'wrong password' });
    }
    loginFails.delete(ip);
    pruneSessions();
    const issued = issueSession();
    await saveSessions();
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': sessionCookie(req, issued.value, SESSION_TTL),
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Signing out is a state change, so it is a POST with the CSRF token: an <img
  // src="/api/logout"> must not be able to end the operator's session.
  if (pathname === '/api/logout') {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'sign out is a POST' }));
      return;
    }
    if (session && !csrfOk(req, session.value)) {
      return sendJson(res, 403, { error: 'missing or wrong csrf token' });
    }
    if (session) {
      sessions.delete(session.id);
      await saveSessions();
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': clearSessionCookies(req),
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // the agent's push channel authenticates with the agent token
  if (pathname === '/api/status' && req.method === 'POST') {
    if (agentDenied(res, await authAgent(req), 'push')) return;
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, err.message === 'body too large' ? 413 : 400, { error: err.message });
    }
    if (!payload || typeof payload !== 'object' || !payload.generated_at) {
      return sendJson(res, 422, { error: 'payload needs generated_at' });
    }
    state = { payload: sanitizePayload(payload), received_at: new Date().toISOString() };
    await saveState();
    console.log('[dashboard] status pushed, generated_at =', payload.generated_at);
    return sendJson(res, 200, { ok: true, received_at: state.received_at });
  }

  // ---- open collector: any tool can post one event with a single curl
  // POST /api/ingest  { "agent": "Claude Code", "line": "Refactored the auth guard" }
  if (pathname === '/api/ingest' && req.method === 'POST') {
    if (agentDenied(res, await authAgent(req), 'push')) return;
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, err.message === 'body too large' ? 413 : 400, { error: err.message });
    }
    const event = normalizeIngest(body);
    if (event.error) return sendJson(res, 422, { error: event.error });
    state.ingest = [event, ...(state.ingest || [])].slice(0, MAX_INGEST);
    await saveState();
    return sendJson(res, 200, { ok: true, event });
  }

  // the agent can ask whether its last push landed, without reading the board
  if (pathname === '/api/state' && req.method === 'GET') {
    if (agentDenied(res, await authAgent(req), 'push')) return;
    return sendJson(res, 200, {
      generated_at: state.payload ? state.payload.generated_at || null : null,
      received_at: state.received_at || null,
    });
  }

  // ---- agent channel: draining the queue uses the same agent token
  const runnerMatch = pathname.match(
    /^\/api\/(?:commands\/next|refresh|commands\/([A-Za-z0-9_-]+)\/result|streams\/([a-z0-9-]+)\/(pause|resume))$/,
  );
  if (runnerMatch) {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    if (agentDenied(res, await authAgent(req), 'commands')) return;
    if (pathname === '/api/refresh') {
      ghCache.at = 0;
      ghCache.data = null;
      return sendJson(res, 200, { ok: true, refreshed_at: new Date().toISOString() });
    }
    if (pathname === '/api/commands/next') {
      const cmd = claimNext();
      if (!cmd) return sendJson(res, 200, { command: null });
      await saveStore();
      console.log('[dashboard] command claimed:', cmd.id, JSON.stringify(cmd.text).slice(0, 80));
      return sendJson(res, 200, { command: cmd });
    }
    if (runnerMatch[1]) {
      const cmd = store.commands.find((c) => c.id === runnerMatch[1]);
      if (!cmd) return sendJson(res, 404, { error: 'no such command' });
      if (['done', 'failed', 'routed', 'refused', 'canceled'].includes(cmd.state)) {
        return sendJson(res, 409, { error: 'command already finished', state: cmd.state });
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      const next = String(body.state || '');
      if (!['done', 'failed', 'routed', 'refused'].includes(next)) {
        return sendJson(res, 422, { error: 'state must be done, failed, routed or refused' });
      }
      const now = new Date().toISOString();
      cmd.state = next;
      cmd.outcome = { message: String(body.message || '').slice(0, 400), at: now };
      cmd.updated_at = now;
      await saveStore();
      console.log('[dashboard] command', cmd.id, '->', next);
      return sendJson(res, 200, { ok: true, command: cmd });
    }
    const slug = runnerMatch[2];
    const known = (state.payload?.streams || []).map((st) => st.slug);
    if (!known.includes(slug)) {
      return sendJson(res, 404, { error: 'no such stream', streams: known });
    }
    const now = new Date().toISOString();
    if (runnerMatch[3] === 'pause') store.paused[slug] = now;
    else delete store.paused[slug];
    await saveStore();
    return sendJson(res, 200, { ok: true, paused: store.paused });
  }

  // everything below needs a session; demo mode is the exception, and it only
  // ever answers on loopback unless DEMO_PUBLIC=1 says otherwise
  if (!authed && !demo) {
    if (pathname.startsWith('/api/')) return sendJson(res, 401, { error: 'sign in first' });
    if (pathname === '/login') return serveStatic(req, res, '/login.html');
    return redirect(res, '/login');
  }

  // signed in already, or DEMO where there is no login: never leave /login as a 404
  if (pathname === '/login') return redirect(res, '/');

  if (pathname === '/api/ingest' && req.method === 'GET') {
    return sendJson(res, 200, { events: state.ingest || [] });
  }

  if (pathname === '/api/status' && req.method === 'GET') {
    const now = Date.now();
    const generated = state.payload?.generated_at ? Date.parse(state.payload.generated_at) : null;
    const age = generated ? Math.max(0, Math.round((now - generated) / 1000)) : null;
    return sendJson(res, 200, {
      payload: state.payload,
      received_at: state.received_at,
      server_time: new Date(now).toISOString(),
      age_seconds: age,
      paused: store.paused,
      csrf: session ? csrfFor(session.value) : null,
    });
  }

  if (pathname === '/api/commands' && req.method === 'POST') {
    if (demo) return sendJson(res, 403, { error: 'demo mode is read-only' });
    if (!session) return sendJson(res, 401, { error: 'sign in first' });
    if (!csrfOk(req, session.value)) return sendJson(res, 403, { error: 'missing or wrong csrf token' });
    if (!commandRateOk(clientIp(req))) {
      return sendJson(res, 429, { error: 'too many commands, wait a minute' });
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const text = String(body?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) return sendJson(res, 422, { error: 'command text is empty' });
    if (text.length > COMMAND_MAX_CHARS) {
      return sendJson(res, 422, { error: `command is longer than ${COMMAND_MAX_CHARS} characters` });
    }
    const now = new Date().toISOString();
    // one refresh in flight at a time: pressing the button twice should not ask
    // the producer twice
    if (/^refresh$/i.test(text)) {
      const pending = store.commands.find((c) => /^refresh$/i.test(c.text) && ['received', 'running'].includes(c.state));
      if (pending) return sendJson(res, 200, { command: pending, deduped: true, paused: store.paused });
    }
    // Anything that is not a built-in verb waits for a click, so a command the
    // word list has never heard of cannot reach a runner unchecked.
    const needs = !(BUILTIN_RE.test(text) || STREAM_VERB_RE.test(text)) || DESTRUCTIVE_RE.test(text);
    const cmd = {
      id: newCommandId(),
      text,
      who: 'owner',
      state: needs ? 'needs_confirmation' : 'received',
      needs_confirmation: needs,
      created_at: now,
      updated_at: now,
      claimed_at: null,
      outcome: null,
    };
    store.commands.unshift(cmd);
    await saveStore();
    console.log('[dashboard] command queued:', cmd.id, cmd.state);
    return sendJson(res, 201, { command: cmd, paused: store.paused });
  }

  if (pathname === '/api/commands' && req.method === 'GET') {
    return sendJson(res, 200, {
      commands: store.commands.slice(0, 60),
      paused: store.paused,
      server_time: new Date().toISOString(),
    });
  }

  const cmdAction = pathname.match(/^\/api\/commands\/([A-Za-z0-9_-]+)\/(confirm|cancel)$/);
  if (cmdAction && req.method === 'POST') {
    if (demo) return sendJson(res, 403, { error: 'demo mode is read-only' });
    if (!session) return sendJson(res, 401, { error: 'sign in first' });
    if (!csrfOk(req, session.value)) return sendJson(res, 403, { error: 'missing or wrong csrf token' });
    const cmd = store.commands.find((c) => c.id === cmdAction[1]);
    if (!cmd) return sendJson(res, 404, { error: 'no such command' });
    if (['done', 'failed', 'routed', 'refused', 'canceled'].includes(cmd.state)) {
      return sendJson(res, 409, { error: 'command already finished', state: cmd.state });
    }
    let echo = null;
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      echo = typeof body?.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : null;
    } catch {
      echo = null;
    }
    const now = new Date().toISOString();
    if (cmdAction[2] === 'confirm') {
      if (cmd.state !== 'needs_confirmation') return sendJson(res, 409, { error: 'nothing to confirm' });
      // the click confirms the text that was read, not a row that changed under it,
      // so the exact text has to come back: a confirmation carrying none cannot be
      // checked against anything and is refused too
      if (echo === null || echo !== cmd.text) {
        return sendJson(res, 409, { error: 'confirmation must echo the exact command text', text: cmd.text });
      }
      cmd.state = 'received';
    } else {
      cmd.state = 'canceled';
    }
    cmd.updated_at = now;
    await saveStore();
    return sendJson(res, 200, { command: cmd });
  }

  if (pathname === '/api/github') {
    if (demo) return sendJson(res, 200, await demoGithub());
    try {
      return sendJson(res, 200, await githubData());
    } catch (err) {
      return sendJson(res, 502, { error: err.message || 'github unavailable' });
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  return serveStatic(req, res, pathname);
}

await hardenPaths();
await loadStore();
await loadSessions();
if (DEMO) await loadDemo();
else await loadState();
if (DEMO) {
  console.log(
    '[dashboard] DEMO is on and there is no login: %s',
    DEMO_PUBLIC
      ? 'DEMO_PUBLIC=1, so any host that can reach this port can read it'
      : 'answering on loopback only; set DEMO_PUBLIC=1 to serve it elsewhere',
  );
}
if (AGENT_TOKEN) {
  console.log(
    '[dashboard] DASH_AGENT_TOKEN is one token with both scopes and no expiry; `token add` makes a scoped, expiring one',
  );
}
server.listen(PORT, '0.0.0.0', () => {
  const bits = [
    `listening on :${PORT}`,
    `agent ${AGENT_TOKEN ? 'enabled' : 'disabled'}`,
    `login ${DEMO ? 'bypassed (DEMO)' : PASS_HASH && SESSION_SECRET ? 'enabled' : 'MISSING'}`,
    `repos: ${REPOS.join(', ') || 'none'}`,
  ];
  console.log(`[dashboard] ${bits.join(' · ')}`);
});

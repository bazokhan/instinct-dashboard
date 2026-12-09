import { t, setLang, getLang, detectLang, agoFromIso, pluralUnit } from './i18n';
import type {
  ActivityItem,
  IngestEvent,
  IngestResponse,
  Command,
  CommandsResponse,
  GithubData,
  StatusResponse,
  Stream,
} from '../shared/types';

type Section = 'overview' | 'morning' | 'streams' | 'todos' | 'commands' | 'activity' | 'cost' | 'collector';
type ThemeName = 'retro' | 'graphite' | 'spruce';

interface RefreshRound {
  since: string;
  until: number;
  phase: 'waiting';
  id?: string;
}

interface Notice {
  text: string;
  until: number;
}

interface GithubPayload extends GithubData {
  fetched_at?: string;
  demo?: boolean;
}

interface NeedItem {
  kind: string;
  title: string;
  href: string;
  at?: string | null;
  minutes?: number;
  state: string;
}

interface ActivityGroup {
  key: string;
  items: ActivityItem[];
}

interface ViewState {
  status: StatusResponse | null; // /api/status
  commands: Command[];           // /api/commands
  paused: Record<string, boolean>;
  github: GithubPayload | null;
  ingest: IngestEvent[];
  countdown: number;
  refresh: RefreshRound | null;  // an open round trip through the queue
  notice: Notice | null;         // short-lived line in the freshness pill
  lastStates: Record<string, string>;
  signatures: Record<string, string>;
  section: Section;
}

const el = (id: string): HTMLElement | null => document.getElementById(id);

// For nodes the markup guarantees. Failing loudly here beats a silent half-drawn
// page when an id is renamed in the template.
function must(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id} in the page`);
  return node;
}

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
if (reduceMotion) document.body.classList.add('no-motion');
const smallScreen = window.matchMedia('(max-width: 640px)');

const SECTIONS: Section[] = ['overview', 'morning', 'streams', 'todos', 'commands', 'activity', 'cost', 'collector'];
const THEMES: ThemeName[] = ['retro', 'graphite', 'spruce'];
const THEME_KEY = 'dash.theme';

let firstLoad = true;

const view: ViewState = {
  status: null,
  commands: [],
  paused: {},
  github: null,
  ingest: [],
  countdown: 30,
  refresh: null,
  notice: null,
  lastStates: {},
  signatures: {},
  section: 'overview',
};

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

// esc() escapes entities, not protocols: a javascript: URL would survive it and
// run when the chip is clicked. The server drops those on the way in; the page
// does not rely on that alone.
function safeHref(raw: unknown): string | null {
  try {
    const url = new URL(String(raw ?? ''));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/* ---------- motion bookkeeping ----------
   Only transform and opacity animate, and anything still in flight when the
   section changes is cancelled so nothing keeps ticking off screen. */

const timers = new Set<number>();

function later(fn: () => void, ms: number): number {
  const id = window.setTimeout(() => { timers.delete(id); fn(); }, ms);
  timers.add(id);
  return id;
}

function clearMotion() {
  timers.forEach((id) => window.clearTimeout(id));
  timers.clear();
  document.querySelectorAll('.bump').forEach((n) => n.classList.remove('bump'));
}

/* ---------- themes ---------- */

function applyTheme(name: string, { persist = true }: { persist?: boolean } = {}): ThemeName {
  const next: ThemeName = (THEMES as string[]).includes(name) ? (name as ThemeName) : THEMES[0];
  document.documentElement.dataset.theme = next;
  if (persist) { try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ } }
  document.querySelectorAll<HTMLElement>('[data-theme-set]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.dataset.themeSet === next ? 'true' : 'false');
  });
  return next;
}

function initialTheme(): ThemeName {
  const fromUrl = new URLSearchParams(location.search).get('theme');
  if (fromUrl && (THEMES as string[]).includes(fromUrl)) return fromUrl as ThemeName;
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored && (THEMES as string[]).includes(stored)) return stored as ThemeName;
  } catch { /* ignore */ }
  return THEMES[0];
}

/* ---------- data ---------- */

// The server hands the page a per-session CSRF token with every status read, and
// every state-changing request carries it back: a cross-site page cannot read it,
// so it cannot post a command with the session cookie attached.
let csrfToken: string | null = null;

async function getJson<T>(url: string, options?: RequestInit): Promise<T> {
  const method = String(options?.method || 'GET').toUpperCase();
  const headers = new Headers(options?.headers || {});
  if (method !== 'GET' && csrfToken) headers.set('x-csrf-token', csrfToken);
  const res = await fetch(url, { cache: 'no-store', ...options, headers });
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('signed out');
  }
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return (await res.json()) as T;
}

async function loadStatus() {
  try {
    const previous = view.status?.payload?.generated_at;
    const next = await getJson<StatusResponse>('/api/status');
    view.status = next;
    if (typeof next.csrf === 'string') csrfToken = next.csrf;
    view.paused = next.paused ?? {};
    const current = next.payload?.generated_at;
    if (view.refresh && view.refresh.phase === 'waiting' && current && current !== view.refresh.since) {
      // the producer answered: a genuinely new payload, not a re-render
      view.refresh = null;
      view.notice = { text: t('refreshDone'), until: Date.now() + 6000 };
      view.signatures = {};
    }
    // An empty payload still has to draw: empty states replace the skeletons.
    if (previous !== current || !next.payload) {
      renderAll();
    } else {
      renderFreshness();
    }
  } catch (err) {
    if (err instanceof Error && err.message !== 'signed out') {
      must('live-text').textContent = t('offline');
      must('live-ring').className = 'live-ring bad';
    }
  }
}

async function loadCommands() {
  try {
    const data = await getJson<CommandsResponse>('/api/commands');
    view.commands = data.commands || [];
    view.paused = data.paused || view.paused;
    renderQueue();
    renderStreams();
    renderNeeds();
    renderNavCounts();
  } catch { /* keep the last view */ }
}

async function loadIngest() {
  try {
    const data = await getJson<IngestResponse>('/api/ingest');
    view.ingest = data.events || [];
  } catch { /* keep the last view */ }
  renderIngest();
  renderNavCounts();
}

async function loadGithub() {
  try {
    view.github = await getJson<GithubPayload>('/api/github');
  } catch {
    view.github = null;
  }
  renderGithub();
  renderPrs();
}

/* ---------- small formatters ---------- */

// A relative time split into a number and its unit, so the number can sit in an
// aligned column and the unit is always visible next to it.
function relParts(iso?: string | null): { n: number; unit: string; label: string } | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return partsFromSeconds((Date.now() - then) / 1000);
}

function partsFromSeconds(seconds: number): { n: number; unit: string; label: string } {
  const s = Math.max(0, Math.round(seconds));
  let unit: string = 'second';
  let n = s;
  if (s >= 86400) { unit = 'day'; n = Math.round(s / 86400); }
  else if (s >= 3600) { unit = 'hour'; n = Math.round(s / 3600); }
  else if (s >= 60) { unit = 'minute'; n = Math.round(s / 60); }
  return { n, unit, label: pluralUnit(unit, n) };
}

function relCell(iso?: string | null): string {
  const p = relParts(iso);
  if (!p) return '<span class="dash">—</span>';
  const at = iso ? Date.parse(iso) : NaN;
  const v = Number.isFinite(at) ? ` data-v="${at}"` : '';
  return `<span class="n"${v}>${p.n}</span><span class="u">${esc(p.label)}</span>`;
}

function numCell(n: number | string | null | undefined, label?: string): string {
  if (n === null || n === undefined) return '<span class="dash">—</span>';
  const raw = Number(n);
  const v = Number.isFinite(raw) ? ` data-v="${raw}"` : '';
  return `<span class="n"${v}>${esc(n)}</span>${label ? `<span class="u">${esc(label)}</span>` : ''}`;
}

function doodleEmpty(text: string, kind: 'check' | 'loop' = 'check'): string {
  const paths: Record<string, string> = {
    check: '<svg viewBox="0 0 40 26" width="34" height="22" aria-hidden="true"><path d="M3 15c4 1 6 4 8 7 3-9 8-15 15-19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M28 5c4-1 7-1 9 1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" opacity=".55"/></svg>',
    loop: '<svg viewBox="0 0 40 26" width="34" height="22" aria-hidden="true"><path d="M6 18c-3-6 2-13 9-13 6 0 9 4 9 8 0 5-5 8-9 6-3-2-2-6 1-7 5-2 11 1 14 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  };
  return `<div class="empty">${paths[kind] || paths.check}<div class="empty-text"><p class="empty-title">${esc(text)}</p><p class="empty-sub">${esc(t('emptySub'))}</p></div></div>`;
}

/* ---------- tables ---------- */
// One column spec per table drives the colgroup and the header together, so a
// column's header and its values can never end up on different edges, and a
// narrow column can never open a dead gutter inside a wide cell.

interface ColSpec {
  w: string;
  k?: string;
  end?: boolean;
  cls?: string;
  hideSm?: boolean;
  unit?: string;
}

function tbl(cols: ColSpec[]): string {
  const group = `<colgroup>${cols.map((c) => `<col style="width:${c.w}">`).join('')}</colgroup>`;
  const head = cols.map((c, i) => {
    const cls = [c.end ? 'num' : '', c.cls || '', c.hideSm ? 'hide-sm' : ''].filter(Boolean).join(' ');
    const unit = c.unit ? `<span class="unit">${esc(c.unit)}</span>` : '';
    const label = `${c.k ? esc(t(c.k)) : ''}${unit}`;
    // every named column sorts; the action column holds a button, not data
    const sortable = Boolean(c.k) && c.cls !== 'c-act';
    const inner = sortable
      ? `<button class="th-sort" type="button" data-col="${i}">${label}<span class="caret" aria-hidden="true"></span></button>`
      : label;
    return `<th${cls ? ` class="${cls}"` : ''}${sortable ? ' aria-sort="none"' : ''}>${inner}</th>`;
  }).join('');
  return `${group}<thead><tr>${head}</tr></thead>`;
}

/* ---------- table sorting ----------
   One sort state per table, keyed by the table's class list, so a re-render
   keeps the column the reader picked. The caret is a triangle rather than an
   arrow: in a right-to-left table an arrow would read as the opposite of what
   it means. */

type SortState = { col: number; dir: 1 | -1 };
const SORTS = new Map<string, SortState>();

function sortValue(cell: HTMLTableCellElement): string | number {
  const raw = cell.dataset.v ?? cell.querySelector('[data-v]')?.getAttribute('data-v') ?? '';
  if (raw !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  return (cell.textContent || '').trim();
}

function applySort(table: HTMLTableElement): void {
  const key = table.className;
  const st = SORTS.get(key);
  const head = table.tHead?.rows[0];
  const body = table.tBodies[0];
  if (!head || !body) return;
  Array.from(head.cells).forEach((th) => {
    const btn = th.querySelector('.th-sort');
    const active = st ? Number(btn?.getAttribute('data-col')) === st.col : false;
    if (btn) th.setAttribute('aria-sort', active ? (st!.dir === 1 ? 'ascending' : 'descending') : 'none');
    th.classList.toggle('sorted', active);
    th.classList.toggle('asc', active && st!.dir === 1);
    th.classList.toggle('desc', active && st!.dir === -1);
  });
  if (!st) return;
  // sorting promises one order for the whole table, so a grouped table is
  // flattened the moment it is sorted: every data row into one body, group
  // headings dropped. A refresh re-renders grouped HTML and this runs again.
  if (table.tBodies.length > 1 || table.querySelector('tr.grp')) {
    const first = table.tBodies[0];
    Array.from(table.tBodies).forEach((section) => {
      if (section === first) return;
      Array.from(section.rows).forEach((r) => first.appendChild(r));
      section.remove();
    });
    Array.from(first.querySelectorAll('tr.grp')).forEach((r) => r.remove());
  }
  const target = table.tBodies[0];
  if (!target) return;
  const rows = Array.from(target.rows);
  rows.sort((a, b) => {
    const av = sortValue(a.cells[st.col] as HTMLTableCellElement);
    const bv = sortValue(b.cells[st.col] as HTMLTableCellElement);
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * st.dir;
    return String(av).localeCompare(String(bv), getLang() === 'ar' ? 'ar' : 'en', { numeric: true }) * st.dir;
  });
  rows.forEach((r) => target.appendChild(r));
}

function applyAllSorts(): void {
  document.querySelectorAll<HTMLTableElement>('table.tbl').forEach((tb) => applySort(tb));
}

const COLS_USAGE: ColSpec[] = [
  { w: 'auto', k: 'col.stream' },
  { w: '72px', k: 'col.used', end: true },
  { w: '30%', cls: 'share' },
];

const COLS_COMMITS: ColSpec[] = [
  { w: '104px', k: 'col.when', end: true },
  { w: '92px', k: 'col.sha', hideSm: true },
  { w: 'auto', k: 'col.commit' },
];

const COLS_PRS: ColSpec[] = [
  { w: 'auto', k: 'col.pr' },
  { w: '112px', k: 'col.state', hideSm: true },
  { w: '104px', k: 'col.updated', end: true },
];

const COLS_ACTIVITY: ColSpec[] = [
  { w: '96px', k: 'col.time', end: true },
  { w: '136px', k: 'col.who' },
  { w: 'auto', k: 'col.what' },
];

const COLS_TODOS: ColSpec[] = [
  { w: '80px', k: 'col.age', end: true },
  { w: 'auto', k: 'col.task' },
  { w: '112px', k: 'col.owner' },
];

const COLS_QUEUE: ColSpec[] = [
  { w: 'auto', k: 'col.command' },
  { w: '168px', k: 'col.state' },
  { w: '96px', k: 'col.queued', end: true, hideSm: true },
  { w: '24%', k: 'col.outcome', hideSm: true },
  { w: '140px', k: 'col.action', cls: 'c-act' },
];

const COLS_STATES: ColSpec[] = [
  { w: 'auto', k: 'col.state' },
  { w: '58px', k: 'col.streams', end: true },
  { w: '62px', k: 'col.updates', end: true },
  { w: '22%', cls: 'share' },
];

function colsStreams(hours: number): ColSpec[] {
  return [
    { w: '22%', k: 'col.stream' },
    { w: 'auto', k: 'col.lastWord' },
    { w: '104px', k: 'col.lastActive', end: true },
    { w: '92px', k: 'col.updates', end: true, unit: t('unitHours', { n: hours }) },
    { w: '132px', k: 'col.links', cls: 'c-links', hideSm: true },
    { w: '96px', k: 'col.action', cls: 'c-act' },
  ];
}

/* ---------- skeletons ---------- */

function sk(width: string, cls = ''): string {
  return `<span class="sk ${cls}" style="width:${width}"></span>`;
}

function skTable(cols: string[], rows = 4): string {
  const body = Array.from({ length: rows }, () => `<tr class="sk-row">${cols.map((w) => `<td>${sk(w)}</td>`).join('')}</tr>`).join('');
  return `<table class="tbl sk-tbl"><tbody>${body}</tbody></table>`;
}

function skList(rows = 4): string {
  return Array.from({ length: rows }, (_, i) => `<div class="need sk-need">
      <span class="sk sk-dot"></span>
      <span class="sk" style="width:${58 - (i % 3) * 12}%"></span>
      <span class="sk" style="width:64px"></span>
    </div>`).join('');
}

// The loading shape of every card: same rows, same columns, so nothing jumps
// when the real payload lands.
function renderSkeletons() {
  const targets = {
    signal: `<div class="bars">${Array.from({ length: 8 }, (_, i) => `<div class="bar"><b class="sk sk-count"></b><span class="col"><i class="sk sk-bar" style="--h:${20 + ((i * 37) % 70)}%"></i></span></div>`).join('')}</div>`,
    usage: `<div class="usage-top"><div class="sk sk-big"></div><div class="usage-legend">${sk('120px')}</div></div><div class="sk sk-meter"></div>${skTable(['46%', '16%', '22%', '16%'], 3)}`,
    needs: skList(3),
    'ov-activity': skList(5),
    'streams-table': skTable(['24%', '52%', '12%', '8%'], 5),
    'todos-table': skTable(['12%', '70%', '16%'], 4),
    'queue-table': skTable(['34%', '16%', '12%', '28%'], 3),
    'activity-table': skTable(['11%', '17%', '70%'], 6),
    'github-table': skTable(['14%', '12%', '74%'], 4),
    'prs-table': skTable(['62%', '18%', '20%'], 3),
  };
  Object.entries(targets).forEach(([id, html]) => {
    const box = el(id);
    if (box) box.innerHTML = html;
  });
  ['working', 'waiting', 'todos', 'updates'].forEach((k) => {
    const node = el(`kpi-${k}`);
    if (node) node.innerHTML = '<span class="sk sk-num"></span>';
    const sub = el(`kpi-${k}-sub`);
    if (sub) sub.innerHTML = '<span class="sk sk-sub"></span>';
  });
}

/* ---------- routing ---------- */

function sectionFromHash(): Section {
  const name = (location.hash || '').replace('#', '');
  return (SECTIONS as string[]).includes(name) ? (name as Section) : SECTIONS[0];
}

function showSection(name: string): void {
  const next: Section = (SECTIONS as string[]).includes(name) ? (name as Section) : SECTIONS[0];
  clearMotion();
  view.section = next;
  SECTIONS.forEach((s) => {
    const node = el(`view-${s}`);
    if (node) node.hidden = s !== next;
  });
  document.querySelectorAll<HTMLElement>('[data-section]').forEach((a) => {
    const on = a.dataset.section === next;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const node = el(`view-${next}`);
  if (node && !reduceMotion && !smallScreen.matches) {
    node.classList.remove('enter');
    void node.offsetWidth;
    node.classList.add('enter');
  }
  must('page-title').textContent = t(`nav.${next}`);
  must('page-sub').textContent = sectionSub(next);
  document.title = `${t(`nav.${next}`)} · ${t('brand')}`;
}

function sectionSub(name: Section): string {
  if (!view.status) return t('loadingLine');
  if (!view.status.payload) return t('noData');
  const payload = view.status && view.status.payload;
  const counts = (payload && payload.counts) || {};
  const streams = (payload && payload.streams) || [];
  const todos = (payload && payload.todos) || [];
  if (name === 'overview') {
    return t('subOverview', {
      streams: counts.streams ?? streams.length,
      working: counts.working ?? 0,
      waiting: counts.waiting ?? 0,
    });
  }
  if (name === 'streams') return t('subStreams', { n: streams.length });
  if (name === 'collector') {
    return t('subCollector', { n: (view.ingest || []).length });
  }
  if (name === 'cost') {
    const costs = payload.agents;
    const items = (costs && costs.items) || [];
    return t('subCost', { n: items.length, total: (costs && costs.total_pct) ?? 0 });
  }
  if (name === 'morning') {
    const morning = payload.morning;
    const entries = (morning && morning.entries) || [];
    return t('subMorning', {
      n: (morning && morning.done) ?? entries.length,
      agents: (morning && morning.agents) ?? 0,
    });
  }
  if (name === 'todos') return t('subTodos', { n: todos.length });
  if (name === 'commands') return t('subCommands', { n: view.commands.length });
  return t('subActivity', { n: ((payload && payload.activity) || []).length });
}

/* ---------- freshness ---------- */

function renderFreshness() {
  const info = view.status;
  const ring = must('live-ring');
  const text = must('live-text');
  const banner = must('banner');
  const payload = info?.payload ?? null;
  const age = info?.age_seconds ?? null;
  const button = el('refresh-btn') as HTMLButtonElement | null;

  document.body.classList.toggle('refreshing', Boolean(view.refresh && view.refresh.phase === 'waiting'));
  if (view.refresh && view.refresh.phase === 'waiting') {
    ring.className = 'live-ring busy';
    text.textContent = t('refreshing');
    if (button) { button.disabled = true; button.classList.add('busy'); }
    return;
  }
  if (button) { button.disabled = false; button.classList.remove('busy'); }
  if (view.notice && Date.now() < view.notice.until) {
    text.textContent = view.notice.text;
    ring.className = 'live-ring live';
    return;
  }
  if (view.notice) view.notice = null;

  if (!payload) {
    ring.className = 'live-ring bad';
    text.textContent = t('noData');
    banner.hidden = false;
    banner.className = 'banner';
    banner.textContent = t('noDataBody');
    return;
  }

  const tone = age === null ? 'bad' : age < 900 ? 'live' : age < 3600 ? 'warn' : 'bad';
  ring.className = `live-ring ${tone}`;
  const parts = age === null ? null : partsFromSeconds(age);
  text.textContent = `${t('lastUpdate')} · ${parts ? `${parts.n} ${parts.label}` : '—'}`;

  if (age !== null && age > 1200) {
    banner.hidden = false;
    banner.className = age > 3600 ? 'banner' : 'banner warn';
    banner.textContent = t('staleWarn', { when: agoFromIso(new Date(Date.now() - age * 1000).toISOString()) });
  } else {
    banner.hidden = true;
  }
}

/* ---------- kpis ---------- */

function setCount(id: string, value: string | number): void {
  const text = value === '' || value === null || value === undefined ? '' : String(value);
  [id, id.replace(/^count-/, 'tab-count-')].forEach((target) => {
    const node = el(target);
    if (node) node.textContent = text;
  });
}

function setKpi(id: string, value: number | string, ratio: number, sub: string): void {
  const node = el(id);
  if (!node) return;
  const next = String(value ?? '–');
  const changed = node.textContent !== next && node.textContent !== '–';
  node.textContent = next;
  const meter = el(`meter-${id.replace('kpi-', '')}`);
  if (meter) meter.style.setProperty('--v', String(Math.max(0, Math.min(1, ratio || 0))));
  const subNode = el(`${id}-sub`);
  if (subNode) subNode.textContent = sub || '';
  if (changed && !reduceMotion && !smallScreen.matches) {
    node.classList.remove('bump');
    void node.offsetWidth;
    node.classList.add('bump');
    later(() => node.classList.remove('bump'), 700);
  }
}

function renderKpis() {
  const payload = view.status?.payload ?? null;
  if (!payload) {
    // No payload yet: a zero here would be a claim the page cannot support.
    (['working', 'waiting', 'todos', 'updates'] as const).forEach((k) => {
      must(`kpi-${k}`).innerHTML = '<span class="dash">—</span>';
      const sub = el(`kpi-${k}-sub`);
      if (sub) sub.textContent = t('noData');
    });
    return;
  }
  const counts = (payload && payload.counts) || {};
  const streams = (payload && payload.streams) || [];
  const todos = (payload && payload.todos) || [];
  const timeline = (payload && payload.timeline) || [];
  const hours = (payload && payload.window_hours) || 8;

  const total = counts.streams ?? streams.length;
  const working = counts.working ?? streams.filter((s) => s.state === 'working').length;
  const waiting = counts.waiting ?? streams.filter((s) => s.state === 'waiting').length;
  const openTodos = counts.open_todos ?? todos.length;
  const updates = counts.updates ?? 0;
  const mine = todos.filter((x) => x.owner === 'user').length;
  const lastHour = timeline.length ? Number(timeline[timeline.length - 1].count) || 0 : 0;
  const peak = Math.max(1, ...timeline.map((i) => Number(i.count) || 0));

  setKpi('kpi-working', working, total ? working / total : 0, t('kpiWorkingSub', { working, total }));
  setKpi('kpi-waiting', waiting, total ? waiting / total : 0, t('kpiWaitingSub', { waiting, total }));
  setKpi('kpi-todos', openTodos, openTodos ? mine / openTodos : 0, t('kpiTodosSub', { mine, total: openTodos }));
  setKpi('kpi-updates', updates, lastHour / peak, t('kpiUpdatesSub', { n: hours, peak }));
}

/* ---------- signal ---------- */

function renderSignal() {
  const payload = view.status && view.status.payload;
  const items = (payload && payload.timeline) || [];
  const box = must('signal');
  const axis = must('signal-axis');
  const hint = el('signal-hint');

  if (!items.length) {
    box.innerHTML = doodleEmpty(t('noData'), 'loop');
    axis.innerHTML = '';
    if (hint) hint.textContent = '';
    return;
  }

  const max = Math.max(1, ...items.map((i) => Number(i.count) || 0));
  const peakIdx = items.findIndex((i) => Number(i.count) === max);
  const total = items.reduce((a, i) => a + (Number(i.count) || 0), 0);

  box.innerHTML = `<div class="bars">${items.map((i, k) => {
    const v = Number(i.count) || 0;
    const s = v ? Math.max(0.06, v / max).toFixed(3) : '0';
    return `<div class="bar${k === peakIdx ? ' peak' : ''}${v ? '' : ' zero'}" style="--s:${s}"><b>${v}</b><span class="col"><i></i></span></div>`;
  }).join('')}</div>`;

  axis.innerHTML = items.map((i) => `<span>${esc(i.label)}</span>`).join('');
  if (hint) hint.textContent = t('signalPeak', { total, peak: max, at: items[peakIdx].label });
}

/* ---------- usage ---------- */

// Time left in the day, kept in hours and minutes so it never rounds to "24 hours".
function dayLeft(ms: number): { n: string } {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  if (hours >= 1) return { n: `${hours}h ${minutes}m` };
  return { n: `${minutes}m` };
}

function renderUsage() {
  const box = el('usage');
  const hint = el('usage-hint');
  if (!box) return;
  const payload = view.status && view.status.payload;
  const usage = payload && payload.usage;

  // the heartbeat's own names come first (percent_used_today, read_at,
  // window_ends_at, stale); the older aliases stay so either shape reads
  const usedRaw = usage
    ? typeof usage.percent_used_today === 'number'
      ? usage.percent_used_today
      : typeof usage.percent_used === 'number'
        ? usage.percent_used
        : null
    : null;

  if (!usage || usedRaw === null) {
    box.innerHTML = doodleEmpty(t('noUsage'), 'loop');
    if (hint) hint.textContent = '';
    return;
  }

  const used = Math.max(0, Math.min(100, Math.round(Number(usedRaw))));
  const left = Math.max(0, 100 - used);
  const readIso = usage.read_at || usage.updated_at || payload.generated_at;
  const endIso = usage.window_ends_at || usage.day_end;
  const ageSeconds = readIso ? (Date.now() - Date.parse(readIso)) / 1000 : null;
  const stale = usage.stale === true || ageSeconds === null || ageSeconds > 1200;
  const end = endIso ? Date.parse(endIso) : null;
  const leftParts = end !== null && Number.isFinite(end) ? dayLeft(end - Date.now()) : null;

  if (hint) hint.textContent = readIso ? t('asOf', { when: agoFromIso(readIso) }) : '';

  const remaining = typeof usage.percent_remaining === 'number'
    ? Math.max(0, Math.min(100, Math.round(usage.percent_remaining)))
    : left;
  const clock = (iso: string | null | undefined): string => {
    if (!iso) return '';
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return '';
    return at.toLocaleTimeString(getLang() === 'ar' ? 'ar-EG' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
  };
  const readAt = clock(readIso);
  const endsAt = clock(endIso);

  const streams = (usage.streams || []).slice()
    .sort((a, b) => (Number(b.percent_used) || 0) - (Number(a.percent_used) || 0));

  const rows = streams.map((row) => {
    const pct = Math.max(0, Math.min(100, Number(row.percent_used) || 0));
    return `<tr>
      <td class="clip"><span dir="auto" title="${esc(row.name)}">${esc(row.name || '—')}</span></td>
      <td class="num">${numCell(pct, '%')}</td>
      <td class="share"><span class="share-bar"><i style="--v:${(pct / 100).toFixed(3)}"></i></span></td>
    </tr>`;
  }).join('');

  box.innerHTML = `
    <div class="usage-top">
      <div class="usage-num"><span class="num-value">${used}</span><span class="num-unit">%</span></div>
      <div class="usage-legend">
        <span><b>${used}%</b> ${esc(t('usageUsed'))}</span>
        <span><b>${remaining}%</b> ${esc(t('usageLeft'))}</span>
        ${leftParts ? `<span>${esc(t('usageDayLeft'))} <b>${esc(leftParts.n)}</b></span>` : ''}
      </div>
    </div>
    <div class="usage-bar${stale ? ' stale' : ''}"><i style="--v:${(used / 100).toFixed(3)}"></i></div>
    <p class="usage-meta">
      ${readAt ? `<span>${esc(t('usageReadAt', { time: readAt }))}</span>` : ''}
      ${endsAt ? `<span>${esc(t('usageEnds', { time: endsAt }))}</span>` : ''}
    </p>
    ${stale ? `<p class="usage-stale">${esc(t('usageStale', { when: readIso ? agoFromIso(readIso) : '—' }))}</p>` : ''}
    ${streams.length ? `<div class="table-wrap"><table class="tbl usage-tbl">${tbl(COLS_USAGE)}
      <tbody>${rows}</tbody>
    </table></div>` : doodleEmpty(t('noUsageStreams'), 'loop')}
  `;
}

/* ---------- streams ---------- */

const GROUPS = ['working', 'waiting', 'quiet', 'stopped'];

function streamRow(s: Stream): string {
  const paused = Boolean(view.paused[s.slug]);
  const links = (s.links || []).slice(0, 2)
    .map((l) => {
      const href = safeHref(l.url);
      return href
        ? `<a class="chip" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(l.label)}</a>`
        : '';
    })
    .join('');
  const summary = s.summary || s.note || '';
  const changed = view.lastStates[s.slug] && view.lastStates[s.slug] !== s.state;
  const flash = changed && !reduceMotion && !smallScreen.matches ? ' flash' : '';
  return `<tr class="${paused ? 'paused' : ''}${flash}" data-slug="${esc(s.slug)}">
    <td class="strong clip"><div class="cell-name"><span class="nm" dir="auto" title="${esc(s.name)}">${esc(s.name)}</span>${paused ? `<span class="pill paused">${esc(t('pausedByYou'))}</span>` : ''}</div></td>
    <td class="clip"><span dir="auto" title="${esc(summary)}">${esc(summary || '—')}</span></td>
    <td class="num">${relCell(s.last_active)}</td>
    <td class="num">${numCell(s.updates_window ?? 0)}</td>
    <td class="c-links">${links ? `<span class="link-row">${links}</span>` : '<span class="dash">—</span>'}</td>
    <td class="c-act"><button class="mini${paused ? '' : ' warn'}" type="button" data-control="${paused ? 'resume' : 'pause'}" data-slug="${esc(s.slug)}">${esc(paused ? t('resume') : t('pause'))}</button></td>
  </tr>`;
}

function streamsTableHtml(streams: Stream[], hours: number): string {
  const head = tbl(colsStreams(hours));

  const bodies = GROUPS.map((state) => {
    const group = streams
      .filter((s) => s.state === state)
      .sort((a, b) => (Date.parse(b.last_active ?? '') || 0) - (Date.parse(a.last_active ?? '') || 0));
    if (!group.length) return '';
    const sum = group.reduce((a, s) => a + (Number(s.updates_window) || 0), 0);
    return `<tbody>
      <tr class="grp"><td colspan="6"><div class="grp-inner">
        <span class="dot" data-state="${state}"></span>
        <span>${esc(t(`states.${state}`))}</span>
        <span class="grp-count">${group.length}</span>
        <span class="grp-note">${esc(t('grpUpdates', { n: sum }))}</span>
      </div></td></tr>
      ${group.map(streamRow).join('')}
    </tbody>`;
  }).join('');

  return `<table class="tbl streams">${head}${bodies}</table>`;
}

function renderStreams() {
  const payload = view.status && view.status.payload;
  const streams = (payload && payload.streams) || [];
  const boxes = [el('streams-table')].filter((n): n is HTMLElement => n !== null);
  if (!boxes.length) return;

  const signature = JSON.stringify([
    streams.map((s) => [s.slug, s.state, s.name, s.summary, s.last_active, s.updates_window, (s.links || []).map((l) => l.label)]),
    view.paused,
    getLang(),
  ]);
  if (view.signatures.streams === signature) return;
  view.signatures.streams = signature;

  if (!streams.length) {
    boxes.forEach((box) => { box.innerHTML = doodleEmpty(t('noStreams'), 'loop'); });
    return;
  }

  const hours = (payload && payload.window_hours) || 8;
  const html = streamsTableHtml(streams, hours);
  boxes.forEach((box) => {
    box.innerHTML = html;
    box.querySelectorAll<HTMLElement>('[data-control]').forEach((btn) => {
      btn.addEventListener('click', () => queueCommand(`${btn.dataset.control} ${btn.dataset.slug}`));
    });
  });

  streams.forEach((s) => { view.lastStates[s.slug] = s.state; });
}

function renderStateSummary() {
  const box = el('state-summary');
  if (!box) return;
  const payload = view.status && view.status.payload;
  const streams = (payload && payload.streams) || [];
  if (!streams.length) {
    box.innerHTML = doodleEmpty(t('noStreams'), 'loop');
    return;
  }
  const total = streams.length;
  const rows = GROUPS.map((state) => {
    const group = streams.filter((s) => s.state === state);
    const updates = group.reduce((a, s) => a + (Number(s.updates_window) || 0), 0);
    const share = group.length / total;
    return `<tr>
      <td><span class="dot" data-state="${state}"></span><span dir="auto">${esc(t(`states.${state}`))}</span></td>
      <td class="num">${numCell(group.length)}</td>
      <td class="num">${numCell(updates)}</td>
      <td class="share"><span class="share-bar"><i style="--v:${share.toFixed(3)}"></i></span></td>
    </tr>`;
  }).join('');
  box.innerHTML = `<table class="tbl states">${tbl(COLS_STATES)}<tbody>${rows}</tbody></table>`;
}

/* ---------- needs you (overview) ---------- */

/* ---------- morning report ---------- */

function clockLabel(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function renderMorning() {
  const payload = view.status && view.status.payload;
  const morning = payload && payload.morning;
  const list = el('morning-list');
  const lede = el('morning-lede');
  const hint = el('morning-hint');
  if (!list || !lede) return;
  const entries = (morning && morning.entries) || [];
  if (hint) {
    hint.textContent =
      morning && morning.from && morning.to
        ? t('morningWindow', { from: clockLabel(morning.from), to: clockLabel(morning.to) })
        : '';
  }
  if (!morning) {
    lede.textContent = '';
    list.innerHTML = `<li class="morning-empty">${doodleEmpty(t('morningEmpty'), 'loop')}</li>`;
    return;
  }
  const done = morning.done ?? entries.length;
  const agents = morning.agents ?? 0;
  lede.textContent = t('morningLede', {
    agents: String(agents),
    n: String(done),
    hours: String(Math.max(1, Math.round(morning.hours ?? 0))),
  });
  if (!entries.length) {
    list.innerHTML = `<li class="morning-empty">${doodleEmpty(t('morningNone'), 'loop')}</li>`;
    return;
  }
  list.innerHTML = entries
    .map((e) => {
      const kind = e.kind || 'report';
      return `<li class="m-item" data-kind="${esc(kind)}">
      <span class="m-time mono">${esc(clockLabel(e.ts))}</span>
      <span class="m-rail" aria-hidden="true"><i></i></span>
      <div class="m-body">
        <div class="m-head">
          <span class="m-who" dir="auto">${esc(e.who)}</span>
          <span class="m-kind" data-kind="${esc(kind)}">${esc(t(`kind.${kind}`))}</span>
        </div>
        <p class="m-text" dir="auto">${esc(e.text)}</p>
      </div>
    </li>`;
    })
    .join('');
}

/* ---------- cost per agent ---------- */

function renderCost() {
  const payload = view.status && view.status.payload;
  const costs = payload && payload.agents;
  const list = el('cost-list');
  const lede = el('cost-lede');
  const hint = el('cost-hint');
  if (!list || !lede) return;
  const items = (costs && costs.items) || [];
  if (!costs || !items.length) {
    if (hint) hint.textContent = '';
    lede.textContent = '';
    list.innerHTML = `<li class="cost-empty">${doodleEmpty(t('costEmpty'), 'loop')}</li>`;
    return;
  }
  const total = costs.total_pct ?? 0;
  const top = items[0];
  if (hint) hint.textContent = t('costTop', { name: top.name, share: String(top.share ?? 0) });
  lede.textContent = t('costLede', { total: String(total), n: String(items.length) });
  list.innerHTML = items
    .map((a) => {
      const share = Math.max(0, Math.min(100, a.share ?? 0));
      const parts = relParts(a.last_active ?? null);
      const ago = parts ? `<b>${parts.n}</b> ${esc(parts.label)}` : '';
      const model = a.model_mode === 'fast' ? t('costModelFast') : a.model_mode ? t('costModelSmart') : '';
      return `<li class="c-item" data-state="${esc(a.state || 'stopped')}">
      <div class="c-top">
        <span class="c-dot" aria-hidden="true"></span>
        <span class="c-name" dir="auto">${esc(a.name)}</span>
        ${model ? `<span class="c-model">${esc(model)}</span>` : ''}
        <span class="c-pct num">${esc(String(a.pct ?? 0))}%</span>
      </div>
      <div class="c-bar"><i style="width:${Math.max(2, share)}%"></i></div>
      <div class="c-meta">${esc(t('costShare', { share: String(Math.round(share)) }))}${ago ? ` · ${esc(t('costLast'))} ${ago}` : ''}</div>
    </li>`;
    })
    .join('');
}

/* ---------- collector feed ---------- */

function renderIngest() {
  const list = el('ingest-list');
  const curl = el('ingest-curl');
  const lede = el('collector-lede');
  const hint = el('collector-hint');
  if (curl) {
    curl.textContent = [
      'curl -X POST ' + location.origin + '/api/ingest \\',
      '  -H "authorization: Bearer $DASH_AGENT_TOKEN" \\',
      '  -H "content-type: application/json" \\',
      '  -d \'{"agent":"Claude Code","line":"Refactored the auth guard"}\'',
    ].join('\n');
  }
  if (lede) lede.textContent = t('collectorLede');
  if (!list) return;
  const events = view.ingest || [];
  if (hint) hint.textContent = events.length ? t('subCollector', { n: events.length }) : '';
  if (!events.length) {
    list.innerHTML = `<li class="ingest-empty">${doodleEmpty(t('collectorEmpty'), 'loop')}</li>`;
    return;
  }
  list.innerHTML = events
    .slice(0, 24)
    .map((e) => {
      const parts = relParts(e.ts);
      const ago = parts ? `<b>${parts.n}</b> ${esc(parts.label)}` : '';
      const cost = e.cost_pct != null ? ` · ${esc(String(e.cost_pct))}%` : '';
      return `<li class="i-item" data-state="${esc(e.state || 'working')}">
      <span class="i-dot" aria-hidden="true"></span>
      <div class="i-body">
        <div class="i-head">
          <span class="i-agent" dir="auto">${esc(e.agent)}</span>
          <span class="i-meta">${ago}${cost}</span>
        </div>
        <p class="i-line" dir="auto">${esc(e.line)}</p>
      </div>
    </li>`;
    })
    .join('');
}

function renderNeeds() {
  const payload = view.status && view.status.payload;
  const streams = (payload && payload.streams) || [];
  const todos = (payload && payload.todos) || [];
  const box = el('needs');
  if (!box) return;

  const items: NeedItem[] = [];
  streams.filter((s) => s.state === 'waiting' && !view.paused[s.slug]).forEach((s) => {
    items.push({ kind: 'stream', title: s.name, href: '#streams', at: s.last_active, state: 'waiting' });
  });
  todos.filter((x) => x.owner === 'user').forEach((x) => {
    items.push({ kind: 'todo', title: x.title, href: '#todos', minutes: x.age_minutes || 0, state: 'waiting' });
  });
  view.commands
    .filter((c) => ['needs_confirmation', 'received', 'running'].includes(c.state))
    .slice(0, 3)
    .forEach((c) => {
      items.push({
        kind: 'command',
        title: c.text,
        href: '#commands',
        at: c.created_at,
        state: c.state === 'needs_confirmation' ? 'waiting' : 'received',
      });
    });

  if (!items.length) {
    box.innerHTML = doodleEmpty(t('emptyNeeds'));
    return;
  }

  box.innerHTML = items.slice(0, 6).map((item) => {
    const parts = item.minutes !== undefined ? partsFromSeconds(item.minutes * 60) : relParts(item.at ?? null);
    const meta = parts ? `<b>${parts.n}</b> ${esc(parts.label)}` : '';
    return `<a class="need" href="${item.href}">
      <span class="dot" data-state="${item.state}"></span>
      <span class="need-title" dir="auto">${esc(item.title)}</span>
      <span class="need-meta">${esc(t(`kind.${item.kind}`))} · ${meta}</span>
    </a>`;
  }).join('');
}

function renderOverviewActivity() {
  const payload = view.status && view.status.payload;
  const items = (payload && payload.activity) || [];
  const box = el('ov-activity');
  if (!box) return;
  if (!items.length) {
    box.innerHTML = doodleEmpty(t('noActivity'), 'loop');
    return;
  }
  box.innerHTML = items.slice(0, 8).map((a) => {
    const parts = relParts(a.ts);
    const meta = parts ? `<b>${parts.n}</b> ${esc(parts.label)}` : '';
    const who = a.who === 'you' ? t('you') : (a.who || '');
    return `<div class="need">
      <span class="dot" data-state="${a.kind === 'user' ? 'received' : 'working'}"></span>
      <span class="need-title" dir="auto">${esc(a.text)}</span>
      <span class="need-meta">${esc(who)} · ${meta}</span>
    </div>`;
  }).join('');
}

/* ---------- todos ---------- */

function renderTodos() {
  const payload = view.status && view.status.payload;
  const todos = (payload && payload.todos) || [];
  const box = el('todos-table');
  const hint = el('todos-hint');
  if (hint) hint.textContent = todos.length ? t('grpCount', { n: todos.length }) : '';
  if (!box) return;
  if (!todos.length) {
    box.innerHTML = doodleEmpty(t('noTodos'));
    return;
  }
  const rows = todos
    .slice()
    .sort((a, b) => (b.age_minutes || 0) - (a.age_minutes || 0))
    .map((todo) => {
      const parts = partsFromSeconds((todo.age_minutes || 0) * 60);
      const owner = todo.owner === 'user' ? t('you') : todo.owner === 'agent' ? t('agentOwner') : (todo.owner || '—');
      return `<tr>
        <td class="num">${numCell(parts.n, parts.label)}</td>
        <td class="clip"><span dir="auto" title="${esc(todo.title)}">${esc(todo.title)}</span></td>
        <td><span class="pill${todo.owner === 'user' ? ' needs_confirmation' : ''}">${esc(owner)}</span></td>
      </tr>`;
    }).join('');
  box.innerHTML = `<table class="tbl todos">${tbl(COLS_TODOS)}
    <tbody>${rows}</tbody>
  </table>`;
}

/* ---------- commands ---------- */

async function queueCommand(text: string): Promise<Command | null> {
  const input = el('command-input') as HTMLTextAreaElement | null;
  const send = el('command-send') as HTMLButtonElement | null;
  if (send) send.disabled = true;
  try {
    const data = await getJson<{ command: Command }>('/api/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (input && input.value.trim() === text) input.value = '';
    view.commands = [data.command, ...view.commands.filter((c) => c.id !== data.command.id)];
    view.signatures.queue = '';
    renderQueue(true);
    renderNavCounts();
    loadCommands();
    return data.command;
  } catch (err) {
    if (input) input.setAttribute('aria-invalid', 'true');
    return null;
  } finally {
    if (send) send.disabled = false;
  }
}

// A real round trip: queue a refresh, let the runner collect and push, and watch
// for a payload whose generated_at is not the one we had when the button was pressed.
async function startRefresh() {
  const since = view.status && view.status.payload ? view.status.payload.generated_at : null;
  const command = await queueCommand('refresh');
  if (!command) return;
  view.refresh = { since: since ?? '', until: Date.now() + 150000, phase: 'waiting', id: command.id };
  view.countdown = 2;
  // the tables that the next payload will replace go back to their loading shape
  view.signatures = {};
  ['streams-table', 'todos-table', 'activity-table', 'needs', 'ov-activity'].forEach((id) => {
    const box = el(id);
    if (box) box.innerHTML = id.endsWith('table') ? skTable(['30%', '50%', '20%'], 3) : skList(3);
  });
  renderFreshness();
}

async function commandAction(id: string, action: string, text?: string): Promise<void> {
  try {
    const data = await getJson<{ command: Command }>(`/api/commands/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // the click confirms this exact text, so a row that changed under it cannot
      // be confirmed by accident
      body: JSON.stringify({ text: text ?? '' }),
    });
    view.commands = view.commands.map((c) => (c.id === data.command.id ? data.command : c));
    view.signatures.queue = '';
    renderQueue(true);
  } catch { /* the poll will catch up */ }
}

function renderQueue(force = false): void {
  const box = el('queue-table');
  if (!box) return;
  const items = view.commands.slice(0, 20);
  const signature = JSON.stringify(items.map((c) => [c.id, c.state, c.text, c.outcome && c.outcome.message])) + getLang();
  if (!force && view.signatures.queue === signature) return;
  view.signatures.queue = signature;

  if (!items.length) {
    box.innerHTML = doodleEmpty(t('queueEmpty'), 'loop');
    return;
  }

  const rows = items.map((c) => {
    const needs = c.state === 'needs_confirmation';
    const outcome = (c.outcome && c.outcome.message) || '';
    return `<tr>
      <td class="clip"><span dir="auto" title="${esc(c.text)}">${esc(c.text)}</span></td>
      <td><span class="pill ${esc(c.state)}"><span class="dot" data-state="${esc(c.state)}"></span>${esc(t(`cmd.${c.state}`) || c.state)}</span></td>
      <td class="num">${relCell(c.created_at)}</td>
      <td class="clip"><span dir="auto" title="${esc(outcome)}">${esc(outcome || (needs ? t('needsConfirm') : '—'))}</span></td>
      <td class="c-act">${needs
        ? `<button class="mini" type="button" data-cmd="${esc(c.id)}" data-act="confirm" data-text="${esc(c.text)}">${esc(t('confirm'))}</button>
           <button class="mini warn" type="button" data-cmd="${esc(c.id)}" data-act="cancel" data-text="${esc(c.text)}">${esc(t('cancel'))}</button>`
        : ''}</td>
    </tr>`;
  }).join('');

  box.innerHTML = `<table class="tbl queue">${tbl(COLS_QUEUE)}
    <tbody>${rows}</tbody>
  </table>`;

  box.querySelectorAll<HTMLElement>('[data-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => commandAction(btn.dataset.cmd ?? '', btn.dataset.act ?? '', btn.dataset.text ?? ''));
  });
}

/* ---------- activity ---------- */

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const same = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();
  const yesterday = new Date(Date.now() - 86400000);
  if (same(d, today)) return t('today');
  if (same(d, yesterday)) return t('yesterday');
  return d.toLocaleDateString(getLang() === 'ar' ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short' });
}

function renderActivityTable() {
  const payload = view.status && view.status.payload;
  const items = (payload && payload.activity) || [];
  const box = el('activity-table');
  const hint = el('activity-hint');
  if (hint) hint.textContent = items.length ? t('grpCount', { n: items.length }) : '';
  if (!box) return;
  if (!items.length) {
    box.innerHTML = doodleEmpty(t('noActivity'), 'loop');
    return;
  }

  const groups: ActivityGroup[] = [];
  items.forEach((a) => {
    const key = dayLabel(a.ts);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(a);
    else groups.push({ key, items: [a] });
  });

  const bodies = groups.map((g) => `<tbody>
    <tr class="grp"><td colspan="3"><div class="grp-inner"><span>${esc(g.key)}</span><span class="grp-count">${g.items.length}</span></div></td></tr>
    ${g.items.map((a) => {
      const who = a.who === 'you' ? t('you') : (a.who || '');
      return `<tr>
        <td class="num">${relCell(a.ts)}</td>
        <td class="clip"><span>${esc(who)}</span></td>
        <td class="clip"><span dir="auto" title="${esc(a.text)}">${esc(a.text)}</span></td>
      </tr>`;
    }).join('')}
  </tbody>`).join('');

  box.innerHTML = `<table class="tbl activity">${tbl(COLS_ACTIVITY)}
    ${bodies}
  </table>`;
}

function renderGithub() {
  const box = el('github-table');
  const hint = el('github-hint');
  const data = view.github;
  if (hint) hint.textContent = data && data.demo ? t('githubDemo') : t('githubHint');
  if (!box) return;
  if (!data || !data.repos || !data.repos.length) {
    box.innerHTML = doodleEmpty(t('noGithub'), 'loop');
    return;
  }

  const rows: string[] = [];
  data.repos.forEach((r) => {
    if (r.error) {
      rows.push(`<tr><td class="strong" colspan="3"><span>${esc(r.repo)}</span> <span class="dash">${esc(r.error)}</span></td></tr>`);
      return;
    }
    const commits = r.commits || [];
    rows.push(`<tr class="grp"><td colspan="3"><div class="grp-inner"><span>${esc(r.repo)}</span><span class="grp-count">${commits.length}</span></div></td></tr>`);
    commits.forEach((c) => {
      rows.push(`<tr>
        <td class="num">${relCell(c.date)}</td>
        <td class="mono"><span class="chip">${esc(c.sha)}</span></td>
        <td class="clip"><span dir="auto" title="${esc(c.message)}">${esc(c.message)}</span></td>
      </tr>`);
    });
  });

  box.innerHTML = `<table class="tbl github">${tbl(COLS_COMMITS)}
    <tbody>${rows.join('')}</tbody>
  </table>`;
}

function renderPrs() {
  const box = el('prs-table');
  const hint = el('prs-hint');
  if (!box) return;
  const data = view.github;
  const repos = data && data.repos ? data.repos.filter((r) => r.prs !== undefined) : [];
  if (!repos.length) {
    box.innerHTML = doodleEmpty(t('noGithub'), 'loop');
    if (hint) hint.textContent = '';
    return;
  }

  const openTotal = repos.reduce((a, r) => a + (Number(r.prs?.open) || 0), 0);
  const mergedTotal = repos.reduce((a, r) => a + (Number(r.prs?.merged) || 0), 0);
  if (hint) hint.textContent = t('prCounts', { open: openTotal, merged: mergedTotal });

  const rows: string[] = [];
  repos.forEach((r) => {
    const prs = r.prs ?? {};
    const items = prs.items ?? [];
    rows.push(`<tr class="grp"><td colspan="3"><div class="grp-inner">
      <span>${esc(r.repo)}</span>
      <span class="grp-count">${esc(t('prCounts', { open: prs.open ?? '—', merged: prs.merged ?? '—' }))}</span>
    </div></td></tr>`);
    if (!items.length) {
      rows.push(`<tr><td colspan="3"><span class="dash">${esc(t('noOpenPrs'))}</span></td></tr>`);
      return;
    }
    items.forEach((pr) => {
      rows.push(`<tr>
        <td class="clip"><span dir="auto" title="${esc(pr.title)}"><span class="chip">#${esc(pr.number)}</span> ${esc(pr.title)}</span></td>
        <td><span class="pill${pr.draft ? ' paused' : ' open'}">${esc(pr.draft ? t('prDraft') : t('prOpen'))}</span></td>
        <td class="num">${relCell(pr.updated_at)}</td>
      </tr>`);
    });
  });

  box.innerHTML = `<table class="tbl prs">${tbl(COLS_PRS)}
    <tbody>${rows.join('')}</tbody>
  </table>`;
}

/* ---------- render ---------- */

function renderNavCounts() {
  const payload = view.status && view.status.payload;
  const counts = (payload && payload.counts) || {};
  const streams = (payload && payload.streams) || [];
  const todos = (payload && payload.todos) || [];
  const pending = view.commands.filter((c) => ['received', 'running', 'needs_confirmation'].includes(c.state)).length;
  setCount('count-overview', counts.waiting ?? '');
  setCount('count-streams', streams.length || '');
  setCount('count-morning', ((payload && payload.morning && payload.morning.entries) || []).length || '');
  setCount('count-cost', ((payload && payload.agents && payload.agents.items) || []).length || '');
  setCount('count-collector', (view.ingest || []).length || '');
  setCount('count-todos', todos.length || '');
  setCount('count-commands', pending || view.commands.length || '');
  setCount('count-activity', ((payload && payload.activity) || []).length || '');
  const cmdItem = document.querySelector('[data-section="commands"]');
  if (cmdItem) cmdItem.classList.toggle('attention', view.commands.some((c) => c.state === 'needs_confirmation'));
  const sub = el('page-sub');
  if (sub) sub.textContent = sectionSub(view.section);
}

function renderAll() {
  renderFreshness();
  renderKpis();
  renderSignal();
  renderUsage();
  renderMorning();
  renderCost();
  renderIngest();
  renderStreams();
  renderStateSummary();
  renderNeeds();
  renderOverviewActivity();
  renderTodos();
  renderQueue(true);
  renderActivityTable();
  renderGithub();
  renderPrs();
  renderNavCounts();
  applyAllSorts();
  if (firstLoad) {
    firstLoad = false;
    document.body.classList.add('ready');
  }
}

/* ---------- wiring ---------- */

document.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('.th-sort');
  const table = btn?.closest('table') as HTMLTableElement | null;
  if (!btn || !table) return;
  const col = Number(btn.getAttribute('data-col'));
  const cur = SORTS.get(table.className);
  const dir: 1 | -1 = cur && cur.col === col && cur.dir === 1 ? -1 : 1;
  SORTS.set(table.className, { col, dir });
  applySort(table);
});

document.querySelectorAll<HTMLElement>('[data-theme-set]').forEach((btn) => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themeSet ?? ''));
});

document.querySelectorAll<HTMLElement>('[data-lang-switch]').forEach((btn) => {
  btn.addEventListener('click', () => {
    setLang(getLang() === 'ar' ? 'en' : 'ar');
    view.signatures = {};
    renderAll();
    showSection(view.section);
  });
});

document.querySelectorAll<HTMLElement>('[data-section]').forEach((a) => {
  a.addEventListener('click', (ev) => {
    ev.preventDefault();
    const name = a.dataset.section ?? '';
    if (location.hash !== `#${name}`) history.pushState(null, '', `#${name}`);
    showSection(name);
  });
});

window.addEventListener('popstate', () => showSection(sectionFromHash()));
window.addEventListener('hashchange', () => showSection(sectionFromHash()));

const refreshBtn = el('refresh-btn');
if (refreshBtn) refreshBtn.addEventListener('click', startRefresh);

// Signing out is a POST with the CSRF token, so nothing on another site can end
// the session with an <img> tag.
const signOutBtn = document.getElementById('signout');
if (signOutBtn) {
  signOutBtn.addEventListener('click', async () => {
    try {
      await fetch('/api/logout', {
        method: 'POST',
        headers: csrfToken ? { 'x-csrf-token': csrfToken } : {},
      });
    } catch { /* the redirect below is what matters */ }
    location.replace('/login');
  });
}

const form = el('command-form');
if (form) {
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const input = el('command-input') as HTMLTextAreaElement | null;
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    input.removeAttribute('aria-invalid');
    queueCommand(text);
  });
}

function tick() {
  if (view.refresh && view.refresh.phase === 'waiting') {
    const cmd = view.commands.find((c) => c.id === view.refresh?.id);
    if (cmd && cmd.state === 'failed') {
      view.refresh = null;
      view.notice = { text: t('refreshNoRunner'), until: Date.now() + 8000 };
      renderFreshness();
      return;
    }
    if (Date.now() > view.refresh.until) {
      view.refresh = null;
      view.notice = { text: t('refreshNoAnswer'), until: Date.now() + 8000 };
      renderFreshness();
      return;
    }
    view.countdown = Math.min(view.countdown, 2);
  }
  view.countdown -= 1;
  const cd = el('countdown');
  if (cd) cd.textContent = String(Math.max(0, view.countdown));
  if (view.countdown <= 0) {
    view.countdown = 30;
    loadStatus();
    const fetched = view.github?.fetched_at ? Date.parse(view.github.fetched_at) : Number.NaN;
    if (!view.github || !Number.isFinite(fetched) || Date.now() - fetched > 120000) loadGithub();
  }
}

export function boot(): void {
  applyTheme(initialTheme(), { persist: false });
  setLang(detectLang());
  showSection(sectionFromHash());
  renderSkeletons();
  renderNavCounts();
  loadStatus();
  loadCommands();
  loadGithub();
  loadIngest();
  setInterval(loadIngest, 15000);
  setInterval(tick, 1000);
  setInterval(loadCommands, 6000);
  setInterval(() => {
    if (view.status) renderFreshness();
  }, 15000);
}

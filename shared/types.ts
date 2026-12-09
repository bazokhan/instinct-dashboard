// The contract between the collector that pushes and the page that renders.
// Both sides import this file: the browser bundle compiles it, and the agent
// scripts type-check against it with JSDoc, so a shape change breaks the build
// instead of the page.

export type StreamState = 'working' | 'waiting' | 'quiet' | 'stopped';

export interface StreamLink {
  label: string;
  url: string;
}

export interface Stream {
  slug: string;
  name: string;
  state: StreamState | string;
  state_label?: string;
  summary?: string | null;
  note?: string | null;
  last_active?: string | null;
  updates_window?: number | null;
  links?: StreamLink[];
}

export interface Todo {
  title: string;
  owner?: string;
  age_minutes?: number;
}

export interface ActivityItem {
  ts: string;
  who?: string;
  text: string;
  kind?: string;
}

export interface TimelineBucket {
  label: string;
  count: number;
}

export interface UsageStream {
  name: string;
  percent_used?: number | null;
  units_used?: number | null;
  units_total?: number | null;
}

export interface Usage {
  /* the shape the heartbeat pushes: used today, what is left, the window it
     closes at, when the number was read, and whether that read is stale */
  percent_used_today?: number | null;
  percent_remaining?: number | null;
  window_ends_at?: string | null;
  read_at?: string | null;
  stale?: boolean | null;
  /* older aliases, kept so a push in the previous shape still reads */
  percent_used?: number | null;
  updated_at?: string | null;
  day_end?: string | null;
  streams?: UsageStream[];
}

export interface MorningEntry {
  ts: string;
  who: string;
  kind?: string;
  text: string;
}

export interface MorningReport {
  /* the night the collector looked at: from the last night start to now */
  from?: string | null;
  to?: string | null;
  hours?: number | null;
  done?: number | null;
  agents?: number | null;
  entries?: MorningEntry[];
}

export interface AgentCost {
  name: string;
  model_mode?: string;
  pct?: number | null;
  share?: number | null;
  last_active?: string | null;
  state?: string;
}

export interface AgentCosts {
  /* today's budget share per agent, most expensive first */
  window?: string;
  total_pct?: number | null;
  items?: AgentCost[];
}

export interface IngestEvent {
  ts: string;
  agent: string;
  line: string;
  state?: string;
  cost_pct?: number | null;
}

export interface IngestResponse {
  events: IngestEvent[];
}

export interface Counts {
  streams?: number;
  working?: number;
  waiting?: number;
  open_todos?: number;
  updates?: number;
}

export interface StatusPayload {
  generated_at: string;
  window_hours?: number;
  counts?: Counts;
  streams?: Stream[];
  todos?: Todo[];
  activity?: ActivityItem[];
  timeline?: TimelineBucket[];
  morning?: MorningReport;
  agents?: AgentCosts;
  usage?: Usage;
}

export interface StatusResponse {
  payload: StatusPayload | null;
  age_seconds?: number | null;
  received_at?: string | null;
  stale?: boolean;
  paused?: Record<string, boolean>;
  /* per-session CSRF token, handed to the page with each status read */
  csrf?: string | null;
}

export type CommandState =
  | 'received'
  | 'running'
  | 'needs_confirmation'
  | 'done'
  | 'failed'
  | 'canceled';

export interface CommandOutcome {
  message?: string;
}

export interface Command {
  id: string;
  text: string;
  state: CommandState | string;
  created_at: string;
  outcome?: CommandOutcome | null;
}

export interface CommandsResponse {
  commands: Command[];
  paused?: Record<string, boolean>;
}

export interface PrItem {
  number: number;
  title: string;
  draft?: boolean;
  updated_at?: string | null;
}

export interface RepoPrs {
  open?: number;
  merged?: number;
  items?: PrItem[];
}

export interface Commit {
  sha: string;
  message: string;
  date?: string | null;
}

export interface RepoInfo {
  repo: string;
  error?: string;
  commits?: Commit[];
  prs?: RepoPrs;
}

export interface GithubData {
  repos: RepoInfo[];
}

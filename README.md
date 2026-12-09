# Instinct Dashboard

A small, self-hosted page that answers one question: **what is the agent doing right now, and where does each piece of work stand?**

It is a status board, not a log viewer. One screen shows the streams of work in flight, what each one is waiting on, the open task list, recent activity, how fresh all of it is, and a command box whose results you can watch land.

## Screenshots

Every image below is the page running on the demo payload that ships in `demo/` (`DEMO=1 npm start`), not on anyone's live data.

**Desktop, 1440 wide**

| Overview | Work streams |
| --- | --- |
| ![Overview in English](docs/shot-1440-en-overview.png) | ![Work streams in English](docs/shot-1440-en-streams.png) |
| ![Overview in Arabic](docs/shot-1440-ar-overview.png) | ![Work streams in Arabic](docs/shot-1440-ar-streams.png) |

| Activity, English | Activity, Arabic |
| --- | --- |
| ![Activity in English](docs/shot-1440-en-activity.png) | ![Activity in Arabic](docs/shot-1440-ar-activity.png) |

| Morning report, English | Morning report, Arabic |
| --- | --- |
| ![Morning report in English](docs/shot-1440-en-morning.png) | ![Morning report in Arabic](docs/shot-1440-ar-morning.png) |

| Cost per agent, English | Cost per agent, Arabic |
| --- | --- |
| ![Cost per agent in English](docs/shot-1440-en-cost.png) | ![Cost per agent in Arabic](docs/shot-1440-ar-cost.png) |

| Collector, English | Collector, Arabic |
| --- | --- |
| ![Collector in English](docs/shot-1440-en-collector.png) | ![Collector in Arabic](docs/shot-1440-ar-collector.png) |

| Commands, English | Commands, Arabic |
| --- | --- |
| ![Commands in English](docs/shot-1440-en-commands.png) | ![Commands in Arabic](docs/shot-1440-ar-commands.png) |

| Login, English | Login, Arabic |
| --- | --- |
| ![Login page in English](docs/shot-1440-en-login.png) | ![Login page in Arabic](docs/shot-1440-ar-login.png) |

**Phone, 390 wide**

| Overview, English | Overview, Arabic | Work streams, English | Todos, Arabic |
| --- | --- | --- | --- |
| ![Overview on a phone in English](docs/shot-390-en-overview.png) | ![Overview on a phone in Arabic](docs/shot-390-ar-overview.png) | ![Work streams on a phone in English](docs/shot-390-en-streams.png) | ![Todos on a phone in Arabic](docs/shot-390-ar-todos.png) |

## What it shows

- **Freshness, permanently.** The header carries the age of the last payload. Past 20 minutes it turns amber, past an hour red, and a banner states that what is below is the last known state rather than the current one. If the push stops, the page says so instead of showing a cheerful stale screen.
- **Work signal.** An hourly curve of how much moved in the window, so a burst or a gap is visible at a glance.
- **A sidebar, not one long page.** Eight sections, each with its own space: overview, morning, work streams, todos, commands, activity, cost, collector. The current one lives in the URL (`#streams`), so a link opens straight to it.
- **Cost per agent.** Today's budget share per agent, most expensive first, with the percentage each one is actually using, the share of the total it takes, its model and when it last moved. The total sits in the header, so "who is eating the budget" is one glance rather than a spreadsheet.
- **Morning report.** One timeline of everything the agents reported between the last night start (22:00 by default) and now, newest at the bottom: time, who, what kind of move it was, and the line itself. It answers "what happened while I slept" on one screen instead of in a feed you have to reconstruct.
- **Counters.** Working now, waiting on you, open todos, updates in the window, each with the ratio it is drawn from.
- **Work streams as a table, grouped by state.** The same fields in the same place on every row: stream, the last line the agent reported, when it last moved, updates in the window, up to two links, pause control. Numbers sit in their own aligned columns so a column can be scanned.
- **Usage.** Percent of today's budget used and left, hours left in the day, and a per-stream breakdown. It carries its own timestamp, so a stale figure is labelled stale instead of shown as current.
- **Pull requests.** Open and merged counts plus the open list, read live from the GitHub API, never baked into the pushed payload.
- **Commands.** A box to type an instruction, and a queue that shows each one move through received, running, done or failed, with the outcome in the page. See [Commands](#commands).
- **Open todos and recent activity.** Titles and ages; a merged feed of the agent's updates and your own messages, newest first.
- **GitHub, live.** Recent commits and open PR counts, read from the GitHub API on each load (60s cache), so repo activity stays current even if the push layer goes quiet.
- **Arabic and English.** Both ship in the page with a switch in the header. Direction, layout, plural rules and relative times follow the language; `?lang=ar` or `?lang=en` pins one per link.
- **Motion that means something.** Panels rise once, the curve draws in, a stream flashes when its state changes, new commands slide in. Numbers never count up: a figure changes in one step so it is never unreadable while it updates. Everything switches off under `prefers-reduced-motion`.

Empty layers say "no data". Nothing is filled in with a placeholder.

## How the data stays honest

Two layers, never blended:

1. **Pushed state.** Something you write (a script, a cron job, an agent) builds a JSON payload and `POST`s it to `/api/status` with a bearer token. Every payload carries `generated_at`. The page keeps showing that age forever, so a stalled producer is visible rather than invisible.
2. **Live repo activity.** `GET /api/github` asks GitHub directly for the repos in `DASH_REPOS`.

The server keeps the last payload and the command queue on disk, so a restart does not blank the page or lose a queued instruction. A command that was mid-flight when the server restarted is marked failed with "interrupted by a restart" rather than left hanging.

## Quick start

One command starts it, one sentence connects an agent to it.

```bash
npx --yes github:IMohy/instinct-dashboard
```

First boot generates the login password and the session secret, stores them in
`~/.instinct-dashboard/state.json` (mode 600), mints one scoped agent token for
the first agent (shown once), and prints what to paste to an agent. Open the URL
it prints and sign in.

Then tell your agent, in your own words:

> Connect to my Instinct Dashboard. Clone https://github.com/IMohy/instinct-dashboard
> and read SETUP.md. Ask me for the agent token and wait for me to paste it, then
> push status every ten minutes and drain the command queue on the same tick.
> Ask me before anything that changes data or reaches another person.

`connect --json` prints the URL and no credential: the token comes from you.
`token add --name <agent> [--scopes push,commands] [--days 30]` mints one and
prints it once, `token list` shows what exists, `token revoke <id>` stops one. A
token with only `push` can post status and nothing else. The login password is
yours alone and the agent never needs it. [`SETUP.md`](SETUP.md) is the whole
agent-side flow.

Docker, same thing with the state on a volume:

```bash
docker build -t instinct-dashboard . && docker run -p 3000:3000 -v dash:/data instinct-dashboard
```

The image ships the front end already built: run `npm run build` before `docker build`, because the image itself installs nothing and has no build stage. State lives on the mounted volume at /data (DATA_DIR), so a redeploy keeps the last payload.

The password and tokens are printed on first boot, so read them with
`docker logs <container>`.

From a clone, without npx:

```bash
git clone https://github.com/IMohy/instinct-dashboard.git && cd instinct-dashboard
node bin/cli.js
```

**Handing this to an agent?** Give it [`SETUP.md`](SETUP.md): one command to push
status, the payload schema, and what not to send. No configuration, no dashboard
of settings.

No runtime dependencies. Node 20 or newer (it uses `fetch` and
`AbortSignal.timeout`). The front end is built for you when the package
installs, so there is nothing to do by hand; after you change anything in
`src/`, rebuild it with `npm run build`. Want the interface before connecting
anything?

```bash
DEMO=1 PORT=3000 node server.js
```

## Commands

The command box is a small queue, not a remote shell. Every command is recorded, claimed once, and its outcome written back to the page.

```
you type  ->  POST /api/commands        state: received (or needs_confirmation)
runner    ->  POST /api/commands/next    atomically claims it  ->  running
runner    ->  POST /api/commands/<id>/result                    ->  done | failed | routed | refused
```

| state | meaning |
| --- | --- |
| `needs_confirmation` | the text matched a destructive verb (delete, cancel, send, deploy, spend, ...); it cannot be claimed until you press Confirm in the page |
| `received` | queued, waiting for a runner |
| `running` | claimed by a runner; it can never be claimed again |
| `done` | executed, with the outcome shown |
| `failed` | the runner could not do it, with the reason shown |
| `routed` | handed to the agent through your own message channel |
| `refused` | the runner declined it |
| `canceled` | you canceled it before a runner picked it up |

Two properties matter more than the rest:

- **Never executed twice.** Only a `received` command can be claimed, and the claim is a single atomic state change on the server, so two runners racing cannot both take it.
- **Nothing destructive runs on one click.** Anything that could delete work, spend money, or reach another person stops at `needs_confirmation` until you confirm the exact text you typed.

### The runner

`agent/run_commands.mjs` drains the queue:

```bash
DASH_URL=https://your-host.example DASH_AGENT_TOKEN=... node agent/run_commands.mjs
```

One pass by default, so cron, a systemd timer or whatever already ticks in your setup can own it. `LOOP=1` keeps it running.

It only does things that cannot destroy work:

- `pause <stream>` / `resume <stream>`: the stream is marked paused in the page and its card is dimmed
- `refresh`: drops the server's GitHub cache so the live panel re-reads; with `REFRESH_CMD` set it also runs your collector and pushes a fresh payload

Everything else is routed, never executed by the runner. `ROUTE_CMD` receives the command text on stdin, so point it at whatever delivers messages for you:

```bash
ROUTE_CMD='tee -a ~/dashboard-inbox.log'
ROUTE_CMD='tools agent_message send --to "$AGENT_ID" --message-stdin'
```

If `ROUTE_CMD` is unset, the command is marked failed and printed to the runner log, so nothing is silently swallowed.

### Command endpoints

| endpoint | auth | does |
| --- | --- | --- |
| `POST /api/commands` | session | queue a command (`{"text": "..."}`, max 400 chars, 10 per minute) |
| `GET /api/commands` | session | queue, newest first, plus the paused set |
| `POST /api/commands/<id>/confirm` | session | release a `needs_confirmation` command |
| `POST /api/commands/<id>/cancel` | session | cancel before a runner claims it |
| `POST /api/commands/next` | runner token | claim the oldest `received` command, or `{command: null}` |
| `POST /api/commands/<id>/result` | runner token | write the outcome back |
| `POST /api/streams/<slug>/pause` `.../resume` | runner token | mark a known stream paused |
| `POST /api/refresh` | runner token | drop the GitHub cache |

## Access

Every route and every API needs a session, except:

- `POST /api/status`, `POST /api/ingest` and `GET /api/state`, which take an agent token with the `push` scope
- the queue endpoints, which take a token with the `commands` scope
- `/healthz`, which returns `{"ok":true}`
- `/login` and the static assets it needs

A command is never an unauthenticated write: the intake, confirm and cancel endpoints sit behind the session plus a per-session CSRF token, and a non-GET request carrying another origin is refused outright. The claim and result endpoints sit behind an agent token the browser never sees, and confirming a held command echoes its exact text back, so a row that changed under the click cannot be confirmed by accident.

A session is a random id the server keeps in `sessions.json` (mode 600), sent as an `HttpOnly`, `SameSite=Lax` cookie, `__Host-` prefixed and `Secure` over HTTPS, with a 12 hour sliding expiry. Sign-out is a POST that deletes the record, so a copied cookie stops working. The password is checked against a scrypt hash, never stored in the clear; six failed attempts from one address lock that address out for 15 minutes.

Every response carries a CSP (`script-src 'self'`, `frame-ancestors 'none'`), `nosniff`, `no-referrer`, `X-Frame-Options: DENY`, and HSTS over HTTPS. The page's scripts are files rather than inline blocks, so the CSP needs no inline exception.

Agent tokens live in `tokens.json` beside the state file, stored as SHA-256 hashes with scopes and an expiry. `token add` mints one, `token list` shows them, `token revoke <id>` stops one without touching the rest.

`DEMO=1` serves the example payload with no login, on loopback only. Serving it on a public host also takes `DEMO_PUBLIC=1`, and the boot log says which of the two is in force.

## Privacy: what a payload should and should not carry

This is a board that shows work in progress, so it belongs behind a login and it should carry conclusions rather than raw material. The bundled collector is strict about this, and anything you write yourself should follow the same rules:

- stream names describe the **work**, never the agent, session or person;
- one plain line per stream, not a report body;
- no URLs inside text; links travel as separate allow-listed entries, at most two per stream;
- no tokens, vault links, message ids, agent ids, project/deployment ids, file paths, or long opaque strings.

The page never renders raw report bodies. If you build your own producer, treat redaction as its job: the dashboard will display whatever you send it.

## The collector: one curl, one line

A full payload is not the only way in. Any tool that can run a command can post a single line to `POST /api/ingest` with the same agent token, and it appears in the **Collector** section within 15 seconds.

```bash
curl -X POST https://your-host.example/api/ingest \
  -H "authorization: Bearer $DASH_AGENT_TOKEN" \
  -H "content-type: application/json" \
  -d '{"agent":"Claude Code","line":"Refactored the auth guard, tests green"}'
```

Fields: `agent` and `line` are required; `state` (`working`/`waiting`/`quiet`/`stopped`), `ts` and `cost_pct` are optional. 200 lines are kept, newest first. A status push and the collector do not interfere. [`docs/collector.md`](docs/collector.md) has the field table, the limits and a hook example.

## Pushing state

```bash
curl -X POST https://your-host.example/api/status \
  -H "authorization: Bearer $DASH_AGENT_TOKEN" \
  -H "content-type: application/json" \
  --data @status.json
```

Any cadence works. Ten minutes is a good default for a human watching: fast enough to feel live, slow enough not to be noise. The page polls `/api/status` every 30 seconds.

### Payload

Only `generated_at` is required. Every other field is optional, and missing pieces render as empty states.

```jsonc
{
  "generated_at": "2026-01-01T09:00:00Z",   // required, ISO 8601
  "window_hours": 8,                          // how far back counts and the curve reach
  "counts": { "working": 2, "waiting": 1, "streams": 4, "open_todos": 3, "updates": 23 },
  "streams": [
    {
      "slug": "billing-api",                  // stable id, used to spot state changes and to pause
      "name": "Billing API",                  // short, human, about the work (not the agent)
      "state": "working",                     // working | waiting | quiet | stopped
      "last_active": "2026-01-01T08:52:00Z",
      "summary": "Migration runs clean on staging, now wiring the refund endpoint.",
      "links": [{ "label": "acme/billing", "url": "https://github.com/acme/billing" }],
      "updates_window": 4
    }
  ],
  "todos": [{ "title": "Add refund tests", "age_minutes": 9, "owner": "agent" }],
  "activity": [
    { "ts": "2026-01-01T08:57:00Z", "kind": "agent", "who": "Billing API", "text": "Pushed the refund endpoint." },
    { "ts": "2026-01-01T08:54:00Z", "kind": "user", "who": "you", "text": "match the new brand" }
  ],
  "timeline": [{ "label": "08:00", "count": 6 }],
  "morning": {
    "from": "2025-12-31T22:00:00Z",        // the night window the collector looked at
    "to": "2026-01-01T09:00:00Z",
    "hours": 11,
    "done": 12,                            // lines in the window
    "agents": 4,                           // distinct agents that reported
    "entries": [
      { "ts": "2025-12-31T22:14:00Z", "who": "Billing API", "kind": "fix", "text": "Webhook retries no longer double-post a charge" }
    ]                                       // kind: fix | merge | deploy | test | doc | report
  },
  "agents": {
    "window": "today",
    "total_pct": 62,                        // percent of the day's budget used, all agents
    "items": [
      {
        "name": "Billing API",
        "model_mode": "smart",              // free text, shown as a chip
        "pct": 24.8,                        // this agent's own percent of the budget
        "share": 40,                        // its share of the total spend
        "last_active": "2026-01-01T08:57:00Z",
        "state": "working"                  // working | quiet | stopped
      }
    ]
  }
}
```

`summary` and `activity[].text` are written by whoever produces the payload, so they appear in whatever language that producer writes. Everything else (states, relative times, labels, direction) is translated by the page.

See `demo/status.example.json` for a complete example.

## The bundled collector (optional)

`agent/collect_status.py` builds a payload from Instinct's own record: recorded agent transcripts, the task list and the open todos. It is specific to Instinct and needs the `tools` CLI on the machine that runs it. If you are not running Instinct, skip this directory and push your own JSON.

```bash
export DASH_STREAMS_FILE=config/streams.example.json   # map task names to stream names
export DASH_WINDOW_HOURS=8
python3 agent/collect_status.py                        # writes /tmp/status.json
DASH_URL=https://your-host.example DASH_AGENT_TOKEN=... node agent/push_status.mjs /tmp/status.json
```

| var | meaning |
| --- | --- |
| `DASH_STREAMS_FILE` / `DASH_STREAMS_JSON` | `[{"match":["billing"],"slug":"billing","name":"Billing API"}]`; first match wins, unmatched tasks keep their own name |
| `DASH_PARENT_AGENT` | agent id whose transcript holds the activity feed; auto-detected from the main agent when unset |
| `DASH_SELF_AGENT` | the collector's own agent id, so its own reports are counted |
| `DASH_WINDOW_HOURS` | default 8 |
| `DASH_NIGHT_START_HOUR` | hour the morning report starts from, default `22` (local); the window is capped at 14 hours |
| `DASH_UTC_OFFSET` | hours offset used for the hourly curve labels, default 0 |
| `DASH_LINK_HOSTS` | comma-separated host allow-list for links, default `github.com,files.instinct.com` |
| `OUT_PATH` | default `/tmp/status.json` |

## Env

| var | meaning |
| --- | --- |
| `PORT` | listen port, default 3000 |
| `DASH_AGENT_TOKEN` | legacy single bearer token for both directions, with no scope and no expiry; prefer `token add`, which writes scoped tokens to `$DATA_DIR/tokens.json` (`DASH_PUSH_TOKEN` / `DASH_RUNNER_TOKEN` are still read for older deployments) |
| `DASH_PASS_HASH` | `scrypt:N:r:p:salt_b64:hash_b64` for the login password; empty disables login |
| `DASH_SESSION_SECRET` | HMAC key for session cookies |
| `DASH_REPOS` | comma-separated `owner/repo` for the live GitHub panel |
| `GITHUB_TOKEN` | optional; only needed to read private repos |
| `DATA_DIR` | where the last payload and the queue are kept, default `./data` |
| `DEMO` | `1` serves the example payload with no login, answering on loopback only |
| `DEMO_PUBLIC` | `1` lets demo mode answer on any host; needs `DEMO=1` and is for a machine nobody else can reach |

Generate the secrets:

```bash
node -e "const c=require('crypto');const s=c.randomBytes(16);
const h=c.scryptSync(process.argv[1],s,64,{N:16384,r:8,p:1});
console.log(['scrypt',16384,8,1,s.toString('base64'),h.toString('base64')].join(':'))" 'your password'

node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # session secret
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"   # agent token
```

## Layout and themes

The shell is a fixed sidebar plus five sections. Inside, every surface is a card
with the same anatomy: a numbered mono label, a serif heading, then a dense block
of aligned fields. Tabular numbers, one unit per column, the same field in the
same place on every row.

A theme is a **palette and nothing else**: surfaces, ink, accent, borders and the
tint of the paper grain. Layout, typography, spacing and motion are shared and
identical in every theme. Three ship:

| theme | character |
| --- | --- |
| `retro` (default) | warm cream paper, near-black ink, terracotta accent, sand and olive secondaries |
| `graphite` | near-black surfaces, amber accent, cool corner glow |
| `spruce` | dark green-black surfaces, mint accent, bone text |

The switcher sits in the sidebar, the choice is remembered per browser, and
`?theme=graphite` pins one in a link. Every token lives in
[`src/themes.css`](src/themes.css): the shared type, shape and motion block
at the top, then one small block per palette. To add a theme, copy a palette
block, change the colours, add the name to `THEMES` in `src/app.ts` and a
label to `src/i18n.ts`.

Motion is transform and opacity only, with expo easing, and it stops under
`prefers-reduced-motion`. On small screens the decorative motion is dropped
rather than shrunk, and in-flight animation is cancelled when you switch section.

## Files

```
server.js                 zero-dependency Node server: gate, static assets, push API, command queue, GitHub panel
index.html                the shell: sidebar, five sections, cards (the Vite entry)
public/login.html         the gate, served as-is
src/main.ts               boot: language, theme, mount
src/app.ts                fetch, render, poll, animate
src/i18n.ts               Arabic and English dictionaries, plural rules, direction
src/styles.css            layout and components; not one colour of its own
src/themes.css            every colour, type, shape and motion token, one block per palette
shared/types.ts           the payload types the page and the server share
vite.config.ts            builds the page into dist/, which the server serves
bin/cli.js                zero-config entry: generates secrets, prints the connect command
SETUP.md                  one paragraph to paste to an agent, then the flow it follows
scripts/deploy-openship.mjs  one-command deploy to an OpenShip instance
Dockerfile                node:20-alpine, state on a volume
agent/collect_status.py   builds a payload from Instinct's record
agent/push_status.mjs     posts a payload to /api/status
agent/run_commands.mjs    drains the command queue
demo/status.example.json  a full example payload
demo/github.example.json  example repo panel data
config/streams.example.json
```

To work on the page itself, `npm install` once, then `npm run dev` for the Vite
dev server on http://localhost:5173, which proxies `/api` and `/login` to the
Node server on 3000. `npm run build` writes `dist/`, which is what the server
serves.

## Deploying

Any host that runs Node 20 works: a VM, a container, a PaaS. Put it behind TLS
(the session cookie is marked `Secure` when the proxy sends
`x-forwarded-proto: https`) and let the app generate its own secrets on first
boot, or set them in the environment.

Docker:

```bash
docker build -t instinct-dashboard . && docker run -d --restart unless-stopped \
  -p 3000:3000 -v dash:/data --name dashboard instinct-dashboard
```

Your own OpenShip instance, one command:

```bash
OPENSHIP_URL=https://ops.example.com OPENSHIP_TOKEN=... \
OPENSHIP_PROJECT=proj_xxxx OPENSHIP_DOMAIN=dashboard.example.com \
node scripts/deploy-openship.mjs
```

It opens an upload session, ships this folder, starts a build bound to that
domain on port 3000, and follows the build to its end. Set the four secrets as
project environment variables first if you want to keep the generated ones from
the container.

The stored payload and command queue live in `DATA_DIR` (the state directory by
default). On an ephemeral filesystem the page falls back to "no data yet" after a
restart until the next push, which is the honest thing to show.

Single instance only: state is in-process.

## Licence

MIT. See [LICENSE](LICENSE).

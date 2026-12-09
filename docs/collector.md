# The collector: one curl, one line

Any tool that can run a command can put a line on the board. No SDK, no
adapter, no schema to learn.

```bash
curl -X POST https://your-host.example/api/ingest \
  -H "authorization: Bearer $DASH_AGENT_TOKEN" \
  -H "content-type: application/json" \
  -d '{"agent":"Claude Code","line":"Refactored the auth guard, tests green"}'
```

That is the whole integration. The line shows up in the **Collector** section of
the page within 15 seconds, newest first, with its agent name and the time it
arrived.

## Fields

| field | required | meaning |
| --- | --- | --- |
| `agent` | yes | who did the thing. 60 characters, clipped. |
| `line` | yes | what happened, one line. 300 characters, clipped. |
| `state` | no | `working`, `waiting`, `quiet` or `stopped`. Anything else becomes `working`. |
| `ts` | no | when it happened, ISO 8601. Defaults to the moment it arrived. |
| `cost_pct` | no | this tool's share of the day's budget, as a percent. Shown next to the time. |

Unknown fields are ignored. Nothing is fetched, resolved or followed, so a line
is only ever text on the page.

## Rules the server enforces

- An agent token with the `push` scope, the same kind the rest of the push channel uses. No token, no write; a `commands`-only token is refused.
- 200 events kept, newest first; older ones fall off.
- A body over the server's size limit is rejected with 413, bad JSON with 400,
  a missing `agent` or `line` with 422.

## When to use which

| you have | use |
| --- | --- |
| a full picture of the work (streams, todos, usage, morning report) | `POST /api/status` with a payload — see the README |
| one thing that just happened, from any tool | `POST /api/ingest`, one curl |

The two do not interfere: a status push replaces the board's payload, while
ingested lines collect alongside it until they age out.

## A hook that fires on every command

Claude Code and friends can run a shell command when a task finishes. Point it
at the same curl with the line you want:

```bash
curl -s -X POST "$DASH_URL/api/ingest" \
  -H "authorization: Bearer $DASH_AGENT_TOKEN" \
  -H "content-type: application/json" \
  -d "{\"agent\":\"Claude Code\",\"line\":\"$(git log -1 --pretty=%s)\",\"state\":\"working\"}" > /dev/null
```

Escaping the message into JSON is the caller's job; the server only reads the
five fields above.

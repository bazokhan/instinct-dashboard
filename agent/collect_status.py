#!/usr/bin/env python3
"""Build a status payload for the Instinct Dashboard from Instinct's own record.

Everything here comes from recorded events, task rows and todo rows; nothing is
invented, and nothing private leaves the script:

  * work names come from a config file you supply (or the task's own name)
  * each stream carries a one-line summary, its state, its age and its counts
  * report bodies, vault links, file paths, agent ids, message ids and tokens
    are stripped before anything is written out
  * links travel only on an allow-list of hosts

Config (all optional, environment):
  DASH_STREAMS_FILE / DASH_STREAMS_JSON  [{"match":["portfolio"],"slug":"portfolio","name":"Portfolio"}]
  DASH_PARENT_AGENT                      agent id whose transcript holds the feed (auto-detected if unset)
  DASH_SELF_AGENT                        this agent's own id, so its reports are attributed
  DASH_WINDOW_HOURS                      default 8
  OUT_PATH                               default /tmp/status.json
"""

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone

OUT_PATH = os.environ.get("OUT_PATH", "/tmp/status.json")
WINDOW_HOURS = int(os.environ.get("DASH_WINDOW_HOURS", os.environ.get("WINDOW_HOURS", "8")))
MAX_STREAMS = 8
MAX_ACTIVITY = 12
MAX_MORNING = 40
MAX_AGENTS = 12
NIGHT_START_HOUR = int(os.environ.get("DASH_NIGHT_START_HOUR", "22"))
SUMMARY_CHARS = 120
UTC_OFFSET = float(os.environ.get("DASH_UTC_OFFSET", "0"))
TZ = timezone(timedelta(hours=UTC_OFFSET))

ALLOWED_LINK_HOSTS = {
    h.strip().lower()
    for h in os.environ.get(
        "DASH_LINK_HOSTS", "github.com,www.github.com,files.instinct.com"
    ).split(",")
    if h.strip()
}

# A stream is waiting only when its report says so, and only in the line the page
# shows. Testing the whole body turned prose into state: "nothing was stopped"
# and "unblocked the deploy" both matched, and the working counter read zero.
WAITING_RE = re.compile(
    r"^(waiting (on|for)\b|blocked (by|on)\b|blocked:|pending approval|awaiting\b|"
    r"needs? (his|your|their) (decision|ok|approval)|can'?t proceed|cannot proceed)",
    re.IGNORECASE,
)

SCRUB = [
    (re.compile(r"https?://\S+"), ""),
    (re.compile(r"\bapp\.instinct\.com\S*"), ""),
    (re.compile(r"\bwamid\.[A-Za-z0-9+/=_-]+"), ""),
    (re.compile(r"\bagent-[A-Z0-9]{16,}\b"), ""),
    (re.compile(r"\b(?:opsh_pat|ghp|gho|sk|xox[baprs])_[A-Za-z0-9_\-]+"), ""),
    (re.compile(r"\b(?:proj|dep|dom|env|org|request|todo)_[A-Za-z0-9\-]{8,}\b"), ""),
    (re.compile(r"(?:/home/|/tmp/|/downloads/|/var/|/root/|~/)\S*"), ""),
    (re.compile(r"\b[0-9a-f]{24,}\b"), ""),
    (re.compile(r"\b[A-Za-z0-9_\-]{32,}\b"), ""),
    (re.compile(r"[\u200b-\u200f\u202a-\u202e]"), ""),
]


def tools_json(args):
    proc = subprocess.run(["tools"] + args, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError("tools %s failed: %s" % (" ".join(args), proc.stderr.strip()[:400]))
    return json.loads(proc.stdout)


def sql(query):
    return tools_json(["observations", "sql", "--query", query, "--json"]).get("rows", [])


def q(value):
    return "'" + str(value).replace("'", "''") + "'"


def parse_ts(value):
    if not value:
        return None
    txt = str(value).strip().replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(txt)
    except ValueError:
        pass
    for fmt in ("%A, %B %d, %Y, %I:%M:%S %p %Z", "%Y-%m-%dT%H:%M:%S%z"):
        try:
            return datetime.strptime(txt, fmt)
        except ValueError:
            continue
    return None


def to_iso(dt):
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def minutes_since(iso):
    dt = parse_ts(iso)
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ)
    return max(0.0, (datetime.now(timezone.utc) - dt.astimezone(timezone.utc)).total_seconds() / 60)


def extract_message(command):
    if not command:
        return ""
    m = re.search(r"<<'?EOF'?\s*\n(.*?)\nEOF", command, re.DOTALL)
    if m:
        return m.group(1)
    m = re.search(r'--message\s+"((?:[^"\\]|\\.)*)"', command, re.DOTALL)
    if m:
        return m.group(1).encode().decode("unicode_escape", "ignore")
    return ""


def tool_command(text):
    if "Arguments:" not in text:
        return ""
    tail = text.split("Arguments:", 1)[1]
    start = tail.find("{")
    end = tail.rfind("}")
    if start < 0 or end < 0:
        return ""
    try:
        args = json.loads(tail[start : end + 1])
    except Exception:
        return ""
    return args.get("command", "") or ""


KIND_RULES = [
    ("deploy", re.compile(r"\b(deploy\w*|shipped|is live|released)\b", re.IGNORECASE)),
    ("merge", re.compile(r"\b(merged|merge|PR #\d+|pull request)\b", re.IGNORECASE)),
    ("fix", re.compile(r"\b(fix\w*|solved|patched|closed|done)\b", re.IGNORECASE)),
    ("test", re.compile(r"\b(test\w*|QA|verified|pass(?:ed)?|fail(?:ed)?)\b", re.IGNORECASE)),
    ("doc", re.compile(r"\b(docs?|README|documentation|screenshots?)\b", re.IGNORECASE)),
]


def classify_line(text):
    for kind, pattern in KIND_RULES:
        if pattern.search(text or ""):
            return kind
    return "report"


def night_window(now):
    """From the last time the night started (default 22:00 local) until now."""
    start = now.replace(hour=NIGHT_START_HOUR, minute=0, second=0, microsecond=0)
    if start > now:
        start -= timedelta(days=1)
    if (now - start) > timedelta(hours=14):
        start = now - timedelta(hours=14)
    return start, now


def scrub(text):
    out = text or ""
    for pattern, repl in SCRUB:
        out = pattern.sub(repl, out)
    out = re.sub(r"\(\s*\)", "", out)
    out = re.sub(r"[ \t]{2,}", " ", out)
    return out


def safe_links(text, limit=2):
    out = []
    for url in re.findall(r"https?://[^\s)\]\"'،]+", text or ""):
        url = url.rstrip(".,;:")
        host = re.sub(r"^https?://", "", url).split("/")[0].lower()
        if host not in ALLOWED_LINK_HOSTS:
            continue
        if any(url == item["url"] for item in out):
            continue
        label = host
        m = re.search(r"github\.com/([^/]+/[^/]+)(?:/pull/(\d+))?", url)
        if m:
            label = ("PR #%s" % m.group(2)) if m.group(2) else m.group(1)
        out.append({"label": label, "url": url})
        if len(out) >= limit:
            break
    return out


def load_streams_config():
    raw = os.environ.get("DASH_STREAMS_JSON")
    path = os.environ.get("DASH_STREAMS_FILE")
    if not raw and path and os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as fh:
                raw = fh.read()
        except OSError:
            raw = None
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except ValueError:
        return []
    rules = []
    for entry in data if isinstance(data, list) else []:
        match = [str(k).lower() for k in entry.get("match", [])]
        slug = str(entry.get("slug") or "stream")
        name = str(entry.get("name") or slug)
        if match:
            rules.append((tuple(match), slug, name))
    return rules


def stream_identity(name, rules):
    haystack = (name or "").lower()
    for keys, slug, label in rules:
        if any(k in haystack for k in keys):
            return slug, label
    slug = re.sub(r"[^a-z0-9]+", "-", haystack).strip("-")[:40] or "stream"
    return slug, (name or "stream")


def state_for(report, last_active_min):
    first_line = (report or "").strip().split("\n")[0].strip()
    if first_line and WAITING_RE.match(first_line):
        return "waiting", "waiting for a decision"
    if last_active_min is not None and last_active_min <= 12:
        return "working", "working now"
    if last_active_min is not None and last_active_min <= 60:
        return "quiet", "quiet for %d min" % int(last_active_min)
    return "quiet", "stopped"


def usage_from_tasks(tasks, rules):
    """Percent of the day's budget used, from the same task rows the streams use.

    tasks list --with-cost reports cost_today_pct as a fraction of the daily
    budget, so 0.08 means 8 percent. Returns None when nothing was spent, and the
    page then shows its empty state instead of a made-up zero.
    """
    total = 0.0
    rows = []
    for task in tasks:
        share = float(task.get("cost_today_pct") or 0)
        if share <= 0:
            continue
        total += share
        _, label = stream_identity(task.get("name"), rules)
        rows.append({"name": label, "percent_used": min(100, round(share * 100, 2))})
    if not rows:
        return None
    rows.sort(key=lambda row: row["percent_used"], reverse=True)
    used = min(100, round(total * 100))
    now = datetime.now(timezone.utc)
    day_end = now.astimezone(TZ).replace(hour=23, minute=59, second=59, microsecond=0)
    return {
        # the shape the page reads: what is used, what is left, when the window
        # closes and when the number was read
        "percent_used_today": used,
        "percent_remaining": max(0, 100 - used),
        "read_at": to_iso(now),
        "window_ends_at": to_iso(day_end),
        "streams": rows,
    }


def stream_summary(report, window_hours=WINDOW_HOURS):
    """The stream's last word, as the page shows it.

    A stream that ran inside the window but sent no report is a real row: it is
    alive and it said nothing. An empty cell reads as a broken row, so it gets a
    sentence that states exactly that instead.
    """
    if report:
        return scrub(report).strip().split("\n")[0][:SUMMARY_CHARS]
    return "active, no report in the last %dh" % window_hours


def main():
    now = datetime.now(TZ)
    window_start = now - timedelta(hours=WINDOW_HOURS)
    rules = load_streams_config()

    parent_agent = os.environ.get("DASH_PARENT_AGENT", "")
    if not parent_agent:
        rows = sql(
            "SELECT agent_id FROM chats WHERE agent_type='main' ORDER BY ts DESC LIMIT 1"
        )
        parent_agent = rows[0][0] if rows else ""
    self_agent = os.environ.get("DASH_SELF_AGENT", "")

    tasks = tools_json(["tasks", "list", "--with-cost", "--json"]).get("task_agents", [])
    todos = tools_json(["todos", "list", "--json"]).get("todos", [])

    streams = []
    send_index = []
    agent_labels = {}

    def sends_of(agent_id, limit=8):
        return sql(
            "SELECT ts, text FROM chat_events WHERE agent_id=%s AND role='tool' AND kind='tool_started' "
            "AND text LIKE '%%agent_message send%%' AND ts >= %s ORDER BY ts DESC LIMIT %d"
            % (q(agent_id), q(window_start.isoformat()), limit)
        )

    for task in tasks:
        if task.get("platform_owned"):
            continue
        agent_id = task.get("agent_id")
        if not agent_id:
            continue
        slug, label = stream_identity(task.get("name"), rules)
        agent_labels[agent_id] = label

        reports = []
        for ts, text in sends_of(agent_id):
            body = extract_message(tool_command(text))
            if body:
                reports.append((ts, body))
                iso = to_iso(parse_ts(ts))
                if iso:
                    send_index.append((iso, label))

        last_report = reports[0][1] if reports else ""
        last_active = task.get("last_active")
        last_active_min = minutes_since(last_active)
        if reports:
            report_min = minutes_since(reports[0][0])
            if report_min is not None and (last_active_min is None or report_min < last_active_min):
                last_active_min = report_min

        if last_active_min is None and not last_report:
            continue
        if last_active_min is not None and last_active_min > WINDOW_HOURS * 60 and not last_report:
            continue

        state, label_state = state_for(last_report, last_active_min)
        streams.append(
            {
                "slug": slug,
                "name": label,
                "state": state,
                "state_label": label_state,
                "last_active": last_active or (to_iso(parse_ts(reports[0][0])) if reports else None),
                "summary": stream_summary(last_report),
                "links": safe_links(last_report),
                "updates_window": len(reports),
            }
        )

    if self_agent:
        for ts, text in sends_of(self_agent):
            if extract_message(tool_command(text)):
                iso = to_iso(parse_ts(ts))
                if iso:
                    send_index.append((iso, "dashboard"))

    order = {"working": 0, "waiting": 1, "quiet": 2}
    streams.sort(key=lambda s: (order.get(s["state"], 3), s["last_active"] or ""))
    streams = streams[:MAX_STREAMS]

    activity = []
    if parent_agent:
        rows = sql(
            "SELECT ts, kind, text FROM chat_events WHERE agent_id=%s AND kind IN "
            "('inbound_whatsapp_channel','incoming_agent_message') AND ts >= %s ORDER BY ts DESC LIMIT %d"
            % (q(parent_agent), q(window_start.isoformat()), MAX_ACTIVITY)
        )
        for ts, kind, text in rows:
            iso = to_iso(parse_ts(ts))
            if kind == "inbound_whatsapp_channel":
                entry = {"kind": "user", "who": "you", "text": scrub(text).strip()[:140]}
            else:
                who = "update"
                if iso:
                    best = None
                    for send_iso, label in send_index:
                        a, b = parse_ts(send_iso), parse_ts(iso)
                        if a is None or b is None:
                            continue
                        delta = abs((a - b).total_seconds())
                        if delta <= 180 and (best is None or delta < best[0]):
                            best = (delta, label)
                    if best:
                        who = best[1]
                entry = {"kind": "agent", "who": who, "text": scrub(text).strip().split("\n")[0][:120]}
            entry["ts"] = iso
            if entry["text"]:
                activity.append(entry)

    timeline = []
    buckets = {}
    for row in sql(
        "SELECT to_char(date_trunc('hour', ts), 'YYYY-MM-DD HH24') AS h, count(*) FROM chat_events "
        "WHERE ts >= %s AND (kind IN ('inbound_whatsapp_channel','incoming_agent_message') OR "
        "(role='tool' AND kind='tool_started' AND text LIKE '%%agent_message send%%')) "
        "GROUP BY 1 ORDER BY 1" % q(window_start.isoformat())
    ):
        buckets[row[0]] = int(row[1])
    for i in range(WINDOW_HOURS - 1, -1, -1):
        hour = (now - timedelta(hours=i)).replace(minute=0, second=0, microsecond=0)
        key = hour.strftime("%Y-%m-%d %H")
        timeline.append({"label": hour.strftime("%H:00"), "count": buckets.get(key, 0)})

    morning_start, morning_end = night_window(now)
    morning_entries = []
    if agent_labels:
        rows = sql(
            "SELECT agent_id, ts, text FROM chat_events WHERE agent_id IN (%s) AND role='tool' "
            "AND kind='tool_started' AND text LIKE '%%agent_message send%%' AND ts >= %s AND ts <= %s "
            "ORDER BY ts"
            % (
                ",".join(q(a) for a in agent_labels),
                q(morning_start.isoformat()),
                q(morning_end.isoformat()),
            )
        )
        for agent_id, ts, text in rows:
            body = extract_message(tool_command(text))
            line = scrub(body).strip().split("\n")[0][:SUMMARY_CHARS]
            iso = to_iso(parse_ts(ts))
            if not line or not iso:
                continue
            morning_entries.append(
                {
                    "ts": iso,
                    "who": agent_labels.get(agent_id, "update"),
                    "kind": classify_line(body),
                    "text": line,
                }
            )
    morning_entries = morning_entries[-MAX_MORNING:]
    morning = {
        "from": to_iso(morning_start),
        "to": to_iso(morning_end),
        "hours": round((morning_end - morning_start).total_seconds() / 3600, 1),
        "done": len(morning_entries),
        "agents": len({e["who"] for e in morning_entries}),
        "entries": morning_entries,
    }

    agent_costs = []
    total_pct = 0.0
    for task in tasks:
        if task.get("platform_owned"):
            continue
        try:
            pct = float(task.get("cost_today_pct") or 0)
        except (TypeError, ValueError):
            pct = 0.0
        if pct <= 0:
            continue
        last_active = task.get("last_active")
        mins = minutes_since(last_active)
        if mins is not None and mins <= 12:
            state = "working"
        elif mins is not None and mins <= 60:
            state = "quiet"
        else:
            state = "stopped"
        agent_costs.append(
            {
                "name": (task.get("name") or "agent")[:60],
                "model_mode": task.get("model_mode") or "",
                "pct": round(pct, 2),
                "last_active": last_active,
                "state": state,
            }
        )
        total_pct += pct
    for item in agent_costs:
        item["share"] = round(item["pct"] / total_pct * 100) if total_pct else 0
    agent_costs.sort(key=lambda a: a["pct"], reverse=True)
    agent_costs = agent_costs[:MAX_AGENTS]
    agents_block = {"window": "today", "total_pct": round(total_pct, 2), "items": agent_costs}

    todo_items = []
    for todo in todos:
        if todo.get("status") != "open":
            continue
        age_minutes = 0
        m = re.search(r"owner \w+, (\d+) (second|minute|hour|day)", todo.get("row", ""))
        if m:
            n = int(m.group(1))
            age_minutes = {"second": n / 60, "minute": n, "hour": n * 60, "day": n * 1440}[m.group(2)]
        title = scrub(todo.get("title") or "").strip()
        if not title:
            continue
        todo_items.append({"title": title[:110], "age_minutes": round(age_minutes), "owner": todo.get("owner")})
    todo_items.sort(key=lambda t: t["age_minutes"], reverse=True)

    payload = {
        "generated_at": to_iso(datetime.now(timezone.utc)),
        "window_hours": WINDOW_HOURS,
        "counts": {
            "working": sum(1 for s in streams if s["state"] == "working"),
            "waiting": sum(1 for s in streams if s["state"] == "waiting"),
            "streams": len(streams),
            "open_todos": len(todo_items),
            "updates": sum(item["count"] for item in timeline),
        },
        "streams": streams,
        "todos": todo_items,
        "activity": activity,
        "timeline": timeline,
        "morning": morning,
        "agents": agents_block,
    }
    usage = usage_from_tasks(tasks, rules)
    if usage:
        payload["usage"] = usage

    with open(OUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)

    print("wrote %s: %d streams, %d todos, %d activity, %d timeline buckets, %d morning lines, %d agents costed"
          % (OUT_PATH, len(streams), len(todo_items), len(activity), len(timeline), len(morning_entries), len(agent_costs)))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print("collect failed: %s" % exc, file=sys.stderr)
        sys.exit(1)

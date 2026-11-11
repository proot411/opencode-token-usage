# token-usage

OpenCode plugin that records token usage and reports totals per rolling window —
**last hour, 24 hours, 7 days, 30 days, 365 days**, plus **lifetime** totals
(tokens by category, model calls, USD cost).

Server part + TUI part in one auto-discovered plugin directory (no `package.json`,
parts are probed by file name: `index.ts` server, `tui.ts` TUI, `rpc.ts` contract).

## Install

OpenCode discovers `~/.config/opencode/plugins/*` automatically — dropping this
directory in place and reloading (restart, or edit any watched file) is enough.
To pin it explicitly instead, add the absolute path to `plugins` in
`~/.config/opencode/opencode.jsonc`:

```jsonc
"plugins": [
  "~/.config/opencode/plugins/token-usage"
]
```

## Usage

| Surface | How |
| --- | --- |
| TUI | `/tokens` (typed + Enter) or `Ctrl+P` command palette → **Show token usage** → dialog |
| Model / agent | tool `token_usage` (no arguments) — returns structured JSON + a text table |
| HTTP / scripts | `POST /api/rpc/token-usage/report` with body `{"input":{}}` |

Example output:

```
Token usage: all sessions on this machine

WINDOW          TOTAL   INPUT  OUTPUT  REASON      CACHE R/W    COST
--------------------------------------------------------------------
last hour        3.5M  115.3K   14.9K   45.8K         3.3M/0      $0
last 24 hours   30.3M    1.4M   98.9K  477.9K        28.4M/0      $0
last 7 days     85.3M    5.2M  310.3K    1.2M        78.6M/0      $0
last 30 days   386.0M   17.2M    1.4M    3.1M       364.2M/0      $0
last 365 days  406.4M   18.2M    1.6M    3.5M   383.0M/5,927 $0.0008
lifetime       415.0M   19.1M    1.8M    3.5M   390.6M/16.5K $0.0062

tracked since 2026-09-23 · lifetime includes pre-install usage
3,945 model calls recorded · 38 in the last hour
hourly detail kept 366 days · lifetime totals never expire
```

`total = input + output + reasoning + cacheRead + cacheWrite`.

## How it works

- Subscribes to the three usage-delta events core's own projector applies to
  session totals: `session.step.ended`, `session.step.failed` (skipped when it
  carries no usage), `session.usage.recorded` (titles, compaction, generate).
  `session.usage.updated` is deliberately ignored — it is cumulative and would
  double count.
- The bus filters events by location, so every location's instance records only
  its own sessions, while storage rows are shared: sums stay global with no
  double counting, and a session that moves keeps counting exactly once.
- Events are batched (2 s debounce, force-flush at 500 pending) into per-hour
  rows `day/<locHash>/<YYYY-MM-DD>/<HH>` — single writer per key, so no
  read-modify-write races between locations.
- **Lifetime** lives in `meta/lifetime/<locHash>` (never pruned). On first
  activation it is seeded once with the cumulative usage of every existing
  session (`session.list`), *before* the event stream starts — pre-install
  history and recorded events can never overlap. Reloading never re-seeds.
- Retention (default **366 days**, so the 365-day window is always complete)
  prunes per-hour rows at startup and every 12 h; lifetime totals never expire.

## Options

Configured via the plugin's `options` (works with the string or object form):

```jsonc
{ "package": "~/.config/opencode/plugins/token-usage",
  "options": { "retentionDays": 90 } }   // or { "options": { "enabled": false } }
```

| Option | Default | Meaning |
| --- | --- | --- |
| `retentionDays` | `366` | Days of per-hour detail kept for the rolling windows |
| `enabled` | `true` | `false` disables recording, tool, RPC, and command |

## Known limitations

- `calls` counts recorded usage events, so lifetime call counts start at plugin
  install (token/cost totals include pre-install history).
- Usage that happens while the plugin is removed/failed is invisible to the
  rolling windows; sessions still alive get folded into lifetime only at the
  first activation, never retroactively after that.
- All numbers are whatever providers report in usage events — cost `0` for free
  models is the provider saying so, not a bug.

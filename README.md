# token-usage

OpenCode plugin that records token usage and reports totals per rolling window —
**last hour, 24 hours, 7 days, 30 days, 365 days**, plus **lifetime** totals
(tokens by category, model calls, USD cost).

Every OpenCode surface lives in one auto-discovered plugin folder:

| Path | Part |
| --- | --- |
| `index.ts` | Server: event recorder, storage, `token_usage` tool, RPC `report` |
| `rpc.ts` | Shared RPC contract (`token-usage.report`) |
| `tui.ts` + `format.ts` | Terminal UI: `/tokens` command and text table |
| `plugin.toml` + `gui/init.ts` | OpenCode Desktop GUI: `/tokens` command and modal dialog |

No `package.json` is needed: local plugin parts are probed by file name, and the
root `plugin.toml` is the Desktop GUI manifest.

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

### OpenCode Desktop

`plugin.toml` declares `contract = "1.22"`, `entry = "gui/init.ts"`, and
`capabilities = ["server-rpc"]`. Desktop picks the folder up on startup. The
first time it sees the folder — and again whenever a plugin file changes — the
app asks you to enable **Token Usage** and shows the `server-rpc` capability.
Approve it to load `/tokens`. **Settings > Extensions > Plugins** lists the
plugin with an on/off switch and a **Reload** button.

## Usage

| Surface | How |
| --- | --- |
| TUI | `/tokens` (typed + Enter) or `Ctrl+P` command palette → **Show token usage** → dialog |
| Desktop | `/tokens` in the composer (or command palette → **Show token usage**) → **Token usage** dialog with Refresh |
| Model / agent | tool `token_usage` (no arguments) — returns structured JSON + a text table |
| HTTP / scripts | `POST /api/rpc/token-usage/report` with body `{"input":{}}` |

Example output:

```
WINDOW          TOTAL   INPUT  OUTPUT  REASON      CACHE R/W    COST
--------------------------------------------------------------------
last hour       18.4M    1.4M   67.6K  145.0K        16.8M/0      $0
last 24 hours   33.7M    2.1M  134.4K  246.9K        31.3M/0      $0
last 7 days    233.3M    8.0M    1.0M  958.4K       223.3M/0   $0.05
last 30 days   448.5M   15.1M    2.7M    1.4M       429.2M/0   $0.29
last 365 days   1.37B   78.0M    7.9M    7.3M    1.27B/5,737   $0.43
lifetime        1.37B   78.8M    7.9M    7.3M    1.27B/16.5K   $0.43

Tracked since 2026-09-23 · lifetime includes pre-install usage
12.6K model calls recorded · 185 in the last hour
Hourly detail kept 366 days · lifetime totals never expire
```

`total = input + output + reasoning + cacheRead + cacheWrite`.

## How it works

- Subscribes to the public usage-delta events: `session.step.ended`,
  `session.step.failed` (skipped when it carries no usage),
  `session.compaction.ended`, and `session.compaction.failed`.
  `session.usage.updated` is deliberately ignored — it is cumulative and would
  double count. `session.usage.recorded` is internal to the core projector in
  2.7.x and is dropped before plugins see it, so title/generate/compaction
  usage is covered by reconciliation below instead. `consume()` re-checks the
  event whitelist and never records another location's work.
- The bus filters events by location, so every location's instance records only
  its own sessions, while storage rows are shared: sums stay global with no
  double counting, and a session that moves keeps counting exactly once.
- Events are batched (2 s debounce, force-flush at 500 pending) into per-hour
  rows `day/<locHash>/<YYYY-MM-DD>/<HH>` — single writer per key, so no
  read-modify-write races between locations.
- **Lifetime** rows live in `meta/lifetime/<locHash>` (never pruned). On first
  activation each location is seeded once with the cumulative usage of its
  existing sessions (`session.list`), *before* the event stream starts; reloading
  never re-seeds. The seed anchors `seeded` and `since`.
- **Authoritative reconciliation**: when a report is built, the plugin lists
  every session with `session.list()` (all directories) and groups each
  session's cumulative `tokens` and `cost` by `locationKey(directory,
  workspaceID)`. Lifetime totals are exactly those authoritative session sums —
  the same numbers sessions show, including title/generate/compaction usage and
  excluding deleted sessions. Rolling windows keep the recorded event timing,
  scaled per location and per token category to the authoritative totals; a
  location with no hourly rows (for example pre-install history only) places
  each session's total at its last update. If listing sessions fails, the report
  falls back to raw recorded sums.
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

- Lifetime token/cost totals match OpenCode's per-session accounting exactly.
  Rolling windows are derived from recorded event timing scaled to those totals,
  so they are close approximations: usage that never reaches an event (titles,
  generate, deleted sessions) is spread proportionally across recorded history,
  and per-window `calls` only counts recorded events.
- `calls` counts recorded usage events, so lifetime call counts start at plugin
  install (token/cost totals include pre-install session history).
- Usage that happens while the plugin is removed/failed has no hourly timing;
  reconciliation still puts surviving sessions' totals into lifetime and within
  the rolling windows when the session is placed by its last update or when the
  recorded history is scaled. Historical per-hour rows from deleted sessions
  stay on disk until pruned, but authoritative reconciliation drops them from
  lifetime totals.
- All numbers are whatever providers report in usage events — cost `0` for free
  models is the provider saying so, not a bug.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

/**
 * Desktop (GUI) part of the token-usage plugin.
 *
 * Registers `/tokens` in the composer and the command palette. The command
 * opens a modal dialog that fetches the report from the server part over RPC
 * (`token-usage.report`) and renders the rolling windows + lifetime totals.
 */

type WindowStat = {
  id: string
  label: string
  total: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  calls: number
  cost: number
}

type Report = {
  generatedAt: number
  since: number
  retentionDays: number
  seeded: boolean
  windows: WindowStat[]
}

type State =
  | { tag: "idle"; attempt: number }
  | { tag: "loading"; attempt: number }
  | { tag: "ready"; attempt: number; report: Report }
  | { tag: "error"; attempt: number; error: string }

const WINDOW_COL = 13
const TOTAL_COL = 7
const TOKEN_COL = 7
const REASON_COL = 7
const CACHE_COL = 14
const COST_COL = 7
const TABLE_WIDTH = 68

const padCell = (value: string, width: number, align: "left" | "right"): string =>
  align === "left" ? value.padEnd(width) : value.padStart(width)

function count(value: number): string {
  if (!Number.isFinite(value)) return "0"
  const abs = Math.abs(value)
  if (abs < 10_000) return Math.round(value).toLocaleString("en-US")
  if (abs < 1e6) return `${(value / 1e3).toFixed(1)}K`
  if (abs < 1e9) return `${(value / 1e6).toFixed(1)}M`
  if (abs < 1e12) return `${(value / 1e9).toFixed(2)}B`
  return `${(value / 1e12).toFixed(2)}T`
}

function usd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "$0"
  const abs = Math.abs(value)
  if (abs >= 1_000) return `$${count(value)}`
  if (abs < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

function table(report: Report): string {
  const header = [
    padCell("WINDOW", WINDOW_COL, "left"),
    padCell("TOTAL", TOTAL_COL, "right"),
    padCell("INPUT", TOKEN_COL, "right"),
    padCell("OUTPUT", TOKEN_COL, "right"),
    padCell("REASON", REASON_COL, "right"),
    padCell("CACHE R/W", CACHE_COL, "right"),
    padCell("COST", COST_COL, "right"),
  ].join(" ")
  const lines = [header, "-".repeat(TABLE_WIDTH)]
  for (const stat of report.windows) {
    lines.push(
      [
        padCell(stat.label, WINDOW_COL, "left"),
        padCell(count(stat.total), TOTAL_COL, "right"),
        padCell(count(stat.input), TOKEN_COL, "right"),
        padCell(count(stat.output), TOKEN_COL, "right"),
        padCell(count(stat.reasoning), REASON_COL, "right"),
        padCell(`${count(stat.cacheRead)}/${count(stat.cacheWrite)}`, CACHE_COL, "right"),
        padCell(usd(stat.cost), COST_COL, "right"),
      ].join(" "),
    )
  }
  return lines.join("\n")
}

function footer(report: Report): string[] {
  const hour = report.windows.find((stat) => stat.id === "1h")
  const lifetime = report.windows.find((stat) => stat.id === "lifetime")
  const lines: string[] = []
  if (report.since > 0) {
    const date = new Date(report.since).toISOString().slice(0, 10)
    lines.push(`Tracked since ${date}${report.seeded ? " \u00b7 lifetime includes pre-install usage" : ""}`)
  } else {
    lines.push("Nothing recorded yet \u00b7 totals fill in as model calls run")
  }
  if (lifetime !== undefined) {
    const recent = hour === undefined ? "" : ` \u00b7 ${count(hour.calls)} in the last hour`
    lines.push(`${count(lifetime.calls)} model calls recorded${recent}`)
  }
  lines.push(`Hourly detail kept ${report.retentionDays} days \u00b7 lifetime totals never expire`)
  return lines
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const changed = ctx.CreateSignal()
  let state: State = { tag: "idle", attempt: 0 }

  function load(): void {
    const attempt = state.attempt + 1
    state = { tag: "loading", attempt }
    changed.Fire()
    if (!Server.IsLive()) {
      state = { tag: "error", attempt, error: "Server offline" }
      changed.Fire()
      return
    }
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync("token-usage", "report", {})
        if (state.attempt !== attempt) return
        if (!res.ok) {
          state = {
            tag: "error",
            attempt,
            error: res.error ?? `Request failed (${res.status})`,
          }
          changed.Fire()
          return
        }
        const raw = res.json as { output?: unknown; windows?: unknown } | undefined
        const body = (
          raw !== undefined && raw !== null && typeof raw === "object" && "output" in raw ? raw.output : raw
        ) as Report | undefined
        if (body === undefined || body === null || !Array.isArray(body.windows)) {
          state = { tag: "error", attempt, error: "Unexpected report response from server" }
          changed.Fire()
          return
        }
        state = { tag: "ready", attempt, report: body }
        changed.Fire()
      } catch (error) {
        if (state.attempt !== attempt) return
        state = {
          tag: "error",
          attempt,
          error: error instanceof Error ? error.message : String(error),
        }
        changed.Fire()
      }
    })
  }

  function openReport(): void {
    load()
    Dialog.Open("report")
  }

  ctx.AddCommand({
    id: "show",
    title: "Show token usage",
    description: "Token totals for the last hour, day, week, month, year, and all time",
    group: "Usage",
    keywords: "tokens usage cost stats",
    slash: { name: "tokens" },
    run: () => openReport(),
  })

  ctx.AddDialog({
    id: "report",
    title: "Token usage",
    size: "large",
    render: (view) => {
      const current = state
      return view.Memo("body", `${current.tag}:${current.attempt}:${changed.Version()}`, () => {
        const header = ui.dialogHeader({
          title: "Token usage",
          description: "All sessions on this machine",
          wrapTitle: false,
        })
        if (current.tag === "ready") {
          const report = current.report
          return ui.col({ w: "full", h: "full" }, [
            header,
            ui.col({ w: "full", grow: 1, minH: 0, gap: 12, pad: 20, pt: 8, scrollY: true }, [
              ui.frame(
                { w: "full", pad: 14, fill: "surface-1", radius: 8, border: "border-weak", scrollX: true },
                [
                  ui.text(table(report), {
                    mono: true,
                    size: 12,
                    lineHeight: 19,
                    noWrap: true,
                    selectable: true,
                    color: "text-base",
                  }),
                ],
              ),
              ui.col({ gap: 4 }, footer(report).map((line) => ui.text(line, { size: 12, color: "text-weak" }))),
              ui.row({ w: "full", gap: 8, justify: "end", pt: 4 }, [
                ui.button({
                  text: "Refresh",
                  variant: "outline",
                  size: "small",
                  onPress: view.Handler(() => load()),
                }),
              ]),
            ]),
          ])
        }
        if (current.tag === "error") {
          return ui.col({ w: "full", h: "full" }, [
            header,
            ui.col({ w: "full", gap: 12, pad: 20, pt: 8 }, [
              ui.text("Could not load token usage", { size: 14, weight: "semibold", color: "status-danger" }),
              ui.text(current.error, { size: 12, color: "text-weak", selectable: true }),
              ui.row({ w: "full", gap: 8, justify: "end" }, [
                ui.button({
                  text: "Retry",
                  variant: "outline",
                  size: "small",
                  onPress: view.Handler(() => load()),
                }),
              ]),
            ]),
          ])
        }
        return ui.col({ w: "full", h: "full" }, [
          header,
          ui.row({ w: "full", gap: 10, align: "center", pad: 20, pt: 8 }, [
            ui.loader({ size: 16 }),
            ui.text("Loading token usage\u2026", { size: 12, color: "text-weak" }),
          ]),
        ])
      })
    },
  })
})

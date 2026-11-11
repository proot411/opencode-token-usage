import type { Report, WindowStat } from "./rpc.js"

// Fits the alert dialog's content area: 82 cols at "large" size, still 68 <= 72
// (the content width an 80-column terminal gives a "large" dialog).
const WINDOW_COL = 13
const TOTAL_COL = 7
const TOKEN_COL = 7
const REASON_COL = 7
const CACHE_COL = 14
const COST_COL = 7
const TABLE_WIDTH = 68

const cell = (value: string, width: number, align: "left" | "right"): string =>
  align === "left" ? value.padEnd(width) : value.padStart(width)

/** Compact counts: 987 · 12.3K · 4.56M · 842.1M · 1.23B · 4.56T. */
export function count(value: number): string {
  if (!Number.isFinite(value)) return "0"
  const abs = Math.abs(value)
  if (abs < 10_000) return Math.round(value).toLocaleString("en-US")
  if (abs < 1e6) return `${(value / 1e3).toFixed(1)}K`
  if (abs < 1e9) return `${(value / 1e6).toFixed(1)}M`
  if (abs < 1e12) return `${(value / 1e9).toFixed(2)}B`
  return `${(value / 1e12).toFixed(2)}T`
}

/** USD: $0 · $0.0001 · $12.34 · $1.2K — always <= 7 chars (COST_COL). */
export function usd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "$0"
  const abs = Math.abs(value)
  if (abs >= 1_000) return `$${count(value)}`
  if (abs < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

function header(): string {
  return [
    cell("WINDOW", WINDOW_COL, "left"),
    cell("TOTAL", TOTAL_COL, "right"),
    cell("INPUT", TOKEN_COL, "right"),
    cell("OUTPUT", TOKEN_COL, "right"),
    cell("REASON", REASON_COL, "right"),
    cell("CACHE R/W", CACHE_COL, "right"),
    cell("COST", COST_COL, "right"),
  ].join(" ")
}

function row(stat: WindowStat): string {
  return [
    cell(stat.label, WINDOW_COL, "left"),
    cell(count(stat.total), TOTAL_COL, "right"),
    cell(count(stat.input), TOKEN_COL, "right"),
    cell(count(stat.output), TOKEN_COL, "right"),
    cell(count(stat.reasoning), REASON_COL, "right"),
    cell(`${count(stat.cacheRead)}/${count(stat.cacheWrite)}`, CACHE_COL, "right"),
    cell(usd(stat.cost), COST_COL, "right"),
  ].join(" ")
}

/** Fixed-width plain text (fits an 80 column dialog; also what the tool returns as content). */
export function formatReport(report: Report): string {
  const hour = report.windows.find((stat) => stat.id === "1h")
  const lifetime = report.windows.find((stat) => stat.id === "lifetime")

  const lines = ["Token usage: all sessions on this machine", "", header(), "-".repeat(TABLE_WIDTH)]
  for (const stat of report.windows) lines.push(row(stat))
  lines.push("")

  if (report.since > 0) {
    const date = new Date(report.since).toISOString().slice(0, 10)
    lines.push(`tracked since ${date}${report.seeded ? " \u00b7 lifetime includes pre-install usage" : ""}`)
  } else {
    lines.push("nothing recorded yet \u00b7 totals fill in as model calls run")
  }

  if (lifetime !== undefined) {
    const recent = hour === undefined ? "" : ` \u00b7 ${count(hour.calls)} in the last hour`
    lines.push(`${count(lifetime.calls)} model calls recorded${recent}`)
  }

  lines.push(`hourly detail kept ${report.retentionDays} days \u00b7 lifetime totals never expire`)
  return lines.join("\n")
}

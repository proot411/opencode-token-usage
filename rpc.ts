import { Rpc } from "@opencode/plugin/rpc"

/**
 * Token usage totals for one window.
 * `total` is input + output + reasoning + cacheRead + cacheWrite.
 * `calls` counts recorded usage events (lifetime call counts start at plugin install).
 * Lifetime token and cost totals are reconciled against the host's per-session
 * accounting (the same totals sessions show, including title/generate/compaction
 * usage); rolling windows are the recorded event timing scaled per location to
 * that lifetime total.
 */
export interface WindowStat {
  readonly id: string
  readonly label: string
  readonly total: number
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly calls: number
  readonly cost: number
}

/** A point-in-time usage report: rolling windows first, lifetime last. */
export interface Report {
  /** Epoch milliseconds the report was generated. */
  readonly generatedAt: number
  /** Epoch milliseconds of the earliest usage known to lifetime totals; 0 when nothing is recorded. */
  readonly since: number
  /** Days of per-hour detail kept for the rolling windows. Lifetime totals never expire. */
  readonly retentionDays: number
  /** True when sessions predating the plugin were folded into lifetime totals at first activation. */
  readonly seeded: boolean
  /** Ordered newest window first: 1h, 24h, 7d, 30d, 365d, lifetime. */
  readonly windows: readonly WindowStat[]
}

/**
 * Shared contract between the server part (implements `report`) and the TUI part
 * (calls it for the `/tokens` dialog). Callable directly over HTTP:
 * `POST /api/rpc/token-usage/report` with `{"input":{}}`.
 */
export const TokenUsage = Rpc.define({
  id: "token-usage",
  methods: {
    report: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          generatedAt: { type: "number" },
          since: { type: "number" },
          retentionDays: { type: "number" },
          seeded: { type: "boolean" },
          windows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                total: { type: "number" },
                input: { type: "number" },
                output: { type: "number" },
                reasoning: { type: "number" },
                cacheRead: { type: "number" },
                cacheWrite: { type: "number" },
                calls: { type: "number" },
                cost: { type: "number" },
              },
              required: [
                "id",
                "label",
                "total",
                "input",
                "output",
                "reasoning",
                "cacheRead",
                "cacheWrite",
                "calls",
                "cost",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["generatedAt", "since", "retentionDays", "seeded", "windows"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

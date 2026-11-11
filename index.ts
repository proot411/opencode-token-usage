import { Plugin } from "@opencode/plugin"
import { formatReport } from "./format.js"
import { TokenUsage, type Report, type WindowStat } from "./rpc.js"

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** Rolling windows, newest first. Lifetime totals are appended when a report is built. */
const WINDOWS = [
  { id: "1h", label: "last hour", ms: HOUR_MS },
  { id: "24h", label: "last 24 hours", ms: 24 * HOUR_MS },
  { id: "7d", label: "last 7 days", ms: 7 * DAY_MS },
  { id: "30d", label: "last 30 days", ms: 30 * DAY_MS },
  { id: "365d", label: "last 365 days", ms: 365 * DAY_MS },
] as const

/** The events carrying usage deltas — step.ended/step.failed/compaction.ended are per-call
 * deltas; usage.recorded is the durable delta (projector-applied) on versions that emit it.
 * NOT usage.updated: that one broadcasts the session's CUMULATIVE total after every step,
 * and summing snapshots alongside deltas went quadratic (8.4B fake tokens in 24h). The
 * subscribe `types` filter is also ignored by 2.1.0, so consume() re-checks this list. */
const USAGE_EVENTS = [
  "session.step.ended",
  "session.step.failed",
  "session.usage.recorded",
  "session.compaction.ended",
] as const

const FLUSH_DELAY_MS = 2_000
const FLUSH_MAX_PENDING = 500
const PRUNE_INTERVAL_MS = 12 * HOUR_MS
const DEFAULT_RETENTION_DAYS = 366
const PAGE = 1_000
const LOG = "[token-usage]"

/** One usage event: [at, input, output, reasoning, cacheRead, cacheWrite, costUSD]. */
type Stored = [number, number, number, number, number, number, number]

type Totals = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cost: number
  calls: number
}

type Lifetime = { seeded: boolean; since: number } & Totals

/** Shape shared by all three usage events (step.failed may omit usage entirely). */
type UsageEventShape = {
  readonly created?: number
  readonly data?: {
    readonly tokens?: {
      readonly input?: number
      readonly output?: number
      readonly reasoning?: number
      readonly cache?: { readonly read?: number; readonly write?: number }
    }
    readonly cost?: number
  }
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)

const pad2 = (value: number): string => String(value).padStart(2, "0")

const dateKey = (at: number): string => {
  const date = new Date(at)
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

const hourKey = (at: number): string => pad2(new Date(at).getUTCHours())

const emptyTotals = (): Totals => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  calls: 0,
})

const emptyLifetime = (): Lifetime => ({ seeded: false, since: 0, ...emptyTotals() })

const sum = (value: Totals): number =>
  value.input + value.output + value.reasoning + value.cacheRead + value.cacheWrite

const addRecord = (target: Totals, record: Stored): void => {
  target.input += num(record[1])
  target.output += num(record[2])
  target.reasoning += num(record[3])
  target.cacheRead += num(record[4])
  target.cacheWrite += num(record[5])
  target.cost += num(record[6])
  target.calls += 1
}

/** FNV-1a over directory + workspace so each location owns exactly one set of rows. */
const locationKey = (directory: string, workspaceID?: string): string => {
  const input = `${directory}\u0000${workspaceID ?? ""}`
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/** Drops corrupt rows instead of poisoning a whole window. */
const decodeRecords = (value: unknown): Stored[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const records: Stored[] = []
  for (const entry of value) {
    if (
      Array.isArray(entry) &&
      entry.length === 7 &&
      entry.every((cell) => typeof cell === "number" && Number.isFinite(cell))
    ) {
      records.push(entry as Stored)
    }
  }
  return records
}

const decodeLifetime = (value: unknown): Lifetime | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  return {
    seeded: raw.seeded === true,
    since: num(raw.since),
    input: num(raw.input),
    output: num(raw.output),
    reasoning: num(raw.reasoning),
    cacheRead: num(raw.cacheRead),
    cacheWrite: num(raw.cacheWrite),
    cost: num(raw.cost),
    calls: num(raw.calls),
  }
}

/** Maps a usage event to a record; steps without usage (failed before the provider answered) are skipped. */
const toRecord = (event: UsageEventShape): Stored | undefined => {
  const tokens = event.data?.tokens
  const cost = event.data?.cost
  if (tokens === undefined || typeof cost !== "number") return undefined
  const at = typeof event.created === "number" ? event.created : Date.now()
  return [
    at,
    num(tokens.input),
    num(tokens.output),
    num(tokens.reasoning),
    num(tokens.cache?.read),
    num(tokens.cache?.write),
    cost,
  ]
}

export default Plugin.define({
  id: "token-usage",
  async setup(ctx) {
    const options = ctx.options as { enabled?: unknown; retentionDays?: unknown }
    if (options.enabled === false) return

    const retentionDays =
      typeof options.retentionDays === "number" && Number.isFinite(options.retentionDays) && options.retentionDays > 0
        ? Math.floor(options.retentionDays)
        : DEFAULT_RETENTION_DAYS

    const loc = locationKey(ctx.location.directory, ctx.location.workspaceID)
    const dayPrefix = `day/${loc}/`
    const metaPrefix = "meta/lifetime/"
    const lifetimeKey = `${metaPrefix}${loc}`

    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let chain: Promise<void> = Promise.resolve()
    const pending: Stored[] = []
    const controller = new AbortController()

    const readLifetime = async (): Promise<Lifetime | undefined> =>
      decodeLifetime(await ctx.storage.get(lifetimeKey))

    const writeLifetime = async (value: Lifetime): Promise<void> => {
      await ctx.storage.set(lifetimeKey, value)
    }

    const runFlush = async (): Promise<void> => {
      if (pending.length === 0) return
      const batch = pending.splice(0, pending.length)
      const groups = new Map<string, Stored[]>()
      for (const record of batch) {
        const key = `day/${loc}/${dateKey(record[0])}/${hourKey(record[0])}`
        const group = groups.get(key)
        if (group === undefined) groups.set(key, [record])
        else group.push(record)
      }
      for (const [key, records] of groups) {
        const existing = decodeRecords(await ctx.storage.get(key))
        await ctx.storage.set(key, existing === undefined ? records : [...existing, ...records])
      }
      const lifetime = (await readLifetime()) ?? emptyLifetime()
      for (const record of batch) addRecord(lifetime, record)
      if (lifetime.since === 0) {
        let oldest = 0
        for (const record of batch) {
          if (record[0] > 0 && (oldest === 0 || record[0] < oldest)) oldest = record[0]
        }
        if (oldest > 0) lifetime.since = oldest
      }
      await writeLifetime(lifetime)
    }

    /** Serializes writes: concurrent flushes must never read-modify-write the same row. */
    const flush = (): Promise<void> => {
      chain = chain.then(runFlush).catch((error: unknown) => {
        console.error(LOG, "flush failed", error)
      })
      return chain
    }

    const schedule = (): void => {
      if (timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void flush()
      }, FLUSH_DELAY_MS)
    }

    const buildReport = async (): Promise<Report> => {
      await flush()
      const now = Date.now()
      const records: Stored[] = []
      let cursor: string | undefined
      for (;;) {
        const page = await ctx.storage.scan({
          prefix: "day/",
          limit: PAGE,
          ...(cursor === undefined ? {} : { after: cursor }),
        })
        for (const entry of page.entries) {
          const stored = decodeRecords(entry.value)
          if (stored === undefined) continue
          for (const record of stored) records.push(record)
        }
        if (page.next === undefined) break
        cursor = page.next
      }

      const windows: WindowStat[] = []
      for (const spec of WINDOWS) {
        const cutoff = now - spec.ms
        const totals = emptyTotals()
        for (const record of records) {
          if (record[0] >= cutoff) addRecord(totals, record)
        }
        windows.push({ id: spec.id, label: spec.label, total: sum(totals), ...totals })
      }

      const lifetime = emptyTotals()
      let since = 0
      let seeded = false
      cursor = undefined
      for (;;) {
        const page = await ctx.storage.scan({
          prefix: metaPrefix,
          limit: PAGE,
          ...(cursor === undefined ? {} : { after: cursor }),
        })
        for (const entry of page.entries) {
          const stored = decodeLifetime(entry.value)
          if (stored === undefined) continue
          lifetime.input += stored.input
          lifetime.output += stored.output
          lifetime.reasoning += stored.reasoning
          lifetime.cacheRead += stored.cacheRead
          lifetime.cacheWrite += stored.cacheWrite
          lifetime.cost += stored.cost
          lifetime.calls += stored.calls
          if (stored.seeded) seeded = true
          if (stored.since > 0 && (since === 0 || stored.since < since)) since = stored.since
        }
        if (page.next === undefined) break
        cursor = page.next
      }
      windows.push({ id: "lifetime", label: "lifetime", total: sum(lifetime), ...lifetime })

      if (since === 0) {
        for (const record of records) {
          if (record[0] > 0 && (since === 0 || record[0] < since)) since = record[0]
        }
      }

      return { generatedAt: now, since, retentionDays, seeded, windows }
    }

    /**
     * One-time: fold every existing session's cumulative usage into this location's
     * lifetime accumulator. Runs BEFORE the event stream starts, so pre-install
     * history and recorded events can never overlap. Failures leave `seeded` false
     * and retry on the next activation.
     */
    const seedLifetime = async (): Promise<void> => {
      const existing = await readLifetime()
      if (existing?.seeded === true) return
      const lifetime = existing ?? emptyLifetime()
      const seeded = emptyTotals()
      let since = 0
      let cursor: string | undefined
      try {
        let pages = 0
        for (;;) {
          const page = await ctx.session.list({
            directory: ctx.location.directory,
            limit: PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          })
          for (const session of page.data) {
            const tokens = session.tokens
            const input = num(tokens?.input)
            const output = num(tokens?.output)
            const reasoning = num(tokens?.reasoning)
            const cacheRead = num(tokens?.cache?.read)
            const cacheWrite = num(tokens?.cache?.write)
            const cost = num(session.cost)
            seeded.input += input
            seeded.output += output
            seeded.reasoning += reasoning
            seeded.cacheRead += cacheRead
            seeded.cacheWrite += cacheWrite
            seeded.cost += cost
            const used = input + output + reasoning + cacheRead + cacheWrite > 0 || cost > 0
            const created = num(session.time?.created)
            if (used && created > 0 && (since === 0 || created < since)) since = created
          }
          if (page.data.length === 0 || ++pages > 500) break
          const next = page.cursor?.next
          if (next === undefined || next === "" || next === cursor) break
          cursor = next
        }
      } catch (error) {
        console.error(LOG, "lifetime seed failed", error)
        return
      }
      lifetime.input += seeded.input
      lifetime.output += seeded.output
      lifetime.reasoning += seeded.reasoning
      lifetime.cacheRead += seeded.cacheRead
      lifetime.cacheWrite += seeded.cacheWrite
      lifetime.cost += seeded.cost
      lifetime.seeded = true
      if (lifetime.since === 0 || (since > 0 && since < lifetime.since)) lifetime.since = since
      await writeLifetime(lifetime)
    }

    /**
     * Deletes expired per-hour rows. Keys sort chronologically inside one location
     * prefix, so a location-scoped pass can stop at the first fresh key; the global
     * pass (loc-major ordering) must walk everything.
     */
    const prune = async (prefix: string, earlyStop: boolean): Promise<void> => {
      const cutoffAt = Date.now() - retentionDays * DAY_MS
      const cutoff = `${dateKey(cutoffAt)}/${hourKey(cutoffAt)}`
      let cursor: string | undefined
      for (;;) {
        const page = await ctx.storage.scan({
          prefix,
          limit: PAGE,
          ...(cursor === undefined ? {} : { after: cursor }),
        })
        let reachedFresh = false
        for (const entry of page.entries) {
          const suffix = entry.key.slice(prefix.length)
          const dated = prefix === "day/" ? suffix.slice(9) : suffix // global pass skips "<loc>/"
          if (dated < cutoff) await ctx.storage.remove(entry.key)
          else if (earlyStop) {
            reachedFresh = true
            break
          }
        }
        if (reachedFresh || page.next === undefined) break
        cursor = page.next
      }
    }

    const consume = async (): Promise<void> => {
      try {
        for await (const event of ctx.event.subscribe({ types: USAGE_EVENTS, signal: controller.signal })) {
          if (stopped) break
          // 2.1.0 ignores the types filter above (usage.updated arrived regardless), and
          // session.usage.updated carries the session's CUMULATIVE total — recording it
          // as if it were a per-step delta double-counted every prior step into the sum.
          // Enforce the whitelist client-side, and never record another location's work.
          if (!(USAGE_EVENTS as readonly string[]).includes(event.type)) continue
          const eventDirectory = (event as { location?: { directory?: string } }).location?.directory
          if (eventDirectory !== undefined && eventDirectory !== ctx.location.directory) continue
          const record = toRecord(event)
          if (record === undefined) continue
          pending.push(record)
          if (pending.length >= FLUSH_MAX_PENDING) {
            if (timer !== undefined) {
              clearTimeout(timer)
              timer = undefined
            }
            void flush()
          } else {
            schedule()
          }
        }
      } catch (error) {
        if (!stopped) console.error(LOG, "event stream ended", error)
      }
    }

    // Seed before subscribing: the two sources are disjoint by construction.
    await seedLifetime()
    const consuming = consume()

    await ctx.rpc.register(TokenUsage, {
      report: async () => buildReport(),
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "token_usage",
        description:
          "Total token usage for OpenCode on this machine: rolling windows for the last 1 hour, 24 hours, 7 days, 30 days, and 365 days, plus lifetime totals. " +
          "Each window reports input, output, reasoning, cache read, and cache write tokens, their sum, recorded model call count, and USD cost. " +
          "Lifetime totals include usage from sessions that existed before this plugin was first loaded. Takes no arguments.",
        input: { type: "object", properties: {}, additionalProperties: false },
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
        execute: async () => {
          const report = await buildReport()
          return { output: report, content: formatReport(report) }
        },
      })
    })

    await prune("day/", false)
    const pruneTimer = setInterval(() => {
      void prune(dayPrefix, true).catch((error: unknown) => {
        console.error(LOG, "prune failed", error)
      })
    }, PRUNE_INTERVAL_MS)

    return async () => {
      stopped = true
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
      clearInterval(pruneTimer)
      // The host closes stream iterators on unload; the race only guards a host
      // that ignores signals, so an idle loop can never stall cleanup.
      const closed = consuming.then(() => undefined)
      const timeout = new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, 3_000)
        void closed.then(() => clearTimeout(handle))
      })
      await Promise.race([closed, timeout])
      await flush()
    }
  },
})

/**
 * chaff core: cache-aware context pruning, harness-independent.
 *
 * Shrinks an outgoing request by replacing stale tool output with short,
 * deterministic stubs. Persisted history is never touched; only the message
 * array passed in flight is rewritten.
 */

export type Part = Record<string, unknown>
export type Message = { role: string; content?: Part[] }
export type PruneEvent = { agent?: string; sessionID?: string; messages: Message[] }

export interface PruneOptions {
  /** Agents this applies to. Default: lead, build, general, tester. */
  agents?: string[]
  /** Recent assistant steps kept verbatim. Default 8. */
  keepSteps?: number
  /** Older than this many steps, results shrink to a cold stub. 0 disables. Default 24. */
  coldAfterSteps?: number
  /** Head lines kept in the cold stub. Default 3. */
  coldLines?: number
  /** Only touch results larger than this many chars. Default 1200. */
  minChars?: number
  /** Head lines kept in the stub. Default 12. */
  headLines?: number
  /** Tail lines kept in the stub. Default 3. */
  tailLines?: number
  /** Minimum new assistant steps before the history is rewritten again. Default 8. */
  batchSteps?: number
  /** Drop reasoning blocks of settled steps. Default true. */
  pruneReasoning?: boolean
  /** Price of a cached input token relative to an uncached one. Default 0.2. */
  cacheReadPrice?: number
  /** Steps the pruned prefix is expected to be sent again. Default 16. */
  reuseSteps?: number
  /** Assistant steps a history needs before anything is rewritten. Default 24. */
  minSteps?: number
  /** Disable without unloading the plugin. */
  enabled?: boolean
  /** Write a debug log. */
  debug?: boolean
}

export interface NormalizedOptions {
  agents: string[]
  keepSteps: number
  coldAfterSteps: number
  coldLines: number
  minChars: number
  headLines: number
  tailLines: number
  batchSteps: number
  pruneReasoning: boolean
  cacheReadPrice: number
  reuseSteps: number
  minSteps: number
  enabled: boolean
  debug: boolean
}

export type PruneAction = "rewrite" | "replay" | "skip" | "ignored"

export interface PruneResult {
  action: PruneAction
  /** Unpruned message-array size in chars. */
  before: number
  /** Size actually sent, in chars. */
  after: number
  /** Parts stubbed on this request (or re-sent, for replay/skip). */
  pruned: number
  /** Of those, cold stubs. */
  cold: number
  /** before - after, chars. */
  saved: number
}

export interface Pruner {
  /** Mutates event.messages in place and reports what happened. */
  prune(event: PruneEvent): PruneResult
  totals(): { saved: number; rewrites: number; replays: number; skips: number }
  options: NormalizedOptions
}

const DEFAULT_AGENTS = ["lead", "build", "general", "tester"]
const MAX_STUB = 1200
const MAX_COLD_STUB = 500
const MAX_LINE = 160

/** Tool-call inputs that are safe to elide once the call is old. */
const ELIDE: Record<string, string[]> = {
  write: ["content"],
  edit: ["oldString", "newString"],
  apply_patch: ["patchText"],
  subagent: ["prompt"],
  task: ["prompt"],
}

export function sizeOf(value: unknown): number {
  if (typeof value === "string") return value.length
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return 0
  }
}

export function textOf(result: any): string {
  if (!result) return ""
  if (typeof result === "string") return result
  const value = result.value
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === "string" ? part : (part?.text ?? part?.value ?? "")))
      .join("\n")
  }
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value) ?? ""
    } catch {
      return ""
    }
  }
  return ""
}

export function clip(line: string): string {
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line
}

export function buildStub(name: string, text: string, headLines: number, tailLines: number): string {
  const lines = text.split("\n")
  const head = lines.slice(0, headLines).map(clip)
  const tail = tailLines > 0 ? lines.slice(-tailLines).map(clip) : []
  const omitted = Math.max(0, lines.length - head.length - tail.length)
  const body = [
    `[pruned] ${name}: ${lines.length} lines / ${text.length} chars removed from this request.`,
    `Head and tail kept below; re-run the tool if you need the exact full output.`,
    ...head,
    omitted > 0 ? `… [${omitted} lines omitted] …` : "",
    ...tail,
  ]
    .filter((line) => line !== "")
    .join("\n")
  return body.length > MAX_STUB ? `${body.slice(0, MAX_STUB)}…` : body
}

/** Tiny stub for results that left the warm window: identity and size only. */
export function buildColdStub(name: string, text: string, coldLines: number): string {
  const lines = text.split("\n")
  const head = lines
    .slice(0, coldLines)
    .map(clip)
    .filter((line) => line.trim() !== "")
  const body = [
    `[pruned] ${name}: ${lines.length} lines / ${text.length} chars, cold — re-run if needed.`,
    ...head,
  ].join("\n")
  return body.length > MAX_COLD_STUB ? `${body.slice(0, MAX_COLD_STUB)}…` : body
}

export function normalizeOptions(raw?: PruneOptions): NormalizedOptions {
  const agents = raw?.agents ? [...raw.agents] : [...DEFAULT_AGENTS]
  const keepSteps = Math.max(0, raw?.keepSteps ?? 8)
  const coldAfterRaw = Math.max(0, raw?.coldAfterSteps ?? 24)
  const coldAfter = coldAfterRaw > keepSteps ? coldAfterRaw : 0
  return {
    agents,
    keepSteps,
    coldAfterSteps: coldAfter,
    coldLines: Math.max(0, raw?.coldLines ?? 3),
    minChars: Math.max(0, raw?.minChars ?? 1200),
    headLines: Math.max(0, raw?.headLines ?? 12),
    tailLines: Math.max(0, raw?.tailLines ?? 3),
    batchSteps: Math.max(1, raw?.batchSteps ?? 8),
    pruneReasoning: raw?.pruneReasoning ?? true,
    cacheReadPrice: Math.min(1, Math.max(0, raw?.cacheReadPrice ?? 0.2)),
    reuseSteps: Math.max(0, raw?.reuseSteps ?? 16),
    minSteps: Math.max(0, raw?.minSteps ?? 24),
    enabled: raw?.enabled ?? true,
    debug: raw?.debug ?? false,
  }
}

export function createPruner(options?: PruneOptions, log?: (line: string) => void): Pruner {
  const opts = normalizeOptions(options)
  const dbg = (line: string) => log?.(line)
  let totalSaved = 0
  let rewrites = 0
  let replays = 0
  let skips = 0

  const prune = (event: PruneEvent): PruneResult => {
    const messages = (event as { messages?: unknown }).messages
    if (!Array.isArray(messages)) {
      return { action: "ignored", before: 0, after: 0, pruned: 0, cold: 0, saved: 0 }
    }
    const before = sizeOf(messages)
    dbg(`hit agent=${event.agent ?? "unknown"} messages=${messages.length}`)
    return { action: "ignored", before, after: before, pruned: 0, cold: 0, saved: 0 }
  }

  return {
    prune,
    totals: () => ({ saved: totalSaved, rewrites, replays, skips }),
    options: opts,
  }
}

export const __test = { buildStub, buildColdStub, clip, sizeOf, textOf }

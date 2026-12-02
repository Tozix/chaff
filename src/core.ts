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
  totals(): { saved: number; rewrites: number; replays: number; skips: number; sessions: number }
  options: NormalizedOptions
}

const DEFAULT_AGENTS = ["lead", "build", "general", "tester"]
const MAX_STUB = 1200
const MAX_COLD_STUB = 500
const MAX_LINE = 160
const MAX_SESSIONS = 64
/** Upper bound for any counting option coming from user config. */
const MAX_COUNT = 10_000

/** A usable number, or the fallback — guards NaN and non-numbers; ±Infinity is clamped later. */
function num(value: unknown, fallback: number): number {
  return typeof value === "number" && !Number.isNaN(value) ? value : fallback
}

/** A counting option: floored, clamped to [min, MAX_COUNT]; Infinity saturates at MAX_COUNT. */
function countOption(value: unknown, fallback: number, min = 0): number {
  return Math.min(MAX_COUNT, Math.max(min, Math.floor(num(value, fallback))))
}

/** A boolean flag: only a real boolean is honoured, anything else takes the default. */
function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

/** Non-negative integer line count for the stub builders (defensive over raw values). */
function lineCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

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

/** FNV-1a 32-bit over the whole text: one pass, no deps, deterministic. */
export function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let k = 0; k < text.length; k += 1) {
    h ^= text.charCodeAt(k)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/**
 * One pass over `text` that counts every line and keeps only the bounds of the first
 * `headLines` and last `tailLines`. Memory is O(head + tail) — never one entry per line.
 */
function scanLines(text: string, headLines: number, tailLines: number) {
  const head = lineCount(headLines)
  const tail = lineCount(tailLines)
  const headStart: number[] = []
  const headEnd: number[] = []
  const tailStart: number[] = []
  const tailEnd: number[] = []
  if (tail > 0) {
    tailStart.length = tail
    tailEnd.length = tail
  }
  let count = 0
  let start = 0
  for (;;) {
    const nl = text.indexOf("\n", start)
    const end = nl === -1 ? text.length : nl
    if (count < head) {
      headStart.push(start)
      headEnd.push(end)
    }
    if (tail > 0) {
      const slot = count % tail
      tailStart[slot] = start
      tailEnd[slot] = end
    }
    count += 1
    if (nl === -1) break
    start = nl + 1
  }
  return { count, headStart, headEnd, tailStart, tailEnd }
}

function sliceLines(text: string, starts: number[], ends: number[]): string[] {
  const out: string[] = []
  for (let k = 0; k < starts.length; k += 1) out.push(clip(text.slice(starts[k], ends[k])))
  return out
}

export function buildStub(name: string, text: string, headLines: number, tailLines: number): string {
  const head = lineCount(headLines)
  const tail = lineCount(tailLines)
  const { count, headStart, headEnd, tailStart, tailEnd } = scanLines(text, head, tail)
  const keptHead = sliceLines(text, headStart, headEnd)
  // Ring slots wrap once count >= tail; read the last `take` lines in order.
  const take = Math.min(count, tail)
  const orderedTail: string[] = []
  for (let k = 0; k < take; k += 1) {
    const slot = (count - take + k) % tail
    orderedTail.push(clip(text.slice(tailStart[slot], tailEnd[slot])))
  }
  const omitted = Math.max(0, count - keptHead.length - orderedTail.length)
  const body = [
    `[pruned] ${name}: ${count} lines / ${text.length} chars removed from this request.`,
    `Head and tail kept below; re-run the tool if you need the exact full output.`,
    ...keptHead,
    omitted > 0 ? `… [${omitted} lines omitted] …` : "",
    ...orderedTail,
  ]
    .filter((line) => line !== "")
    .join("\n")
  return body.length > MAX_STUB ? `${body.slice(0, MAX_STUB)}…` : body
}

/** Tiny stub for results that left the warm window: identity and size only. */
export function buildColdStub(name: string, text: string, coldLines: number): string {
  const { count, headStart, headEnd } = scanLines(text, coldLines, 0)
  const head = sliceLines(text, headStart, headEnd).filter((line) => line.trim() !== "")
  const body = [
    `[pruned] ${name}: ${count} lines / ${text.length} chars, cold — re-run if needed.`,
    ...head,
  ].join("\n")
  return body.length > MAX_COLD_STUB ? `${body.slice(0, MAX_COLD_STUB)}…` : body
}

export function normalizeOptions(raw?: PruneOptions): NormalizedOptions {
  const agents =
    raw?.agents && Array.isArray(raw.agents)
      ? raw.agents.filter((agent): agent is string => typeof agent === "string")
      : [...DEFAULT_AGENTS]
  const keepSteps = countOption(raw?.keepSteps, 8)
  const coldAfterRaw = countOption(raw?.coldAfterSteps, 24)
  const coldAfter = coldAfterRaw > keepSteps ? coldAfterRaw : 0
  const price = num(raw?.cacheReadPrice, 0.2)
  return {
    agents,
    keepSteps,
    coldAfterSteps: coldAfter,
    coldLines: countOption(raw?.coldLines, 3),
    minChars: countOption(raw?.minChars, 1200),
    headLines: countOption(raw?.headLines, 12),
    tailLines: countOption(raw?.tailLines, 3),
    batchSteps: countOption(raw?.batchSteps, 8, 1),
    pruneReasoning: flag(raw?.pruneReasoning, true),
    cacheReadPrice: Math.min(1, Math.max(0, price)),
    reuseSteps: countOption(raw?.reuseSteps, 16),
    minSteps: countOption(raw?.minSteps, 24),
    enabled: flag(raw?.enabled, true),
    debug: flag(raw?.debug, false),
  }
}

type AnyPart = Record<string, any>
type Memo = Map<string, string>

/** Text of a reasoning part, whichever shape the transport uses. */
function reasoningText(part: AnyPart | undefined): string {
  if (!part) return ""
  const value = part.text ?? part.reasoning ?? part.thinking ?? part.value
  if (typeof value === "string") return value
  return textOf(value)
}

export function createPruner(options?: PruneOptions, log?: (line: string) => void): Pruner {
  const opts = normalizeOptions(options)
  const dbg = (line: string) => log?.(line)
  const { keepSteps, coldAfterSteps: coldAfter, coldLines, minChars, headLines, tailLines } = opts

  let totalSaved = 0
  let rewrites = 0
  let replays = 0
  let skips = 0

  // Per-session state, keyed by sessionID. History only grows between rewrites, so a
  // stub keyed by position and content stays valid.
  const stubs = new Map<string, Memo>()
  const stubEnd = new Map<string, number>()
  const lastCutoff = new Map<string, number>()
  const oddViews = new Map<string, number>()
  const oddHead = new Map<string, string>()
  const oddLength = new Map<string, number>()
  // Recency list: insertion order is least→most recently used. Bounded to MAX_SESSIONS so
  // a long-lived process does not leak per-session state forever.
  const sessions = new Map<string, true>()

  const dropSession = (key: string): void => {
    sessions.delete(key)
    stubs.delete(key)
    stubEnd.delete(key)
    lastCutoff.delete(key)
    oddViews.delete(key)
    oddHead.delete(key)
    oddLength.delete(key)
  }

  const touch = (key: string): void => {
    if (sessions.has(key)) sessions.delete(key)
    sessions.set(key, true)
    while (sessions.size > MAX_SESSIONS) dropSession(sessions.keys().next().value as string)
  }

  const setStub = (part: AnyPart, stub: string): boolean => {
    try {
      part.result = { type: "text", value: stub }
      return true
    } catch {
      try {
        const result = part.result as { value?: unknown }
        if (Array.isArray(result.value)) result.value = [{ type: "text", text: stub }]
        else result.value = stub
        return true
      } catch {
        return false
      }
    }
  }

  // What a memo entry was built from: position, kind, tool and size. The tool-result key also
  // takes head and tail of the text, so a revert that keeps the size is not handed a stale stub.
  const resultKey = (i: number, j: number, name: string, text: string, chars: number): string =>
    `${i}:${j}:tool-result:${name}:${chars}:${text.slice(0, 24)}:${text.slice(-24)}:${hashText(text)}`

  // Elided payloads: same position and length is not enough, the body itself must match.
  const elideKey = (i: number, j: number, kind: string, tool: string, field: string, value: string): string =>
    `${i}:${j}:${kind}:${tool}:${field}:${value.length}:${hashText(value)}`

  const keysNow = (i: number, j: number, part: AnyPart | undefined): string[] => {
    if (!part) return []
    if (part.type === "tool-result") {
      const result = part.result as { value?: unknown } | undefined
      if (!result) return []
      const text = textOf(result)
      const chars = text ? text.length : sizeOf(result)
      if (chars < minChars) return []
      return [resultKey(i, j, typeof part.name === "string" ? part.name : "tool", text, chars)]
    }
    if (part.type === "reasoning") return [`${i}:${j}:reasoning::${reasoningText(part).length}`]
    if (part.type === "tool-call" || part.type === "tool") {
      const tool = String(part.name ?? part.toolName ?? part.tool ?? "")
      const input = (part.input ?? part.args) as Record<string, unknown> | undefined
      const keys: string[] = []
      for (const field of ELIDE[tool] ?? []) {
        const value = input?.[field]
        if (typeof value === "string" && value.length >= 400) keys.push(elideKey(i, j, part.type, tool, field, value))
      }
      return keys
    }
    return []
  }

  // A stub is valid while its position still holds what it was built from.
  const intact = (messages: Message[], memo: Memo): boolean => {
    for (const key of memo.keys()) {
      const first = key.indexOf(":")
      const i = Number(key.slice(0, first))
      if (i >= messages.length) continue
      const j = Number(key.slice(first + 1, key.indexOf(":", first + 1)))
      if (!keysNow(i, j, (messages[i]?.content as AnyPart[] | undefined)?.[j]).includes(key)) return false
    }
    return true
  }

  // The stub for one tool result: a previously sent one is reused as is, a new one is planned
  // once and remembered, so it never changes under the cache.
  const stubFor = (
    i: number,
    j: number,
    part: AnyPart,
    memo: Memo,
    plan: boolean,
    coldCutoff: number,
  ): { stub: string; chars: number; cold: boolean; key: string; fresh: boolean } | undefined => {
    const result = part.result as { value?: unknown } | undefined
    if (!result) return undefined
    const text = textOf(result)
    const chars = text ? text.length : sizeOf(result)
    if (chars < minChars) return undefined
    const name = typeof part.name === "string" ? part.name : "tool"
    const key = resultKey(i, j, name, text, chars)
    let stub = memo.get(key)
    let fresh = false
    if (stub === undefined) {
      if (!plan) return undefined
      stub = !text
        ? `[pruned] ${name}: ${chars} chars removed.`
        : i < coldCutoff
          ? buildColdStub(name, text, coldLines)
          : buildStub(name, text, headLines, tailLines)
      // Skip when the stub is not a real saving.
      if (stub.length > chars * 0.6) return undefined
      memo.set(key, stub)
      fresh = true
    }
    return { stub, chars, cold: i < coldCutoff, key, fresh }
  }

  // Edits messages [0, end): the memoized ones always, new ones only while rewriting.
  const apply = (
    messages: Message[],
    end: number,
    memo: Memo,
    coldCutoff: number,
    rewrite: boolean,
  ): { applied: number; cold: number } => {
    let applied = 0
    let cold = 0
    for (let i = 0; i < end; i += 1) {
      const message = messages[i]
      if (!message || !Array.isArray(message.content)) continue
      // Positions are counted on the stored content, so they mean the same on every step.
      const original = message.content as AnyPart[]
      if (message.role === "assistant") {
        // Settled reasoning: the decision is already encoded in the tool calls and results.
        if (opts.pruneReasoning) {
          const kept = original.filter((part, j) => {
            if (!part || part.type !== "reasoning") return true
            const key = `${i}:${j}:reasoning::${reasoningText(part).length}`
            if (memo.get(key) === undefined && !(rewrite && reasoningText(part).length >= 200)) return true
            memo.set(key, "")
            applied += 1
            return false
          })
          if (kept.length !== original.length) message.content = kept
        }
        // Old edit/write payloads: the change already landed, the body is dead weight.
        for (const [j, part] of original.entries()) {
          if (!part || (part.type !== "tool-call" && part.type !== "tool")) continue
          const tool = String(part.name ?? part.toolName ?? part.tool ?? "")
          const input = (part.input ?? part.args) as Record<string, unknown> | undefined
          const fields = ELIDE[tool]
          if (!fields || !input) continue
          for (const field of fields) {
            const value = input[field]
            if (typeof value !== "string" || value.length < 400) continue
            const key = elideKey(i, j, part.type, tool, field, value)
            const stub = memo.get(key) ?? (rewrite ? `[elided ${value.length} chars — already applied]` : undefined)
            if (stub === undefined) continue
            try {
              input[field] = stub
              memo.set(key, stub)
              applied += 1
            } catch {}
          }
        }
        continue
      }
      if (message.role !== "tool") continue
      for (const [j, part] of original.entries()) {
        if (!part || part.type !== "tool-result") continue
        const planned = stubFor(i, j, part, memo, rewrite, coldCutoff)
        if (!planned || !setStub(part, planned.stub)) continue
        applied += 1
        if (planned.cold) cold += 1
      }
    }
    return { applied, cold }
  }

  // What a rewrite would remove from the tool results of [0, cutoff), in request chars. Only
  // stubs not sent yet count: the sent ones are read from the cache either way. It plans what it
  // measures, so a rewrite held back must drop those plans again.
  const prunable = (messages: Message[], cutoff: number, memo: Memo, coldCutoff: number) => {
    let saving = 0
    const added: string[] = []
    for (let i = 0; i < cutoff; i += 1) {
      const message = messages[i]
      if (!message || message.role !== "tool" || !Array.isArray(message.content)) continue
      for (const [j, part] of (message.content as AnyPart[]).entries()) {
        if (!part || part.type !== "tool-result") continue
        const planned = stubFor(i, j, part, memo, true, coldCutoff)
        if (!planned || !planned.fresh) continue
        saving += Math.max(0, sizeOf(part.result) - JSON.stringify({ type: "text", value: planned.stub }).length)
        added.push(planned.key)
      }
    }
    return { saving, added }
  }

  const prune = (event: PruneEvent): PruneResult => {
    if (!(event as unknown) || typeof (event as unknown) !== "object") {
      return { action: "ignored", before: 0, after: 0, pruned: 0, cold: 0, saved: 0 }
    }
    const agent = event.agent ?? "unknown"
    const messages = (event as { messages?: unknown }).messages
    if (!Array.isArray(messages)) {
      return { action: "ignored", before: 0, after: 0, pruned: 0, cold: 0, saved: 0 }
    }
    const before = sizeOf(messages)
    // No session identity (absent, undefined or empty): state cannot be keyed per session and
    // an empty key would mix every session into one bucket, handing one session another's
    // stubs. Ignore without mutating or creating state.
    const rawSession = event.sessionID
    if (typeof rawSession !== "string" || rawSession.length === 0) {
      return { action: "ignored", before, after: before, pruned: 0, cold: 0, saved: 0 }
    }
    const sessionKey = rawSession
    const session = sessionKey.slice(-8)
    dbg(`hit agent=${agent} s=${session} messages=${messages.length}`)
    if (!opts.agents.includes(agent)) {
      return { action: "ignored", before, after: before, pruned: 0, cold: 0, saved: 0 }
    }
    // Any request that gets here uses this session; make it the most recently used one.
    touch(sessionKey)

    const finish = (action: PruneAction, applied: number, cold: number): PruneResult => {
      const after = sizeOf(messages)
      const saved = before - after
      totalSaved += saved
      if (action === "rewrite") rewrites += 1
      else if (action === "replay") replays += 1
      else if (action === "skip") skips += 1
      return { action, before, after, pruned: applied, cold, saved }
    }

    // Index of the assistant message that starts the verbatim window.
    let seen = 0
    let cutoff = 0
    let coldCutoff = 0
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role !== "assistant") continue
      seen += 1
      if (seen > keepSteps && cutoff === 0) cutoff = i
      if (coldAfter > 0 && seen > coldAfter) {
        coldCutoff = i
        break
      }
    }
    if (cutoff <= 0) return finish("replay", 0, 0)

    // Count frozen steps, so the batch gate is measured in steps, not messages.
    let frozen = 0
    let steps = 0
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i]?.role !== "assistant") continue
      steps += 1
      if (i < cutoff) frozen += 1
    }
    const memo = stubs.get(sessionKey) ?? new Map<string, string>()
    // Between rewrites the pruned prefix goes out exactly as it did last time.
    const resend = (): { applied: number; cold: number } => {
      const end = Math.min(stubEnd.get(sessionKey) ?? 0, messages.length)
      return apply(messages, end, memo, coldCutoff, false)
    }

    // One disagreeing view may be a side request built from other messages: replay what still
    // matches and keep the state. A second, longer view with the same head means the history
    // really changed (compaction, revert, branch): the memo resets. The same view again is a retry.
    if (intact(messages, memo)) {
      oddViews.delete(sessionKey)
      oddHead.delete(sessionKey)
      oddLength.delete(sessionKey)
    } else {
      const head = `${messages[0]?.role}:${sizeOf(messages[0])}`
      const grows = oddHead.get(sessionKey) === head && messages.length > (oddLength.get(sessionKey) ?? 0)
      const strikes = grows ? (oddViews.get(sessionKey) ?? 0) + 1 : 1
      oddViews.set(sessionKey, strikes)
      oddHead.set(sessionKey, head)
      oddLength.set(sessionKey, messages.length)
      dbg(`odd agent=${agent} s=${session} strike=${strikes} frozen=${frozen}`)
      if (strikes < 2) {
        const { applied, cold } = resend()
        return finish("replay", applied, cold)
      }
      dbg(`reset agent=${agent} s=${session} frozen=${frozen} last=${lastCutoff.get(sessionKey) ?? 0}`)
      memo.clear()
      stubEnd.delete(sessionKey)
      lastCutoff.delete(sessionKey)
      oddViews.delete(sessionKey)
      oddHead.delete(sessionKey)
      oddLength.delete(sessionKey)
    }

    const last = lastCutoff.get(sessionKey) ?? 0
    if (steps < opts.minSteps || frozen - last < opts.batchSteps) {
      const { applied, cold } = resend()
      return finish("replay", applied, cold)
    }

    const { saving, added } = prunable(messages, cutoff, memo, coldCutoff)
    // A rewrite is one cache miss on everything it leaves verbatim (rest), paid uncached instead
    // of from the cache. The new stubs were cached already: not sending them saves their cache
    // price on this step and on each of the next `reuseSteps` steps.
    const rest = before - saving
    if (saving * opts.cacheReadPrice * (1 + opts.reuseSteps) < rest * (1 - opts.cacheReadPrice)) {
      for (const key of added) memo.delete(key)
      const { applied, cold } = resend()
      return finish("skip", applied, cold)
    }

    lastCutoff.set(sessionKey, frozen)
    const { applied, cold } = apply(messages, cutoff, memo, coldCutoff, true)
    stubs.set(sessionKey, memo)
    stubEnd.set(sessionKey, cutoff)
    return finish("rewrite", applied, cold)
  }

  return {
    prune,
    totals: () => ({ saved: totalSaved, rewrites, replays, skips, sessions: sessions.size }),
    options: opts,
  }
}

export const __test = { buildStub, buildColdStub, clip, sizeOf, textOf }

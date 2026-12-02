import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PruneEvent, Pruner } from "../core.ts"

/** Append-only debug log; a no-op unless enabled, and never throws into the host. */
export function createLogger(enabled: boolean): (line: string) => void {
  if (!enabled) return () => {}
  const file = join(tmpdir(), "chaff.log")
  return (line) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
    } catch {}
  }
}

/** The slice of the OpenCode plugin context this adapter needs. */
export interface HookHost {
  readonly session: { hook: (...args: any[]) => any }
}

/**
 * Registers the pruner on the outgoing-request hook. Registration runs inside the host's request
 * path, so a failure is logged rather than thrown.
 */
export async function install(ctx: HookHost, pruner: Pruner, log?: (line: string) => void): Promise<void> {
  const sink = log ?? createLogger(pruner.options.debug)
  try {
    await ctx.session.hook("context", (input: unknown) => pruner.prune(input as PruneEvent))
  } catch (error) {
    sink(`hook registration failed: ${String(error)}`)
    console.error("[chaff] hook registration failed", error)
  }
}

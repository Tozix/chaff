import { Plugin } from "@opencode/plugin"
import { createPruner } from "./core.ts"
import type { PruneOptions } from "./core.ts"
import { createLogger, install } from "./adapters/opencode.ts"

export { createPruner }
export type { PruneAction, PruneEvent, PruneOptions, PruneResult, Pruner } from "./core.ts"

/**
 * OpenCode loads the default export. Options come from the plugin config; everything else lives
 * in core.ts so a proxy adapter can reuse it unchanged.
 */
export default Plugin.define({
  id: "chaff",
  async setup(ctx) {
    const options = { ...(ctx.options as PruneOptions) }
    if (options.enabled === false) return
    const log = createLogger(options.debug === true)
    const pruner = createPruner(options, log)
    await install(ctx, pruner, log)
  },
})

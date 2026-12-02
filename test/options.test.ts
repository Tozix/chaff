import { test } from "node:test"
import assert from "node:assert/strict"
import { createPruner, type Message, type PruneOptions } from "../src/core.ts"

/** History of `steps` assistant turns, each followed by a tool result of `size` chars. */
function history(steps: number, size: number): Message[] {
  const messages: Message[] = []
  for (let s = 0; s < steps; s += 1) {
    messages.push({ role: "assistant", content: [{ type: "text", text: `step ${s}` }] })
    messages.push({
      role: "tool",
      content: [{ type: "tool-result", name: "read", result: { value: "x".repeat(size) } }],
    })
  }
  return messages
}

const result = (messages: Message[], step: number): any =>
  (messages[step * 2 + 1].content as any[])[0].result.value

/** Options that force a rewrite whenever the gates let one through. */
const alwaysRewrite: PruneOptions = { minSteps: 0, batchSteps: 1, cacheReadPrice: 1, reuseSteps: 0 }

test("fractional head/tail lines are floored and do not crash the prune", () => {
  const pruner = createPruner({ ...alwaysRewrite, headLines: 2.7, tailLines: 1.5 })
  assert.equal(pruner.options.headLines, 2)
  assert.equal(pruner.options.tailLines, 1)
  const messages = history(12, 2000)
  const out = pruner.prune({ agent: "build", sessionID: "s1", messages })
  assert.ok(out.action === "rewrite", out.action)
  assert.ok(String(result(messages, 0)).includes("[pruned] read:"), result(messages, 0))
})

test("Infinity is rejected in favour of the defaults/bounds and never crashes", () => {
  const pruner = createPruner({ ...alwaysRewrite, tailLines: Infinity, headLines: Infinity, coldLines: Infinity })
  assert.equal(pruner.options.tailLines, 10_000)
  assert.equal(pruner.options.headLines, 10_000)
  assert.equal(pruner.options.coldLines, 10_000)
  const messages = history(12, 2000)
  assert.doesNotThrow(() => pruner.prune({ agent: "build", sessionID: "s1", messages }))
})

test("NaN uses defaults and batchSteps keeps its minimum of 1", () => {
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: NaN, minSteps: NaN, batchSteps: 0 })
  assert.equal(pruner.options.keepSteps, 8)
  assert.equal(pruner.options.minSteps, 24)
  assert.equal(pruner.options.batchSteps, 1)
  const messages = history(12, 2000)
  assert.doesNotThrow(() => pruner.prune({ agent: "build", sessionID: "s1", messages }))
})

test("cacheReadPrice is clamped to 0..1", () => {
  assert.equal(createPruner({ cacheReadPrice: 5 }).options.cacheReadPrice, 1)
  assert.equal(createPruner({ cacheReadPrice: -1 }).options.cacheReadPrice, 0)
  assert.equal(createPruner({ cacheReadPrice: NaN }).options.cacheReadPrice, 0.2)
})

test("negative minChars becomes 0 and every result is eligible", () => {
  const pruner = createPruner({ ...alwaysRewrite, minChars: -100 })
  assert.equal(pruner.options.minChars, 0)
  const messages = history(12, 2000)
  pruner.prune({ agent: "build", sessionID: "s1", messages })
  assert.ok(String(result(messages, 0)).includes("[pruned] read:"), result(messages, 0))
})

test("enabled as a non-boolean falls back to the default true", () => {
  const pruner = createPruner({ ...alwaysRewrite, enabled: "no" as unknown as boolean })
  assert.equal(pruner.options.enabled, true)
  const messages = history(12, 2000)
  const out = pruner.prune({ agent: "build", sessionID: "s1", messages })
  assert.notEqual(out.action, "ignored")
  assert.ok(String(result(messages, 0)).includes("[pruned] read:"), result(messages, 0))
})

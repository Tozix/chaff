import { test } from "node:test"
import assert from "node:assert/strict"
import plugin from "../src/index.ts"
import { createPruner, __test, type Message, type PruneOptions } from "../src/core.ts"

const { sizeOf } = __test

/** History of `steps` assistant turns, each followed by a tool result of `size` chars. */
function history(steps: number, size: number | string, name = "read"): Message[] {
  const messages: Message[] = []
  for (let s = 0; s < steps; s += 1) {
    messages.push({ role: "assistant", content: [{ type: "text", text: `step ${s}` }] })
    messages.push({
      role: "tool",
      content: [{ type: "tool-result", name, result: { value: typeof size === "number" ? "x".repeat(size) : size } }],
    })
  }
  return messages
}

const result = (messages: Message[], step: number): any => (messages[step * 2 + 1].content as any[])[0].result.value
const clone = <T>(value: T): T => structuredClone(value)

/** Options that force a rewrite whenever the gates let one through. */
const alwaysRewrite: PruneOptions = { minSteps: 0, batchSteps: 1, cacheReadPrice: 1, reuseSteps: 0 }

test("non-array messages return ignored instead of throwing", () => {
  const pruner = createPruner()
  const events: unknown[] = [
    undefined,
    null,
    {},
    { messages: null },
    { messages: undefined },
    { messages: "nope" },
    { messages: { 0: "fake" } },
    { agent: "build", messages: 42 },
  ]
  for (const event of events) {
    const out = pruner.prune({ sessionID: "s1", ...(event as any) })
    assert.equal(out.action, "ignored", JSON.stringify(event))
    assert.equal(out.before, 0)
    assert.equal(out.after, 0)
    assert.equal(out.saved, 0)
    assert.equal(out.pruned, 0)
  }
})

test("malformed parts and missing fields are skipped, pruner keeps going", () => {
  const messages: any[] = [
    { role: "assistant", content: [null, 42, { type: "reasoning" }, { type: "tool-call" }] },
    {
      role: "tool",
      content: [
        null,
        { type: "tool-result", name: "read" }, // no result
        { type: "tool-result", name: "read", result: {} }, // result without value
        { type: "tool-result", name: "read", result: { value: null } },
        { type: "tool-result", name: "read", result: { value: [null, 3, { text: "t" }] } },
      ],
    },
    { role: "tool" }, // content missing
    { role: "tool", content: "not-an-array" }, // content not an array
  ]
  const malformed = messages.length
  messages.push(...history(30, 2000))
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const out = pruner.prune({ agent: "build", sessionID: "s1", messages })
  assert.equal(out.action, "rewrite")
  const firstValid = (messages[malformed + 1].content as any[])[0].result.value as string
  assert.ok(firstValid.includes("[pruned] read:"), "valid result after malformed ones still stubbed")
})

test("8 MB tool result stubs under the 1200-char cap without throwing", () => {
  const messages = history(12, 2000)
  ;(messages[1].content as any[])[0].result.value = "x".repeat(8_000_000)
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const started = performance.now()
  const out = pruner.prune({ agent: "build", sessionID: "s1", messages })
  const elapsed = performance.now() - started
  const stub = result(messages, 0) as string
  assert.equal(out.action, "rewrite")
  assert.ok(stub.startsWith("[pruned] read:"), stub.slice(0, 40))
  assert.ok(stub.length <= 1201, `stub ${stub.length}`)
  assert.ok(elapsed < 5000, `took ${Math.round(elapsed)}ms`)
})

test("minChars boundary: exactly 1200 chars is pruned, 1199 is not", () => {
  const at = history(12, 1200)
  assert.equal(createPruner({ ...alwaysRewrite, keepSteps: 8 }).prune({ agent: "build", sessionID: "s1", messages: at }).action, "rewrite")
  assert.match(result(at, 0), /^\[pruned\] read:/, "1200 == minChars is pruned (>= semantics)")

  const below = history(12, 1199)
  createPruner({ ...alwaysRewrite, keepSteps: 8 }).prune({ agent: "build", sessionID: "s1", messages: below })
  assert.equal(result(below, 0), "x".repeat(1199), "1199 < minChars untouched")
})

test("coldAfterSteps boundary: last cold result cold, next one warm", () => {
  const messages = history(30, 2000)
  createPruner({ ...alwaysRewrite, keepSteps: 8, coldAfterSteps: 24 }).prune({ agent: "build", sessionID: "s1", messages })
  assert.ok(result(messages, 4).includes("cold — re-run if needed"), "step 4 is the last cold result")
  assert.ok(!result(messages, 5).includes("cold — re-run if needed"), "step 5 is warm")
  assert.match(result(messages, 5), /^\[pruned\] read:/, "step 5 still stubbed warm")
})

test("guard boundary: exact equality rewrites (>= semantics)", () => {
  const base = history(30, 2000)
  const probe = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const probeOut = probe.prune({ agent: "build", sessionID: "s1", messages: clone(base) })
  // Only tool stubs changed, so the rewrite removed exactly `saving` chars.
  const saving = probeOut.before - probeOut.after
  assert.ok(saving > 0)
  // With cacheReadPrice 0.5 and reuseSteps 1: LHS = saving*0.5*2 = saving.
  // Set the leftover (rest) to 2*saving so RHS = rest*0.5 = saving exactly.
  const targetBefore = 3 * saving
  const messages = clone(base)
  const content = messages[0].content as any[]
  content.push({ type: "text", text: "a" })
  const overhead = sizeOf(messages) - probeOut.before - 1
  content[content.length - 1] = { type: "text", text: "a".repeat(targetBefore - probeOut.before - overhead) }
  assert.equal(sizeOf(messages), targetBefore, "constructed exact boundary")

  const pruner = createPruner({ minSteps: 0, batchSteps: 1, keepSteps: 8, cacheReadPrice: 0.5, reuseSteps: 1 })
  const out = pruner.prune({ agent: "build", sessionID: "s1", messages })
  assert.equal(out.action, "rewrite", "equality must not be skipped")
  assert.equal(out.saved, saving)
})

test("odd-view reset rebuilds stubs from the changed text", () => {
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const base = history(30, 2000)
  const first = clone(base)
  assert.equal(pruner.prune({ agent: "build", sessionID: "s1", messages: first }).action, "rewrite")
  const oldStub = result(first, 0) as string

  const odd = clone(base)
  ;(odd[1].content as any[])[0].result.value = "y".repeat(1500)
  assert.equal(pruner.prune({ agent: "build", sessionID: "s1", messages: odd }).action, "replay")

  const grown = history(31, 2000)
  ;(grown[1].content as any[])[0].result.value = "y".repeat(1500)
  assert.equal(pruner.prune({ agent: "build", sessionID: "s1", messages: grown }).action, "rewrite")

  const newStub = result(grown, 0) as string
  assert.notEqual(newStub, oldStub, "memo cleared: stub rebuilt from new content")
  assert.match(newStub, /1500 chars/, newStub)
})

test("undefined agent is ignored and messages stay deep-equal", () => {
  const pruner = createPruner()
  const original = history(30, 2000)
  const messages = clone(original)
  const out = pruner.prune({ sessionID: "s1", messages } as any)
  assert.equal(out.action, "ignored")
  assert.equal(out.saved, 0)
  assert.equal(out.before, out.after)
  assert.deepEqual(messages, original)
})

test("replay with reasoning and elided input is byte-identical", () => {
  const base = history(30, 2000)
  ;(base[0].content as any[]).unshift({ type: "reasoning", text: "r".repeat(300) })
  ;(base[0].content as any[]).push({ type: "tool-call", name: "write", input: { content: "c".repeat(500) } })
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })

  const first = clone(base)
  assert.equal(pruner.prune({ agent: "build", sessionID: "s1", messages: first }).action, "rewrite")
  const second = clone(base)
  assert.equal(pruner.prune({ agent: "build", sessionID: "s1", messages: second }).action, "replay")

  assert.equal(JSON.stringify(second), JSON.stringify(first), "replay reproduces reasoning removal and elision")
  assert.ok(!JSON.stringify(second).includes('"reasoning"'), "reasoning stays removed")
  assert.ok(JSON.stringify(second).includes("[elided 500 chars"), "input stays elided")
})

test("enabled:false leaves the context hook unregistered", async () => {
  const off: string[] = []
  await (plugin as any).setup({
    options: { enabled: false },
    session: { hook: (name: string) => off.push(name) },
  })
  assert.deepEqual(off, [], "no hook when disabled")

  const on: string[] = []
  await (plugin as any).setup({
    options: {},
    session: { hook: (name: string) => on.push(name) },
  })
  assert.deepEqual(on, ["context"], "hook registered when enabled")
})

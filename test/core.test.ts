import { test } from "node:test"
import assert from "node:assert/strict"
import { createPruner, __test, type Message, type PruneOptions } from "../src/core.ts"

const { buildStub, buildColdStub, clip } = __test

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

test("buildStub keeps head and tail, reports omitted count", () => {
  const text = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n")
  const stub = buildStub("read", text, 12, 3)
  assert.match(stub, /^\[pruned\] read:/)
  assert.ok(stub.includes("[15 lines omitted]"), stub)
  assert.ok(stub.includes("line0"), "head kept")
  assert.ok(stub.includes("line11"), "head kept")
  assert.ok(stub.includes("line27"), "tail kept")
  assert.ok(stub.includes("line29"), "tail kept")
  assert.ok(!stub.includes("line20"), "middle dropped")
})

test("buildStub caps at 1200 chars", () => {
  const text = Array.from({ length: 5000 }, () => "x".repeat(50)).join("\n")
  const stub = buildStub("read", text, 12, 3)
  assert.ok(stub.length <= 1201, `stub ${stub.length}`)
})

test("clip cuts a 400-char line to 160 plus ellipsis", () => {
  const line = "x".repeat(400)
  const out = clip(line)
  assert.equal(out.length, 161)
  assert.ok(out.endsWith("…"))
})

test("buildColdStub keeps only coldLines and drops blank heads", () => {
  const text = "\n\nfirst\nsecond\nthird\nfourth"
  const stub = buildColdStub("read", text, 3)
  assert.ok(stub.includes("cold — re-run if needed"), stub)
  assert.ok(stub.includes("first"))
  assert.ok(!stub.includes("second"), "only coldLines kept")
  assert.ok(!stub.startsWith("\n"), "blank heads dropped")
})

test("createPruner normalizes defaults", () => {
  const pruner = createPruner()
  assert.deepEqual(pruner.options, {
    agents: ["lead", "build", "general", "tester"],
    keepSteps: 8,
    coldAfterSteps: 24,
    coldLines: 3,
    minChars: 1200,
    headLines: 12,
    tailLines: 3,
    batchSteps: 8,
    pruneReasoning: true,
    cacheReadPrice: 0.2,
    reuseSteps: 16,
    minSteps: 24,
    enabled: true,
    debug: false,
  })
  assert.equal(createPruner({ coldAfterSteps: 5 }).options.coldAfterSteps, 0)
})

test("keeps newest keepSteps assistant steps verbatim", () => {
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const messages = history(12, 2000)
  pruner.prune({ agent: "build", messages })
  assert.ok(result(messages, 0).includes("[pruned] read:"), "oldest stubbed")
  assert.ok(result(messages, 2).includes("[pruned] read:"), "older stubbed")
  for (let s = 4; s < 12; s += 1) assert.equal(result(messages, s), "x".repeat(2000), `step ${s} kept`)
})

test("cold stub after coldAfterSteps", () => {
  const pruner = createPruner({ ...alwaysRewrite, coldAfterSteps: 24 })
  const messages = history(30, 2000)
  pruner.prune({ agent: "build", messages })
  assert.ok(result(messages, 0).includes("cold — re-run if needed"), result(messages, 0))
})

test("minChars leaves small results alone", () => {
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const messages = history(12, 500)
  pruner.prune({ agent: "build", messages })
  assert.equal(result(messages, 0), "x".repeat(500))
})

test("stub skipped when not a real saving", () => {
  const text = Array.from({ length: 13 }, () => "x".repeat(100)).join("\n")
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const messages = history(12, text)
  pruner.prune({ agent: "build", messages })
  assert.equal(result(messages, 0), text)
})

test("replay is byte-identical", () => {
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const original = history(20, 2000)
  const first = clone(original)
  pruner.prune({ agent: "build", sessionID: "s1", messages: first })
  const second = clone(original)
  pruner.prune({ agent: "build", sessionID: "s1", messages: second })
  assert.deepEqual(second, first)
})

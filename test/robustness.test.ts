import { test } from "node:test"
import assert from "node:assert/strict"
import { createPruner, __test, type Message, type PruneOptions } from "../src/core.ts"

const { buildStub, clip } = __test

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

/** The pre-refactor implementation: materializes every line with split("\n"). */
function refStub(name: string, text: string, headLines: number, tailLines: number): string {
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
  return body.length > 1200 ? `${body.slice(0, 1200)}…` : body
}

// F1: the streaming scan must produce byte-identical output to the old split(), edge cases included.
test("buildStub is byte-identical to the split() reference", () => {
  const texts = [
    "",
    "a",
    "a\n",
    "a\nb",
    "\n\nfirst\nsecond\nthird\nfourth",
    Array.from({ length: 5 }, (_, i) => `l${i}`).join("\n"), // fewer lines than head+tail (overlap)
    Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n"),
    Array.from({ length: 5000 }, () => "x".repeat(50)).join("\n"),
    `${"y".repeat(400)}\nshort\n${"z".repeat(400)}`,
    "\n".repeat(17),
  ]
  for (const text of texts) {
    for (const [head, tail] of [[12, 3], [3, 3], [0, 3], [12, 0], [12, 5]]) {
      assert.equal(buildStub("read", text, head, tail), refStub("read", text, head, tail), `text=${JSON.stringify(text.slice(0, 20))} head=${head} tail=${tail}`)
    }
  }
})

// F1: two million newlines must not allocate one array element per line; stays small and fast.
test("buildStub handles 2M newlines under the cap and under 2s", () => {
  const text = "\n".repeat(2_000_000)
  const started = performance.now()
  const stub = buildStub("read", text, 12, 3)
  const elapsed = performance.now() - started
  assert.ok(stub.length <= 1201, `stub ${stub.length}`)
  assert.ok(stub.includes("2000001 lines"), stub.slice(0, 80))
  assert.ok(elapsed < 2000, `took ${Math.round(elapsed)}ms`)
})

// F2: a one-character change in the middle (same length) must not reuse the old stub.
test("middle-character change with same length invalidates the tool-result memo", () => {
  const size = 3000
  const base = "x".repeat(size)
  const firstText = `${base.slice(0, 1500)}M${base.slice(1501)}`
  const secondText = `${base.slice(0, 1500)}N${base.slice(1501)}`
  assert.equal(firstText.length, size)
  assert.equal(secondText.length, size)

  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const a = history(12, 3000)
  ;(a[1].content as any[])[0].result.value = firstText
  assert.equal(pruner.prune({ agent: "build", sessionID: "s1", messages: a }).action, "rewrite")
  const oldStub = result(a, 0) as string
  assert.ok(oldStub.includes("[pruned]"), oldStub.slice(0, 40))

  const b = history(12, 3000)
  ;(b[1].content as any[])[0].result.value = secondText
  pruner.prune({ agent: "build", sessionID: "s1", messages: b })
  // The changed result must survive untouched, not be swapped for the stale stub.
  assert.equal(result(b, 0), secondText, "changed middle char kept, stale stub not applied")
})

// F3: sessions are bounded by MAX_SESSIONS (64).
test("session state is capped at 64 sessions", () => {
  const pruner = createPruner()
  for (let k = 0; k < 100; k += 1) {
    pruner.prune({ agent: "build", sessionID: `s${k}`, messages: history(10, 2000) })
  }
  assert.equal(pruner.totals().sessions, 64)
})

// F3: an event with an explicitly empty session id is ignored and creates no state.
test("empty sessionID is ignored without mutating or creating state", () => {
  const pruner = createPruner({ ...alwaysRewrite })
  const original = history(30, 2000)
  const messages = clone(original)
  const out = pruner.prune({ agent: "build", sessionID: "", messages })
  assert.equal(out.action, "ignored")
  assert.equal(out.saved, 0)
  assert.equal(out.pruned, 0)
  assert.equal(out.before, out.after)
  assert.deepEqual(messages, original)
  assert.equal(pruner.totals().sessions, 0)
})

// F3: a missing/undefined session id is ignored just like an empty one — no state, no mutation.
test("undefined sessionID is ignored without mutating or creating state", () => {
  const pruner = createPruner({ ...alwaysRewrite })
  const original = history(30, 2000)
  const messages = clone(original)
  const out = pruner.prune({ agent: "build", sessionID: undefined, messages })
  assert.equal(out.action, "ignored")
  assert.equal(out.saved, 0)
  assert.equal(out.before, out.after)
  assert.deepEqual(messages, original)
  assert.equal(pruner.totals().sessions, 0)
})

// F3: an evicted session starts over; it is not handed its old stubs.
test("evicted session does not get its old stubs", () => {
  const pruner = createPruner({ ...alwaysRewrite, keepSteps: 8 })
  const first = history(30, 2000)
  assert.equal(pruner.prune({ agent: "build", sessionID: "first", messages: first }).action, "rewrite")
  const oldStub = result(first, 0) as string
  assert.ok(oldStub.includes("[pruned]"), oldStub.slice(0, 40))

  // 64 more sessions push "first" out (65th unique id evicts the oldest).
  for (let k = 0; k < 64; k += 1) {
    pruner.prune({ agent: "build", sessionID: `x${k}`, messages: history(10, 2000) })
  }
  assert.equal(pruner.totals().sessions, 64)

  // Return to "first" with the step-0 result changed: if its memo survived, this would be an
  // odd view (replay). Fresh state instead lets it rewrite from the current text.
  const again = history(30, 2000)
  ;(again[1].content as any[])[0].result.value = "n".repeat(2000)
  const out = pruner.prune({ agent: "build", sessionID: "first", messages: again })
  assert.equal(out.action, "rewrite", "evicted session rebuilt state instead of replaying old memo")
  const freshStub = result(again, 0) as string
  assert.notEqual(freshStub, oldStub, "old stub not reused")
  assert.ok(freshStub.includes("n".repeat(160)), "fresh stub built from the current text")
})

import { test } from "node:test"
import assert from "node:assert/strict"
import { createPruner, __test } from "../src/core.ts"

const { buildStub, buildColdStub, clip } = __test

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

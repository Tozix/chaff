import { test } from "node:test"
import assert from "node:assert/strict"
import plugin, { createPruner } from "../src/index.ts"
import { install } from "../src/adapters/opencode.ts"

test("plugin id is chaff", () => {
  assert.equal((plugin as { id: string }).id, "chaff")
})

test("adapter module exports createPruner", () => {
  assert.equal(typeof createPruner, "function")
})

function fakeHost() {
  const calls: Array<{ name: string; callback: (input: unknown) => unknown }> = []
  const ctx = {
    session: {
      hook: (name: string, callback: (input: unknown) => unknown) => {
        calls.push({ name, callback })
        return undefined
      },
    },
  }
  return { ctx, calls }
}

test("hook ignores malformed messages", async () => {
  const { ctx, calls } = fakeHost()
  await install(ctx, createPruner({ minSteps: 0, batchSteps: 1, keepSteps: 0 }), () => {})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "context")
  const hook = calls[0].callback
  const inputs: unknown[] = [
    undefined,
    null,
    { agent: "build", messages: "nope" },
    { agent: "build", messages: [{ role: "tool", content: "bad" }] },
    {
      agent: "build",
      sessionID: "s1",
      messages: [
        { role: "assistant", content: "bad" },
        {
          role: "tool",
          content: [
            null,
            { type: "tool-result", name: "read", result: undefined },
            { type: "tool-result", name: "read", result: { type: "text", value: "x".repeat(2000) } },
          ],
        },
        { role: "assistant", content: "bad2" },
      ],
    },
  ]
  for (const input of inputs) {
    assert.doesNotThrow(() => hook(input))
  }
})

test("hook registration logs failure", async () => {
  const lines: string[] = []
  const ctx = {
    session: {
      hook: () => {
        throw new Error("boom")
      },
    },
  }
  await install(ctx, createPruner(), (line) => lines.push(line))
  assert.ok(lines.some((line) => line.includes("hook registration failed")), lines.join("\n"))
})

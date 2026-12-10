// pi-goal-list-loop-audit — v0.25.1
// tests/loop-finish.test.ts
//
// Stuck-detection rework contract item 7: /loop finish [reason] ends the
// loop with stopReason "completed: <reason>". Exercise the registered
// command and check the operator-facing completion entry.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { loopFinishStopReason } from "../extensions/goal-loop-forever.ts";
import { readGoalRuntimeSource } from "./harness/goal-source.js";
import activate, { __testOnlyResetProcessState } from "../extensions/loops/goal.js";
import { readState } from "../extensions/goal-loop-core.js";
import { MockPi, makeMockCtx, tmpCwd } from "./harness/mock-pi.js";

const goalSrc = readGoalRuntimeSource();
const loopSrc = fs.readFileSync(path.resolve("extensions", "goal-loop.ts"), "utf-8"); // decomposition step 2

test("loopFinishStopReason: cmdLoop('finish audit clean') → 'completed: audit clean' (item 7)", () => {
  assert.equal(loopFinishStopReason("audit clean"), "completed: audit clean");
  assert.equal(loopFinishStopReason(""), "completed: finished by user");
  assert.equal(loopFinishStopReason(undefined), "completed: finished by user");
  assert.equal(loopFinishStopReason("  padded  "), "completed: padded");
  // Never one of the other stop kinds:
  assert.ok(!loopFinishStopReason("x").startsWith("stuck"));
  assert.ok(!loopFinishStopReason("x").startsWith("plateau"));
  assert.ok(!/stopped by user/.test(loopFinishStopReason("x")));
});

test("/loop finish durably ends a bounded loop with the operator's reason and stays in help", async () => {
  const cwd = tmpCwd(), pi = new MockPi(), ctx = makeMockCtx(cwd);
  activate(pi.api);
  try {
    await pi.fire("session_start", { reason: "startup" }, ctx);
    await pi.command("loop", "start Build a disposable fixture max=4", ctx);
    assert.equal(readState(cwd).loop?.active, true);
    await pi.command("loop", "finish audit clean", ctx);
    const loop = readState(cwd).loop;
    assert.equal(loop?.active, false);
    assert.equal(loop.stopReason, "completed: audit clean");
    assert.match(goalSrc, /\["finish", "end the loop cleanly/);
  } finally {
    await pi.fire("session_shutdown", { reason: "test-end" }, ctx);
    __testOnlyResetProcessState();
  }
});

test("branch-mode resume refuses to commit from the original branch", () => {
  assert.match(loopSrc, /loop_resume_blocked_wrong_branch/);
  assert.match(loopSrc, /branch mode requires HEAD on \$\{stored\.branchName\}/);
});

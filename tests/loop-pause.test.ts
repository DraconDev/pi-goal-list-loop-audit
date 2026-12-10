// pi-goal-list-loop-audit — v0.38.27 (ported from Bjynt's PR #46)
//
// /loop pause is a soft-hold parallel to /goal pause and /glla pause: the
// loop stops firing iterations but stays in a held, resumable state. NO
// finishLoopGit, NO hard-stop ledger. /loop resume picks it up via the
// RESUMABLE_STOP predicate.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { readGoalRuntimeSource } from "./harness/goal-source.js";
import activate, { __testOnlyResetProcessState } from "../extensions/loops/goal.js";
import { loopTimerPending } from "../extensions/goal-loop.js";
import { readState } from "../extensions/goal-loop-core.js";
import { MockPi, makeMockCtx, tmpCwd } from "./harness/mock-pi.js";

const goalSrc = readGoalRuntimeSource();
const loopSrc = fs.readFileSync(path.resolve("extensions", "goal-loop.ts"), "utf-8"); // decomposition step 2

test("/loop pause clears the scheduled tick and holds the same iteration without a terminal record", async () => {
  const cwd = tmpCwd(), pi = new MockPi(), ctx = makeMockCtx(cwd);
  activate(pi.api);
  try {
    await pi.fire("session_start", { reason: "startup" }, ctx);
    await pi.command("loop", "start Build a disposable fixture max=4", ctx);
    const before = readState(cwd).loop!;
    assert.equal(before.active, true);
    assert.equal(loopTimerPending(), true, "the active loop has a scheduled wake to clear");
    await pi.command("loop", "pause", ctx);
    const paused = readState(cwd).loop!;
    assert.equal(loopTimerPending(), false);
    assert.equal(paused.active, false);
    assert.match(paused.stopReason!, /paused by user/);
    assert.equal(paused.iteration, before.iteration);
    const events = fs.readFileSync(path.join(cwd, ".pi-glla", "active.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).type);
    assert.ok(events.includes("loop_paused"));
    assert.ok(!events.includes("loop_stopped"));
    await pi.command("loop", "resume", ctx);
    assert.equal(readState(cwd).loop?.active, true);
  } finally {
    await pi.fire("session_shutdown", { reason: "test-end" }, ctx);
    __testOnlyResetProcessState();
  }
});

test("v0.38.27: /loop pause is registered in the help completions", () => {
  assert.match(goalSrc, /\["pause", "hold the active loop/);
});

test("v0.38.27: RESUMABLE_STOP matches the pause stopReason so /loop resume picks it up", () => {
  // The predicate must include the new prefix; /loop resume reads it to
  // decide whether the held loop is user-resumable.
  assert.match(
    loopSrc,
    /!!r\?\.startsWith\("paused by user \(\/loop pause\)"\)/,
    "RESUMABLE_STOP recognizes the pause stopReason",
  );
});

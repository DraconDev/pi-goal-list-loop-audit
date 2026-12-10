import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import activate, { __testOnlyResetProcessState } from "../extensions/loops/goal.js";
import { appendStateSnapshot, archivedGoalPath, goalStateTransactionPath, queueItemPath, readGoalStateTransaction, readState, writeQueueItemFile } from "../extensions/goal-loop-core.js";
import { HELD_ON_RESTORE } from "../extensions/goal-loop-forever.js";
import { replaceState, state } from "../extensions/goal-state.js";
import { MockPi, makeMockCtx, seedGoal, seedLoop, seedState, tmpCwd } from "./harness/mock-pi.js";

afterEach(() => __testOnlyResetProcessState());

for (const storedClaim of [false, true]) {
  test(`registered resume refuses a real transaction write failure and reloads for retry (stored claim=${storedClaim})`, async () => {
    const cwd = tmpCwd();
    const pendingCompletion = storedClaim ? {
      completionSummary: "Outcome: repaired. Changed: gate. Evidence: regression. Tests: passed. Unresolved: none. Next: none.",
      verificationSummary: "regression passes", phase: "parked", claimedAt: new Date().toISOString(),
    } : undefined;
    seedState(cwd, { goal: seedGoal({ id: "resume-refusal", status: "paused", objective: "Implement durable admission", pauseKind: "decision", pauseReason: "needs approval", pendingCompletion }) });
    const pi = new MockPi(); activate(pi.api);
    const ctx = makeMockCtx(cwd, { sessionManager: { name: "resume-refusal" } });
    await pi.fire("session_start", { reason: "startup" }, ctx);
    const obstacle = goalStateTransactionPath(cwd);
    fs.mkdirSync(obstacle);
    const result = await pi.runTool("resume_goal", { reason: "approval supplied" }, ctx);
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Resume could not be saved/);
    const saved = readState(cwd);
    assert.equal(saved.goal?.status, "paused");
    assert.equal(state.goal?.status, "paused");
    assert.equal(!!saved.goal?.pendingCompletion, storedClaim);
    assert.doesNotMatch(fs.readFileSync(path.join(cwd, ".pi-glla", "active.jsonl"), "utf8"), /"goal_resumed"|"audit_started"/);
    assert.ok(!ctx.ui.notifies.some(notice => /Resuming the stored completion claim|Resumed goal/.test(notice.message)));
    fs.rmdirSync(obstacle);
    if (storedClaim) {
      // An independent explicit supervisor freeze keeps startup from doing
      // its normally permitted stored-claim retry after storage is repaired.
      replaceState({ ...state, supervisorPausedAt: Date.now() });
      assert.equal(appendStateSnapshot(cwd, state), true);
    }
    await pi.fire("session_shutdown", { reason: "test-end" }, ctx);
    __testOnlyResetProcessState();
    const next = new MockPi(); activate(next.api);
    const nextCtx = makeMockCtx(cwd, { sessionManager: { name: "resume-reload" } });
    try {
      await next.fire("session_start", { reason: "startup" }, nextCtx);
      assert.equal(readState(cwd).goal?.status, "paused", "restart preserves the refused pause");
      // The no-claim case proves a real durable retry without launching a
      // provider-backed auditor in this hermetic fixture.
      if (!storedClaim) {
        const retried = await next.runTool("resume_goal", { reason: "storage repaired" }, nextCtx);
        assert.notEqual(retried.isError, true);
        assert.equal(readState(cwd).goal?.status, "active");
        assert.match(fs.readFileSync(path.join(cwd, ".pi-glla", "active.jsonl"), "utf8"), /"goal_resumed"/);
      }
    } finally { await next.fire("session_shutdown", { reason: "test-end" }, nextCtx); }
  });
}

for (const failedWrite of ['transaction', 'journal'] as const) {
  test(`list promotion preserves exactly one copy of the selected item when the ${failedWrite} write fails`, async () => {
    const cwd = tmpCwd();
    const first = { id: 'queue-first', objective: 'Write the first phase artifact', addedAt: new Date().toISOString(), queueOrder: 1 };
    const second = { id: 'queue-second', objective: 'Write the second phase artifact', addedAt: first.addedAt, queueOrder: 2 };
    seedState(cwd, { goal: null, list: [first, second] });
    for (const item of [first, second]) assert.equal(writeQueueItemFile(cwd, item).wrote, true);
    // Preserve the saved queue, without requiring the default carryover
    // policy to write a separate snapshot before promotion is attempted.
    fs.writeFileSync(path.join(cwd, '.pi-glla', 'settings.json'), JSON.stringify({ carryover: 'resume' }));
    const pi = new MockPi(); activate(pi.api);
    const ctx = makeMockCtx(cwd, { sessionManager: { name: 'promotion-refusal' } });
    await pi.fire('session_start', { reason: 'startup' }, ctx);
    const ledger = path.join(cwd, '.pi-glla', 'active.jsonl');
    const obstacle = failedWrite === 'transaction' ? goalStateTransactionPath(cwd) : ledger;
    if (failedWrite === 'journal') fs.renameSync(ledger, `${ledger}.saved`);
    fs.mkdirSync(obstacle);
    try {
      await pi.command('list', 'next', ctx);
      if (failedWrite === 'transaction') {
        assert.equal(state.goal, null, 'no durable successor was admitted');
        assert.deepEqual(state.list?.map(item => item.id), [first.id, second.id]);
        assert.ok(fs.existsSync(queueItemPath(cwd, first.id)), 'the unpromoted item remains recoverable');
      } else {
        assert.equal(state.goal?.objective, first.objective);
        assert.equal(readGoalStateTransaction(cwd)?.state.goal?.id, state.goal?.id, 'successor commit point landed');
        assert.deepEqual(state.list?.map(item => item.id), [second.id], 'a committed successor must not re-enter the queue');
        assert.equal(fs.existsSync(queueItemPath(cwd, first.id)), false);
      }
    } finally {
      fs.rmdirSync(obstacle);
      if (failedWrite === 'journal') fs.renameSync(`${ledger}.saved`, ledger);
      await pi.fire('session_shutdown', { reason: 'test-end' }, ctx);
    }
    const saved = readState(cwd);
    assert.equal(saved.goal?.objective, failedWrite === 'journal' ? first.objective : undefined);
    assert.deepEqual(saved.list?.map(item => item.id), failedWrite === 'journal' ? [second.id] : [first.id, second.id]);
  });
}

for (const command of ['pause', 'stop', 'finish', 'start Write another fixture']) {
  test(`loop ${command} does not claim a transition when its journal refuses the write`, async () => {
    const cwd = tmpCwd();
    const previous = command.startsWith('start') ? seedLoop({ active: false, stopReason: 'stopped by user', target: 'Previous fixture' }) : undefined;
    seedState(cwd, { goal: null, loop: previous });
    const pi = new MockPi(); activate(pi.api);
    const ctx = makeMockCtx(cwd, { sessionManager: { name: 'loop-transition-refusal' } });
    await pi.fire('session_start', { reason: 'startup' }, ctx);
    if (!previous) await pi.command('loop', 'start Write a fixture measure=none max=2', ctx);
    const before = readState(cwd).loop;
    const beforeLive = state.loop;
    const ledger = path.join(cwd, '.pi-glla', 'active.jsonl');
    fs.renameSync(ledger, `${ledger}.saved`);
    fs.mkdirSync(ledger);
    const noticesAt = ctx.ui.notifies.length;
    try {
      await pi.command('loop', command, ctx);
      assert.equal(state.loop, beforeLive, 'a rejected write preserves the authoritative loop');
      const notices = ctx.ui.notifies.slice(noticesAt).map(n => n.message).join('\n');
      assert.doesNotMatch(notices, /Loop (?:started|paused|stopped after|finished \()/);
      assert.match(notices, /could not be saved/i);
    } finally {
      fs.rmdirSync(ledger); fs.renameSync(`${ledger}.saved`, ledger);
      await pi.fire('session_shutdown', { reason: 'test-end' }, ctx);
    }
    assert.deepEqual(readState(cwd).loop, before);
  });
}

test("list replacement retains its selected item across predecessor archive and successor journal failure", async () => {
  const cwd = tmpCwd();
  const predecessorId = "paused-predecessor";
  const predecessor = seedGoal({ id: predecessorId, status: "paused", policy: "goal", objective: "Keep the paused predecessor" });
  const first = { id: "replacement-first", objective: "Write the replacement artifact", addedAt: new Date().toISOString(), queueOrder: 1 };
  const second = { id: "replacement-second", objective: "Write the later artifact", addedAt: first.addedAt, queueOrder: 2 };
  seedState(cwd, { goal: predecessor, list: [first, second] });
  for (const item of [first, second]) assert.equal(writeQueueItemFile(cwd, item).wrote, true);
  fs.writeFileSync(path.join(cwd, '.pi-glla', 'settings.json'), JSON.stringify({ carryover: 'resume' }));
  const pi = new MockPi(); activate(pi.api);
  const ctx = makeMockCtx(cwd, { sessionManager: { name: "paused-replacement-recovery" } });
  await pi.fire("session_start", { reason: "startup" }, ctx);
  const ledger = path.join(cwd, ".pi-glla", "active.jsonl");
  const backup = `${ledger}.saved`;
  let faulted = false;
  const notify = ctx.ui.notify.bind(ctx.ui);
  ctx.ui.notify = (message, type) => {
    notify(message, type);
    if (!faulted && /was superseded by the new objective/.test(message) && fs.existsSync(archivedGoalPath(cwd, predecessorId))) {
      faulted = true;
      fs.renameSync(ledger, backup);
      fs.mkdirSync(ledger);
    }
  };
  try {
    const activateNext = (globalThis as any).activateNextListItem as ((context: unknown, n: number, options?: { explicit?: boolean }) => boolean);
    assert.equal(activateNext(ctx, 1, { explicit: false }), true, "the committed successor remains admitted even when its final projection is refused");
    assert.equal(faulted, true);
    assert.equal(state.goal?.objective, first.objective);
    assert.deepEqual(state.list?.map(item => item.id), [second.id]);
    fs.rmdirSync(ledger); fs.renameSync(backup, ledger);
    // Read from disk before shutdown can re-persist the live successor.
    const reloaded = readState(cwd);
    assert.equal(reloaded.goal?.objective, first.objective, "cold reload recovers the selected successor");
    assert.deepEqual(reloaded.list?.map(item => item.id), [second.id]);
    assert.equal(fs.existsSync(queueItemPath(cwd, first.id)), false, "the recovered successor is not duplicated as a sidecar");
  } finally {
    if (faulted && fs.existsSync(backup)) { fs.rmdirSync(ledger); fs.renameSync(backup, ledger); }
    await pi.fire("session_shutdown", { reason: "test-end" }, ctx);
  }
});

test("registered carryover refuses final journal failure after predecessor archival, then reloads and retries",  async () => {
  const cwd = tmpCwd();
  const predecessorId = "carryover-predecessor";
  const item = { id: "carryover-queued", objective: "Implement the next task", addedAt: new Date().toISOString() };
  seedState(cwd, {
    goal: seedGoal({ id: predecessorId, status: "paused", objective: "Implement the previous task" }),
    list: [item], loop: seedLoop({ active: false, stopReason: HELD_ON_RESTORE, target: "Improve the fixture" }),
  });
  fs.writeFileSync(path.join(cwd, ".pi-glla", "settings.json"), JSON.stringify({ carryover: "clear" }));
  assert.equal(writeQueueItemFile(cwd, item).wrote, true);
  const pi = new MockPi(); activate(pi.api);
  const ctx = makeMockCtx(cwd, { sessionManager: { name: "carryover-refusal" } });
  await pi.fire("session_start", { reason: "startup" }, ctx);
  const ledger = path.join(cwd, ".pi-glla", "active.jsonl");
  const backup = `${ledger}.saved`;
  const archive = archivedGoalPath(cwd, predecessorId);
  let faulted = false;
  const setStatus = ctx.ui.setStatus.bind(ctx.ui);
  ctx.ui.setStatus = (key, text) => {
    setStatus(key, text);
    // Repaint follows a real persistence commit. Introduce an actual
    // filesystem refusal only AFTER the predecessor's terminal snapshot.
    if (!faulted && state.goal?.id === predecessorId && state.goal.status === "aborted" && fs.existsSync(archive)) {
      const committed = fs.readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
      if (!committed.some(entry => entry.type === "state" && entry.value?.goal?.id === predecessorId && entry.value.goal.status === "aborted")) return;
      faulted = true;
      fs.renameSync(ledger, backup);
      fs.mkdirSync(ledger);
    }
  };
  try {
    await pi.command("goal", "start Implement replacement work. Done when: regression passes", ctx);
    assert.equal(faulted, true, "failure injected after the real archive commit");
    assert.ok(ctx.ui.notifies.some(notice => /Carryover resolution could not be saved/.test(notice.message)));
    assert.notEqual(state.goal?.objective, "Implement replacement work");
  } finally {
    if (faulted) { fs.rmdirSync(ledger); fs.renameSync(backup, ledger); }
    await pi.fire("session_shutdown", { reason: "test-end" }, ctx);
  }
  const archiveBefore = fs.readFileSync(archive, "utf8");
  const recovered = readState(cwd);
  assert.notEqual(recovered.goal?.status, "active");
  assert.equal(recovered.list?.[0]?.id, item.id, "journal still owns the refused clear");
  assert.equal(recovered.loop?.stopReason, HELD_ON_RESTORE);
  assert.doesNotMatch(fs.readFileSync(ledger, "utf8"), /"carryover_resolved"/);
  __testOnlyResetProcessState();
  const next = new MockPi(); activate(next.api);
  const nextCtx = makeMockCtx(cwd, { sessionManager: { name: "carryover-reload" } });
  try {
    await next.fire("session_start", { reason: "startup" }, nextCtx);
    assert.notEqual(readState(cwd).goal?.id, predecessorId, "committed predecessor is not resurrected");
    await next.command("goal", "start Implement replacement work. Done when: regression passes", nextCtx);
    const retried = readState(cwd);
    assert.equal(retried.goal?.status, "active");
    assert.match(retried.goal?.objective ?? "", /Implement replacement work/);
    assert.equal(retried.list?.length, 0);
    assert.equal(retried.loop?.active, false);
    assert.notEqual(retried.loop?.stopReason, HELD_ON_RESTORE, "retry dismisses the held loop");
    assert.equal(fs.readFileSync(archive, "utf8"), archiveBefore);
  } finally { await next.fire("session_shutdown", { reason: "test-end" }, nextCtx); }
});

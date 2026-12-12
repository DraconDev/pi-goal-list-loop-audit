import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import activate, { __testOnlyResetProcessState } from "../extensions/loops/goal.js";
import { readQueueFromDisk, queueItemPath, readState, writeQueueItemFile } from "../extensions/goal-loop-core.js";
import { state } from "../extensions/goal-state.js";
import { MockPi, makeMockCtx, tmpCwd, seedState } from "./harness/mock-pi.js";

afterEach(() => __testOnlyResetProcessState());

for (const [name, command] of [
  ["glla", "pause"], ["glla", "resume"], ["glla", "wipe"],
  ["loop", "refine test"], ["list", "clear"], ["list", "cancel"], ["list", "remove 1"],
  ["list", "add Write another fixture. Done when: fixture exists"], ["list", "audit"],
] as const) {
  test(`/${name} ${command} must not confirm a refused journal write`, async () => {
    const cwd = tmpCwd();
    const item = { id: "demo", objective: "write example", addedAt: new Date().toISOString() };
    const queued = name === "list" || command === "wipe";
    seedState(cwd, { goal: null, list: queued ? [item] : [] });
    if (queued) {
      assert.ok(writeQueueItemFile(cwd, item).wrote);
      fs.writeFileSync(path.join(cwd, ".pi-glla", "settings.json"), JSON.stringify({ carryover: "resume" }));
    }
    const pi = new MockPi();
    activate(pi.api);
    const ctx = makeMockCtx(cwd, { sessionManager: { name: "audit" } });
    await pi.fire("session_start", { reason: "startup" }, ctx);
    try {
      if (name !== "list") await pi.command("loop", "start Write a fixture measure=none max=2", ctx);
      if (command === "resume") await pi.command("glla", "pause", ctx);
      ctx.ui.confirmImpl = async () => true;
      const file = path.join(cwd, ".pi-glla", "active.jsonl");
      const sidecar = queueItemPath(cwd, item.id);
      const bytes = queued ? fs.readFileSync(sidecar) : undefined;
      const start = ctx.ui.notifies.length;
      fs.renameSync(file, file + ".saved");
      fs.mkdirSync(file);
      try {
        await pi.command(name, command, ctx);
      } finally {
        fs.rmdirSync(file);
        fs.renameSync(file + ".saved", file);
      }
      const saved = readState(cwd);
      const notices = ctx.ui.notifies.slice(start).map(n => n.message).join("\n");
      if (bytes) {
        assert.deepEqual(fs.readFileSync(sidecar), bytes);
        assert.deepEqual(readQueueFromDisk(cwd).map(entry => entry.id), [item.id]);
      }
      assert.match(notices, /could not be saved/);
      assert.doesNotMatch(notices, /Supervisor (PAUSED|RESUMED)|wipe done|Refine hint queued|List cleared|List cancelled:|Removed:/);
      assert.equal(!!state.supervisorPausedAt, !!saved.supervisorPausedAt);
      assert.equal(!!state.loop, !!saved.loop);
      assert.equal(state.loop?.refineHint, saved.loop?.refineHint);
      assert.deepEqual(state.list?.map(i => i.id), saved.list?.map(i => i.id));
    } finally {
      await pi.fire("session_shutdown", { reason: "test-end" }, ctx);
    }
  });
}

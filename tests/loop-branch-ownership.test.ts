// Active branch-mode loops must own every mutating Git boundary. A branch
// switch during an iteration must park the loop before add/commit/reset, and
// the finish path must not reset or check out from a foreign branch.

import { test, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import activate, {
  __testOnlyResetOwnerSession,
  __testOnlyResetStaleFlag,
} from "../extensions/loops/goal.js";
import { readState } from "../extensions/goal-loop-core.js";
import { MockPi, makeMockCtx, seedLoop, seedState, tmpCwd, type MockCtx } from "./harness/mock-pi.js";
import { untilMs } from "./harness/host-budget.js";
import { scaledBudgetMs } from "../scripts/host-contention.mjs";

const GLOBAL_SETTINGS_PATH = process.env.GLLA_GLOBAL_SETTINGS_PATH!;
const pi = new MockPi();
activate(pi.api);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Field 2026-10-09: the mid-tick test hit its 30s timeout under full-suite
 * load and the aftermath stalled the whole runner file ~10min (the runner
 * reaped 7 dangling processes at the stall kill). An unbounded
 * `session_shutdown` drain in `finally` can wedge on a dead tick, so one
 * timed-out test holds the file — and the suite — open. Every cleanup
 * drain in this file races a bound: a wedged test still fails, but the
 * file always progresses. */
async function drainShutdown(promise: Promise<unknown>, ms = 5_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function ledgerTypes(cwd: string): string[] {
  return fs.readFileSync(path.join(cwd, ".pi-glla", "active.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { type: string }).type);
}

async function boot(cwd: string): Promise<MockCtx> {
  fs.writeFileSync(GLOBAL_SETTINGS_PATH, JSON.stringify({ autoResume: true, aggressiveMode: false }));
  __testOnlyResetOwnerSession();
  __testOnlyResetStaleFlag();
  const ctx = makeMockCtx(cwd, {
    sessionManager: { name: `branch-owner-${Date.now()}-${Math.random()}` },
  });
  await pi.fire("session_start", { reason: "reload" }, ctx);
  return ctx;
}

function realGitExec(cwd: string, calls: string[][]) {
  return (cmd: string, args: string[], opts: unknown) => {
    calls.push([cmd, ...args]);
    try {
      return {
        code: 0,
        stdout: execFileSync(cmd, args, {
          cwd: (opts as { cwd?: string })?.cwd ?? cwd,
          encoding: "utf8",
        }),
        stderr: "",
      };
    } catch (error) {
      const err = error as { status?: number; stdout?: string; stderr?: string };
      return { code: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(error) };
    }
  };
}

afterEach(() => {
  pi.execHandler = null;
  fs.writeFileSync(GLOBAL_SETTINGS_PATH, JSON.stringify({ aggressiveMode: false }));
});

test("active branch loop parks before commit when HEAD moved to the user's branch", async () => {
  const cwd = tmpCwd();
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Audit Test");
  git(cwd, "config", "user.email", "audit@example.test");
  git(cwd, "add", "seed.txt");
  git(cwd, "commit", "-m", "init");
  git(cwd, "checkout", "-b", "pi-glla-loop/test");
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi-glla/\n");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-m", "ignore state");

  const branch = "pi-glla-loop/test";
  seedState(cwd, {
    loop: seedLoop({
      branchName: branch,
      originalBranch: "main",
      measureCmd: "echo 2",
      direction: "max",
      bestValue: 1,
      lastValue: 1,
      iteration: 1,
    }),
  });
  git(cwd, "checkout", "main");
  const calls: string[][] = [];
  pi.execHandler = realGitExec(cwd, calls);
  const ctx = await boot(cwd);
  try {
    await pi.fire("agent_end", {
      messages: [{
        role: "assistant",
        content: [{ type: "text", text: "HYPOTHESIS: improve the metric" }],
        stopReason: "end_turn",
      }],
    }, ctx);

    const loop = readState(cwd).loop as { active: boolean; stopReason?: string; iteration: number };
    assert.equal(loop.active, false, "loop parks when branch ownership is lost");
    assert.match(loop.stopReason ?? "", /^branch changed — expected pi-glla-loop\/test, current main/);
    assert.equal(loop.iteration, 2, "the measured iteration remains durable");
    assert.ok(ledgerTypes(cwd).includes("loop_git_branch_changed"));
    assert.ok(!calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "add"), "no staging on the user's branch");
    assert.ok(!calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "commit"), "no commit on the user's branch");
    assert.equal(git(cwd, "branch", "--show-current"), "main", "HEAD is not repaired or moved by the guard");
  } finally {
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
  }
});

test("terminal commit failure preserves the uncommitted iteration and skips destructive finish", async () => {
  const cwd = tmpCwd();
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Audit Test");
  git(cwd, "config", "user.email", "audit@example.test");
  git(cwd, "add", "seed.txt");
  git(cwd, "commit", "-m", "init");
  const branch = "pi-glla-loop/commit-fail";
  git(cwd, "checkout", "-b", branch);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi-glla/\n");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-m", "ignore state");
  seedState(cwd, {
    loop: seedLoop({ branchName: branch, originalBranch: "main", measureCmd: "echo 2", direction: "max", bestValue: 2, lastValue: 2, iteration: 1, maxIterations: 1 }),
  });
  fs.writeFileSync(path.join(cwd, "terminal.txt"), "must survive\n");
  const calls: string[][] = [];
  pi.execHandler = (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "commit") return { code: 1, stdout: "", stderr: "injected commit failure" };
    return realGitExec(cwd, calls)(cmd, args, opts);
  };
  const ctx = await boot(cwd);
  try {
    await pi.fire("agent_end", {
      messages: [{ role: "assistant", content: [{ type: "text", text: "HYPOTHESIS: final" }], stopReason: "end_turn" }],
    }, ctx);
    const loop = readState(cwd).loop as { active: boolean; stopReason?: string };
    assert.equal(loop.active, false);
    assert.match(loop.stopReason ?? "", /git terminal commit failed/i);
    assert.equal(fs.readFileSync(path.join(cwd, "terminal.txt"), "utf8"), "must survive\n");
    assert.ok(!calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "reset"), "no destructive reset after commit failure");
    assert.ok(!calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "checkout"), "no checkout after commit failure");
    assert.equal(git(cwd, "branch", "--show-current"), branch);
  } finally {
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
  }
});

test("terminal cleanup preserves tracked edits arriving after status", async () => {
  const cwd = tmpCwd();
  const file = path.join(cwd, "seed.txt");
  fs.writeFileSync(file, "seed");
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi-glla/\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.test");
  git(cwd, "add", "seed.txt", ".gitignore");
  git(cwd, "commit", "-m", "initial");
  const branch = "pi-glla-loop/tmp";
  git(cwd, "checkout", "-b", branch);
  seedState(cwd, { loop: seedLoop({ branchName: branch, originalBranch: "main" }) });
  const calls: string[][] = [];
  let injected = false;
  pi.execHandler = (cmd, args, opts) => {
    const result = realGitExec(cwd, calls)(cmd, args, opts);
    if (!injected && cmd === "git" && args[0] === "status" && !result.stdout.trim()) {
      fs.writeFileSync(file, "late edit");
      injected = true;
    }
    return result;
  };
  const ctx = await boot(cwd);
  try {
    await pi.command("loop", "stop", ctx);
    assert.ok(injected);
    assert.ok(!calls.some(([cmd, action]) => cmd === "git" && action === "reset"));
    assert.equal(fs.readFileSync(file, "utf8"), "late edit");
  } finally {
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
  }
});

test("/loop stop on a branch-mode loop parked on a foreign branch attempts no reset or checkout", async () => {
  const cwd = tmpCwd();
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Audit Test");
  git(cwd, "config", "user.email", "audit@example.test");
  git(cwd, "add", "seed.txt");
  git(cwd, "commit", "-m", "init");
  const branch = "pi-glla-loop/stop-guard";
  git(cwd, "checkout", "-b", branch);

  seedState(cwd, {
    loop: seedLoop({ branchName: branch, originalBranch: "main" }),
  });
  git(cwd, "checkout", "main");
  const calls: string[][] = [];
  pi.execHandler = realGitExec(cwd, calls);
  const ctx = await boot(cwd);
  try {
    await pi.command("loop", "stop", ctx);
    const loop = readState(cwd).loop as { active: boolean; stopReason?: string };
    assert.equal(loop.active, false);
    assert.match(loop.stopReason ?? "", /^branch changed/);
    assert.ok(!calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "reset"), "finish performs no reset on foreign HEAD");
    assert.ok(!calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "checkout"), "finish performs no checkout on foreign HEAD");
    assert.equal(git(cwd, "branch", "--show-current"), "main");
  } finally {
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
  }
});

test("/loop stop mid-tick still restores the original branch (no false branch-changed park)", async () => {
  const cwd = tmpCwd();
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Audit Test");
  git(cwd, "config", "user.email", "audit@example.test");
  git(cwd, "add", "seed.txt");
  git(cwd, "commit", "-m", "init");
  const branch = "pi-glla-loop/stop-mid-tick";
  git(cwd, "checkout", "-b", branch);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi-glla/\n");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-m", "ignore state");

  seedState(cwd, {
    loop: seedLoop({
      branchName: branch,
      originalBranch: "main",
      measureCmd: "echo 2",
      direction: "max",
      bestValue: 1,
      lastValue: 1,
      iteration: 1,
    }),
  });
  const calls: string[][] = [];
  let measureInvoked = false;
  let resolveMeasure!: (value: { code: number; stdout: string; stderr: string }) => void;
  const measureGate = new Promise<{ code: number; stdout: string; stderr: string }>((res) => { resolveMeasure = res; });
  const releaseMeasure = (): void => { try { resolveMeasure({ code: 1, stdout: "", stderr: "released-by-cleanup" }); } catch { /* already settled */ } };
  pi.execHandler = (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (cmd === "bash") {
      measureInvoked = true;
      return measureGate;
    }
    return realGitExec(cwd, calls)(cmd, args, opts);
  };
  const ctx = await boot(cwd);
  let tickSettled = false;
  try {
    // Park the tick on its long measure await with the rebind guard armed,
    // then stop the loop mid-tick: the stop's own finish must still restore
    // the original branch instead of tripping the tick's guard.
    const tick = pi.fire("agent_end", {
      messages: [{
        role: "assistant",
        content: [{ type: "text", text: "HYPOTHESIS: improve the metric" }],
        stopReason: "end_turn",
      }],
    }, ctx).finally(() => { tickSettled = true; });
    const deadline = untilMs(5000);
    while (!measureInvoked && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(measureInvoked, "the tick reached its measure await before the stop");
    await pi.command("loop", "stop", ctx);
    resolveMeasure({ code: 0, stdout: "2\n", stderr: "" });
    await tick;
    tickSettled = true;

    const loop = readState(cwd).loop as { active: boolean; stopReason?: string };
    assert.equal(loop.active, false);
    assert.match(loop.stopReason ?? "", /stopped by user/, "the stop reason is the user stop, not a branch-changed park");
    assert.ok(calls.some(([cmd, ...args]) => cmd === "git" && args[0] === "checkout" && args[1] === "main"), "the original branch is restored");
    assert.equal(git(cwd, "branch", "--show-current"), "main", "the user is not stranded on the scratch branch");
  } finally {
    releaseMeasure();
    if (!tickSettled) {
      await drainShutdown(pi.fire("session_shutdown", { reason: "test-cleanup" }, ctx));
    }
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
    pi.execHandler = null;
  }
});

test("/loop stop mid-tick commits the in-flight iteration instead of resetting it away", { timeout: scaledBudgetMs(30000) }, async () => {
  // v0.38.104: `/loop stop` and `/loop finish` reach finishLoopGit WITHOUT
  // passing through runLoopTick, so a tick-local commit helper could not
  // protect them: the scratch branch's uncommitted diff was hard-reset away
  // and the user was still told "work is on branch <scratch>".
  const cwd = tmpCwd();
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Audit Test");
  git(cwd, "config", "user.email", "audit@example.test");
  git(cwd, "add", "seed.txt");
  git(cwd, "commit", "-m", "init");
  const branch = "pi-glla-loop/stop-commit-inflight";
  git(cwd, "checkout", "-b", branch);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi-glla/\n");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-m", "ignore state");

  seedState(cwd, {
    loop: seedLoop({
      branchName: branch,
      originalBranch: "main",
      measureCmd: "echo 2",
      direction: "max",
      bestValue: 1,
      lastValue: 1,
      iteration: 1,
    }),
  });
  // The iteration's uncommitted output, written while the tick is parked on
  // the measure await — exactly what the destructive reset used to erase.
  fs.writeFileSync(path.join(cwd, "inflight.txt"), "iteration 1 work\n");
  const calls: string[][] = [];
  let measureInvoked = false;
  let resolveMeasure!: (value: { code: number; stdout: string; stderr: string }) => void;
  const measureGate = new Promise<{ code: number; stdout: string; stderr: string }>((res) => { resolveMeasure = res; });
  const releaseMeasure = (): void => { try { resolveMeasure({ code: 1, stdout: "", stderr: "released-by-cleanup" }); } catch { /* already settled */ } };
  pi.execHandler = (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (cmd === "bash") {
      measureInvoked = true;
      return measureGate;
    }
    return realGitExec(cwd, calls)(cmd, args, opts);
  };
  const ctx = await boot(cwd);
  let tickSettled = false;
  try {
    const tick = pi.fire("agent_end", {
      messages: [{
        role: "assistant",
        content: [{ type: "text", text: "HYPOTHESIS: improve the metric" }],
        stopReason: "end_turn",
      }],
    }, ctx).finally(() => { tickSettled = true; });
    const deadline = untilMs(5000);
    while (!measureInvoked && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(measureInvoked, "the tick reached its measure await before the stop");
    await pi.command("loop", "stop", ctx);
    resolveMeasure({ code: 0, stdout: "2\n", stderr: "" });
    await tick;
    tickSettled = true;

    assert.equal(
      git(cwd, "show", `${branch}:inflight.txt`),
      "iteration 1 work",
      "the in-flight iteration's work is committed on the scratch branch, not destroyed",
    );
    assert.equal(git(cwd, "branch", "--show-current"), "main", "the user is restored to the original branch");
    const commitAt = calls.findIndex(([cmd, ...a]) => cmd === "git" && a[0] === "commit");
    const resetAt = calls.findIndex(([cmd, ...a]) => cmd === "git" && a[0] === "reset" && a[1] === "--hard");
    assert.ok(commitAt >= 0, "the stop commits the pending terminal work");
    assert.equal(resetAt, -1, "terminal cleanup never resets the worktree");
    const ledger = fs.readFileSync(path.join(cwd, ".pi-glla", "active.jsonl"), "utf8");
    assert.match(ledger, /"action":"commit-terminal"/, "the terminal commit is auditable in the ledger");
  } finally {
    // Exception/timeout/assertion-failed paths can strand the started tick;
    // release the deferred measurement and drain shutdown explicitly so
    // the harness is never held open across the test boundary.
    releaseMeasure();
    if (!tickSettled) {
      await drainShutdown(pi.fire("session_shutdown", { reason: "test-cleanup" }, ctx));
    }
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
    pi.execHandler = null;
  }
});

test("commitPendingTerminalWork is module scope and finishLoopGit commits without a reset (source pin)", async () => {
  // A tick-local helper is the exact shape that let the two out-of-tick
  // terminal routes skip the commit; pin the choke point so it cannot move
  // back inside runLoopTick.
  const src = fs.readFileSync(path.join(__dirname, "..", "extensions", "goal-loop.ts"), "utf-8");
  const helper = src.indexOf("\nasync function commitPendingTerminalWork(");
  assert.ok(helper >= 0, "commitPendingTerminalWork is declared at module scope (column 0)");
  const tick = src.indexOf("async function runLoopTick(");
  assert.ok(tick >= 0);
  const between = src.slice(tick, helper >= tick ? helper : tick);
  assert.ok(
    !between.includes("const commitPendingTerminalWork"),
    "runLoopTick declares no tick-local shadow of the terminal-commit helper",
  );
  const finish = src.indexOf("async function finishLoopGit(");
  const finishBody = src.slice(finish, src.indexOf("\n}\n", finish));
  const commitAt = finishBody.indexOf("commitPendingTerminalWork(ctx, loop)");
  const resetAt = finishBody.indexOf('"reset", "--hard", "HEAD"');
  assert.ok(commitAt >= 0 && resetAt === -1, "finishLoopGit commits pending work without a hard reset");
});

test("parkLoopOnWrongBranch consults HEAD before the in-flight tick guard (source pin)", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "extensions", "goal-loop.ts"), "utf-8");
  const fnStart = src.indexOf("async function parkLoopOnWrongBranch(");
  assert.ok(fnStart >= 0, "parkLoopOnWrongBranch exists");
  const fnEnd = src.indexOf("\n}\n", fnStart);
  const body = src.slice(fnStart, fnEnd);
  const headCheck = body.indexOf("actual.stdout === loop.branchName");
  const guardCheck = body.indexOf("branchGuardRebind && !branchGuardRebind()");
  assert.ok(headCheck >= 0 && guardCheck >= 0, "both the HEAD check and the tick-guard consult exist");
  assert.ok(headCheck < guardCheck, "the HEAD-equality early return precedes the tick-guard consult");
});

test("a branch-changed park is resumable: /loop resume on the scratch branch keeps the loop's history", async () => {
  const cwd = tmpCwd();
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.name", "Audit Test");
  git(cwd, "config", "user.email", "audit@example.test");
  git(cwd, "add", "seed.txt");
  git(cwd, "commit", "-m", "init");
  const branch = "pi-glla-loop/resumable-park";
  git(cwd, "checkout", "-b", branch);
  seedState(cwd, {
    loop: seedLoop({
      branchName: branch,
      originalBranch: "main",
      active: false,
      iteration: 7,
      stopReason: `branch changed — expected ${branch}, current main (loop tick git add)`,
      history: [{ iteration: 6, value: 3, at: new Date().toISOString() }],
    }),
  });
  // The park message tells the user to check the scratch branch out again.
  git(cwd, "checkout", "main");
  git(cwd, "checkout", branch);
  pi.execHandler = realGitExec(cwd, []);
  const ctx = await boot(cwd);
  try {
    await pi.command("loop", "resume", ctx);
    const loop = readState(cwd).loop as { active: boolean; iteration: number; stopReason?: string; history: unknown[] };
    assert.equal(loop.active, true, "the held loop resumes — the park is not a dead end");
    assert.equal(loop.iteration, 7, "iteration count survives the park");
    assert.equal(loop.history.length, 1, "history survives the park");
    assert.equal(loop.stopReason, undefined, "the resume clears the park reason");
  } finally {
    await drainShutdown(pi.fire("session_shutdown", { reason: "test-end" }, ctx));
  }
});

test("v0.38.104: the branch-changed park names the loop surface and is in RESUMABLE_STOP (source pins)", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "extensions", "goal-loop.ts"), "utf-8");
  const fnStart = src.indexOf("async function parkLoopOnWrongBranch(");
  const body = src.slice(fnStart, src.indexOf("\n}\n", fnStart));
  assert.match(body, /then \/loop resume\./, "the park promises the LOOP resume, not the goal/list surface");
  assert.doesNotMatch(body, /activeGoalSurfaceCommand\("resume"\)/, "a loop park never names the goal-keyed resume command");
  assert.match(
    src,
    /RESUMABLE_STOP[\s\S]{0,4000}startsWith\("branch changed —"\)/,
    "the park reason is resumable, so the command it names actually resumes",
  );
});

test("drainShutdown bounds wedged cleanup so one stuck test cannot stall the file", async () => {
  // Field 2026-10-09: a timed-out test's unbounded shutdown drain stalled
  // the runner file ~10min. A never-settling drain must resolve at the
  // bound, and a healthy drain must still be awaited (not skipped).
  const start = Date.now();
  await drainShutdown(new Promise(() => {}), 50);
  assert.ok(Date.now() - start < 5_000, "wedged drain resolves at the bound");
  let settled = false;
  await drainShutdown(Promise.resolve().then(() => { settled = true; }), 50);
  assert.equal(settled, true, "healthy drains complete normally");
});

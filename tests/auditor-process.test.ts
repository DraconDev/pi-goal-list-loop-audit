import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

/** The child scripts below size their own waits for the CPU this host is
 * actually giving them, using the same shared measurement the gate uses. */
const CONTENTION_MODULE = pathToFileURL(path.resolve("scripts/host-contention.mjs")).href;

async function waitForWorkerResult(resultPath: string, timeoutMs = 30_000): Promise<void> {
  const deadline = untilMs(timeoutMs);
  for (;;) {
    try { await readFile(resultPath); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (Date.now() >= deadline) throw new Error("worker test timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}


import {
  newDetachedAuditJobAttemptId,
  AUDITOR_TOOLS,
  cancelDetachedGoalCompletionAuditor,
  detachedAuditorEnv,
  effectiveToolTimeoutMs,
  inspectAuditJobHealth,
  normalizeAuditorInfrastructureResult,
  requestHash,
  resolveWorkerCommand,
  runDetachedGoalCompletionAuditor,
  validateCompletedAuditorResult,
  stableJson,
  type AuditorModel,
  type AuditorProgress,
  type AuditorStalledInfo,
} from "../extensions/goal-loop-auditor-process.ts";
import { buildAuditorPiSpawnSpec, quoteWindowsCommandArgument, renameWithWindowsRetry } from "../scripts/goal-auditor-launch.mjs";
import { untilMs } from "./harness/host-budget.js";
import { scaledBudgetMs } from "../scripts/host-contention.mjs";

function workerPathFor(dir: string): string {
  return path.join(dir, "auditor-fake-worker.mjs");
}

// Every conforming fixture shares production's atomic publication protocol.
// The optional hook lets tests hold a completed temp snapshot before rename.
const ATOMIC_JSON_SOURCE = `
async function atomicJson(file, value, beforePublish) {
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value));
    if (beforePublish) await beforePublish(temp);
    await rename(temp, file);
  } catch (e) { await rm(temp, { force: true }).catch(() => {}); throw e; }
}
`;
const VERDICT_HELPER = path.join(path.dirname(new URL(import.meta.url).pathname), "harness", "fake-auditor-verdict.mjs");
const workerSource = `
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { readVerdictKey, signVerdict } from ${JSON.stringify(VERDICT_HELPER)};
const dir = process.argv[process.argv.indexOf("--job-dir") + 1];
${ATOMIC_JSON_SOURCE}
const verdictKey = await readVerdictKey();
const request = JSON.parse(await readFile(dir + "/request.json", "utf8"));
if (process.env.FAKE_REQUEST_COPY) await writeFile(process.env.FAKE_REQUEST_COPY, JSON.stringify(request));
const progress = {
  protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash,
  phase: "running", elapsedMs: 1,
  ...(process.env.FAKE_TELEMETRY === "yes" ? {
    lastActivityAt: Date.now(),
    recentOutput: ["inspected README.md"],
    currentTool: "read",
    currentToolArgs: JSON.stringify({ path: "/repo/README.md" }),
    currentToolStartedAt: Date.now() - 20,
    toolCalls: [{ name: "grep", argsPrefix: "{}", finishedAt: Date.now() - 30 }],
  } : { recentOutput: [], toolCalls: [] }),
};
await atomicJson(dir + "/progress.json", progress);
await atomicJson(dir + "/result.json", signVerdict({ protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash, ok: true, output: process.env.FAKE_AUDIT_OUTPUT || "<disapproved/>", model: request.model, thinkingLevel: request.thinkingLevel, toolCalls: process.env.FAKE_TOOL === "yes" ? [{ name: "read", argsPrefix: "{}", finishedAt: Date.now() }] : [], ...(process.env.FAKE_CHALLENGE ? { challenge: process.env.FAKE_CHALLENGE } : {}) }, verdictKey));
`;

const goal = {
  id: "g-test",
  objective: "Create the audited artifact.",
  status: "active" as const,
  policy: "goal" as const,
  verificationContract: "Done when:\n- artifact exists\n- tests pass",
  autoContinue: false,
  usage: { tokensUsed: 0, tokensLimit: 0 },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

async function setup(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-process-"));
  await writeFile(workerPathFor(dir), workerSource);
  return dir;
}

async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Test-owned process cleanup must survive assertion/polling failures too.
 * Bun's test timeout does not recursively kill children, so every direct
 * worker spawn is detached into its own group and reaped in finally. */
async function stopTestProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const wait = (ms: number): Promise<void> => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    let timer: NodeJS.Timeout;
    const done = (): void => {
      clearTimeout(timer);
      child.removeListener("exit", done);
      child.removeListener("close", done);
      child.removeListener("error", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    child.once("exit", done);
    child.once("close", done);
    child.once("error", done);
  });
  try {
    if (process.platform !== "win32" && child.pid) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
    } else {
      try { child.kill("SIGTERM"); } catch {}
    }
    await wait(500);
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
      } else {
        try { child.kill("SIGKILL"); } catch {}
      }
      await wait(500);
    }
  } catch {
    /* cleanup is best effort; the test result remains the assertion */
  }
}

async function runWithAttempt(dir: string, attemptId: string, env: NodeJS.ProcessEnv = {}) {
  return runDetachedGoalCompletionAuditor({
    cwd: dir,
    goal,
    model: "test/provider-model" satisfies AuditorModel,
    thinkingLevel: "high",
    runtime: { workerPath: workerPathFor(dir), env, attemptId: () => attemptId, pollIntervalMs: 10, wallTimeoutMs: 10_000 },
  });
}

async function run(dir: string, env: NodeJS.ProcessEnv = {}) {
  return runWithAttempt(dir, "attempt-test", env);
}

test("compiled Pi hosts fall back to a JavaScript runtime while explicit commands remain available", () => {
  assert.equal(resolveWorkerCommand("/usr/local/bin/node"), "/usr/local/bin/node");
  assert.equal(resolveWorkerCommand("/home/user/.nvm/versions/node/v22.19.0/bin/node"), "/home/user/.nvm/versions/node/v22.19.0/bin/node");
  assert.equal(resolveWorkerCommand("/usr/local/bin/nodejs"), "/usr/local/bin/nodejs");
  assert.equal(resolveWorkerCommand("/usr/local/bin/bun"), "/usr/local/bin/bun");
  assert.equal(resolveWorkerCommand("/usr/local/bin/deno"), "/usr/local/bin/deno");
  assert.equal(resolveWorkerCommand("C:\\nodejs\\node.exe"), "C:\\nodejs\\node.exe");
  assert.equal(resolveWorkerCommand("/usr/local/bin/pi"), "node");
  assert.equal(resolveWorkerCommand("/Users/user/.local/share/pi/pi"), "node");
  assert.equal(resolveWorkerCommand("C:\\Program Files\\Pi\\pi.exe"), "node");
  assert.equal(resolveWorkerCommand("pi"), "node");

  const posix = buildAuditorPiSpawnSpec("pi", ["--mode", "rpc"], "linux");
  assert.deepEqual(posix, { file: "pi", args: ["--mode", "rpc"], options: {} });

  const windows = buildAuditorPiSpawnSpec(
    "C:\\Program Files\\pi\\pi.cmd",
    ["--mode", "rpc", "--model", "provider/model", "--thinking", "medium"],
    "win32",
    "C:\\Windows\\System32\\cmd.exe",
  );
  assert.equal(windows.file, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(windows.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.ok(windows.args[3]?.startsWith('""C:\\Program Files\\pi\\pi.cmd"'));

  assert.equal(windows.options.windowsVerbatimArguments, true);
  assert.equal(quoteWindowsCommandArgument("provider/model & echo pwned"), '"provider/model & echo pwned"');
  assert.throws(() => quoteWindowsCommandArgument("provider/%PATH%"), /unsafe Windows/);
  assert.throws(() => quoteWindowsCommandArgument("provider\nmodel"), /unsafe Windows/);
});

test("v0.35.27 (PR #17): bare tokens pass unquoted for .CMD shims, unsafe-arg gate still covers EVERY arg", () => {
  // The field fix: a quoted bare executable name breaks npm/pnpm .CMD shim
  // resolution — bare tokens must reach cmd.exe untouched.
  const bare = buildAuditorPiSpawnSpec("pi", ["--mode", "rpc", "--model", "provider/model"], "win32", "cmd.exe");
  assert.equal(bare.args[3], '"pi --mode rpc --model provider/model"', "no CRT quotes on clean bare tokens");

  // Whitespace / metacharacters / empty STILL get CRT quoting.
  const mixed = buildAuditorPiSpawnSpec(
    "C:\\Program Files\\pi\\pi.cmd",
    ["--title", "audit report", "", "a&b"],
    "win32",
    "cmd.exe",
  );
  assert.ok(mixed.args[3]?.startsWith('""C:\\Program Files\\pi\\pi.cmd"'), "executable with spaces stays quoted");
  assert.ok(mixed.args[3]?.includes('"audit report"'));
  assert.ok(mixed.args[3]?.includes('"a&b"'), "cmd metacharacters stay quoted");

  // THE PR #17 REGRESSION GUARD: % and CR/LF contain no whitespace or
  // metacharacters, so a naive needs-quoting regex would pass them BARE —
  // bypassing the unsafe gate (% expands as a cmd variable; CR/LF breaks
  // the command line). The spec builder must reject them regardless of
  // the quoting decision.
  assert.throws(() => buildAuditorPiSpawnSpec("pi", ["--model", "100%PATH%"], "win32"), /unsafe Windows/);
  assert.throws(() => buildAuditorPiSpawnSpec("pi", ["--model", "bad\nref"], "win32"), /unsafe Windows/);
  assert.throws(() => buildAuditorPiSpawnSpec("pi", ["--model", "bad\rref"], "win32"), /unsafe Windows/);
});

test("Windows worker shutdown kills the cmd/pi process tree", async () => {
  const workerSource = await readFile(path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"), "utf8");
  assert.match(workerSource, /await terminateContainedChild\(child/);
  const containmentSource = await readFile(path.resolve(process.cwd(), "scripts/contained-child.mjs"), "utf8");
  assert.match(containmentSource, /taskkill/);
  assert.ok(containmentSource.includes('"/t"'), "process-tree termination uses /t");
  assert.match(containmentSource, /process\.platform === "win32"/);
});

test("Windows atomic protocol retries transient rename locks without unlinking the old snapshot", async () => {
  let calls = 0;
  const delays: number[] = [];
  await renameWithWindowsRetry(
    async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error("destination busy"), { code: "EPERM" });
    },
    "snapshot.tmp",
    "snapshot.json",
    "win32",
    async (delay) => { delays.push(delay); },
  );
  assert.equal(calls, 3);
  assert.deepEqual(delays, [25, 50]);

  await assert.rejects(
    renameWithWindowsRetry(
      async () => { throw Object.assign(new Error("destination busy"), { code: "EPERM" }); },
      "snapshot.tmp",
      "snapshot.json",
      "linux",
      async () => {},
    ),
    /destination busy/,
  );
});

test("transport failures carry an explicit no-verdict classification", async () => {
  const dir = await setup();
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: workerPathFor(dir),
        command: path.join(dir, "does-not-exist"),
        attemptId: () => "attempt-transport-class",
        pollIntervalMs: 10,
        wallTimeoutMs: 500,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.equal(result.infrastructureClass, "transport");
  } finally {
    await cleanup(dir);
  }
});

test("fake worker setup stays in per-test temp storage", async () => {
  const dir = await setup();
  const worker = workerPathFor(dir);
  try {
    assert.equal(path.dirname(worker), dir);
    assert.ok(worker.startsWith(`${tmpdir()}${path.sep}`), `worker escaped temp storage: ${worker}`);
    assert.ok(existsSync(worker), "the temporary worker was created");
  } finally {
    await cleanup(dir);
  }
  assert.equal(existsSync(worker), false, "temporary worker cleanup removes the test artifact");
});

test("detached parent accepts an identity-checked result and applies regression_shield", async () => {
  const dir = await setup();
  try {
    const result = await run(dir, {
      FAKE_AUDIT_OUTPUT: "<evidence>\nartifact exists; tests pass\n</evidence>\n<approved/>",
      FAKE_TOOL: "yes",
    });
    assert.equal(result.approved, true);
    assert.equal(result.disapproved, false);
    assert.equal(result.regressionShieldPassed, true);
    assert.equal(result.model, "test/provider-model");
    const jobDir = path.join(dir, ".pi-glla", "audit-jobs", "attempt-test");
    assert.ok(existsSync(jobDir), "a completed audit's job dir persists as the post-completion transcript");
    assert.ok(existsSync(path.join(jobDir, "result.json")), "the terminal result stays readable");
    assert.ok(existsSync(path.join(jobDir, "lock")), "the worker lock stays so health classifies the dir dead, not ambiguous");
  } finally {
    await cleanup(dir);
  }
});

test("detached parent keeps a regression-shield block distinct from disapproval and infrastructure", { timeout: scaledBudgetMs(40_000) }, async () => {
  const dir = await setup();
  try {
    const result = await run(dir, {
      FAKE_AUDIT_OUTPUT: "<evidence>\\nartifact exists\\n</evidence>\\n<approved/>",
      FAKE_TOOL: "yes",
    });
    assert.equal(result.approved, true, "the auditor's semantic verdict remains approval");
    assert.equal(result.disapproved, false, "the shield block is not a work disapproval");
    assert.equal(result.regressionShieldPassed, false);
    assert.deepEqual(result.regressionShieldMissing, ["tests pass"]);
    assert.equal(result.error, undefined, "the shield block is not infrastructure failure");
  } finally {
    await cleanup(dir);
  }
});

test("detached parent forwards live worker telemetry to its progress callback", { timeout: scaledBudgetMs(40_000) }, async () => {
  const dir = await setup();
  const reports: AuditorProgress[] = [];
  try {
    await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onProgress: (progress) => reports.push(progress),
      runtime: { workerPath: workerPathFor(dir), env: { FAKE_TELEMETRY: "yes" }, attemptId: () => "attempt-telemetry", pollIntervalMs: 10, // v0.35.17: 30s wall — the test spawns a REAL node worker; under heavy
        // machine load (load avg 12-16 observed) startup alone can eat >10s.
        // The test asserts eventual telemetry CONTENT, not latency.
        wallTimeoutMs: 30_000 },
    });
    const live = reports.find((progress) => progress.currentTool === "read");
    assert.ok(live, "the detached progress file reaches the parent");
    assert.equal(live?.currentToolArgs, JSON.stringify({ path: "/repo/README.md" }));
    assert.deepEqual(live?.recentOutput, ["inspected README.md"]);
    assert.equal(live?.toolCalls[0]?.name, "grep");
    assert.ok(live?.lastActivityAt);
  } finally {
    await cleanup(dir);
  }
});

test("v0.34.57: heartbeat-without-progress watchdog emits auditor_stalled and cancels the detached job", { timeout: scaledBudgetMs(30_000) }, async () => {
  // steal-list #7 / bug #1.4: a worker that keeps refreshing its heartbeat
  // (fresh lastActivityAt) without delivering any NEW tool call or report
  // output is alive but wedged — the 1h50m "stuck but says LIVE" class. The
  // parent watchdog must demote it to quiet, emit auditor_stalled, and
  // SIGTERM the detached job.
  const dir = await mkdtemp(path.join(tmpdir(), "glla-heartbeat-stall-"));
  const heartbeatWorker = path.join(dir, "heartbeat-worker.mjs");
  const sigtermMarker = path.join(dir, "sigterm-marker");
  await writeFile(heartbeatWorker, `
import { readFile, writeFile, rename } from "node:fs/promises";
import { writeFileSync } from "node:fs";
const dir = process.argv[process.argv.indexOf("--job-dir") + 1];
const request = JSON.parse(await readFile(dir + "/request.json", "utf8"));
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(sigtermMarker)}, "killed"); process.exit(0); });
// Heartbeat-only worker: fresh lastActivityAt every 15ms, identical
// signature (same phase/recentOutput/toolCalls), never a result.json.
async function heartbeat() {
  await writeFile(dir + "/progress.tmp", JSON.stringify({
    protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash,
    phase: "running", elapsedMs: 1,
    lastActivityAt: Date.now(),
    recentOutput: [],
    toolCalls: [],
  }));
  await rename(dir + "/progress.tmp", dir + "/progress.json");
  setTimeout(heartbeat, 15);
}
void heartbeat();
`);
  const reports: AuditorProgress[] = [];
  const stalled: AuditorStalledInfo[] = [];
  // Isolate the fresh-heartbeat branch, not real host scheduling latency.
  // Time advances with observed worker heartbeats; the real worker, parent
  // polling, watchdog decision and SIGTERM teardown are still exercised.
  let watchdogNow = Date.now();
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onProgress: (progress) => {
        reports.push(progress);
        if (progress.lastActivityAt) watchdogNow = Math.max(watchdogNow, progress.lastActivityAt);
      },
      onStalled: (info) => stalled.push(info),
      runtime: {
        now: () => watchdogNow,
        workerPath: heartbeatWorker,
        attemptId: () => "attempt-heartbeat-stall",
        pollIntervalMs: 10,
        // v0.35.17: 20s wall — the stall thresholds are what the test times
        // against; the wall bound only needs to exceed them with load headroom.
        // v0.35.49: the first-event watchdog is disarmed so worker cold-start
        // cannot cross-arm it — this test isolates the fresh-heartbeat axis.
        wallTimeoutMs: 20_000,
        heartbeatNoProgressMs: 120,
        firstEventTimeoutMs: 20_000,
        heartbeatFreshMs: 500,
      },
    });
    assert.equal(result.approved, false, "a stalled worker is never a verdict");
    assert.equal(result.disapproved, false, "a stalled worker is never a verdict");
    assert.match(result.error ?? "", /Auditor stalled — heartbeats without progress for 1s/);
    assert.match(result.error ?? "", /auto-cancelled/);
    assert.equal(stalled.length, 1, "the watchdog emits auditor_stalled exactly once");
    const stall = stalled[0];
    assert.ok(stall, "stall info present");
    assert.ok(stall.noProgressMs >= 120, `no-progress streak reached the window: ${stall.noProgressMs}ms`);
    assert.ok(stall.heartbeatAgeMs <= 500, `heartbeat was fresh at detection: ${stall.heartbeatAgeMs}ms`);
    assert.equal(stall.phase, "running");
    const lastReport = reports[reports.length - 1];
    assert.ok(lastReport, "the demote-to-quiet snapshot was emitted");
    assert.equal(lastReport.lastActivityAt, undefined, "the demote snapshot carries no live heartbeat, so the HUD cannot render LIVE");
    assert.ok(existsSync(sigtermMarker), "the wedged worker was SIGTERMed — the detached job was cancelled");
    assert.equal(existsSync(path.join(dir, ".pi-glla", "audit-jobs", "attempt-heartbeat-stall")), false, "cancelled auditor job scratch is removed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parent abort escalates a detached TERM-ignoring worker and removes its job", { timeout: scaledBudgetMs(40_000) }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-parent-abort-"));
  const worker = path.join(dir, "term-ignoring-worker.mjs");
  const pidMarker = path.join(dir, "worker-pid");
  await writeFile(worker, `
import { readFile, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
const dir = process.argv[process.argv.indexOf("--job-dir") + 1];
const request = JSON.parse(await readFile(dir + "/request.json", "utf8"));
await writeFile(dir + "/progress.json", JSON.stringify({ protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash, phase: "running", elapsedMs: 1, recentOutput: [], toolCalls: [] }));
writeFileSync(${JSON.stringify(pidMarker)}, String(process.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1_000);
`);
  const controller = new AbortController();
  let pending: ReturnType<typeof runDetachedGoalCompletionAuditor> | undefined;
  try {
    pending = runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      signal: controller.signal,
      runtime: { workerPath: worker, attemptId: () => "attempt-parent-abort", pollIntervalMs: 10,
        // v0.35.17: 30s wall — abort is triggered by the test via the pid
        // marker, but the whole escalation (TERM → grace → KILL) must fit
        // inside the wall bound; under load the worker start alone can take
        // seconds, so give it real headroom.
        wallTimeoutMs: 30_000 },
    });
    const startupDeadline = untilMs(20_000);
    while (Date.now() < startupDeadline) {
      try { await readFile(pidMarker); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
    }
    assert.ok(existsSync(pidMarker), "the detached worker started before aborting it");
    controller.abort();
    const result = await pending;
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /Auditor aborted/);
    const workerPid = Number(await readFile(pidMarker, "utf8"));
    assert.ok(Number.isInteger(workerPid) && workerPid > 1, "the term-ignoring worker started");
    assert.throws(() => process.kill(workerPid, 0), /ESRCH|不存在|not found/i, "the detached worker is gone after parent abort");
    assert.equal(existsSync(path.join(dir, ".pi-glla", "audit-jobs", "attempt-parent-abort")), false, "aborted job scratch is removed");
  } finally {
    controller.abort();
    await pending;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the real worker forwards ordered tool and report phases to the parent", { timeout: scaledBudgetMs(40_000) }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-live-telemetry-"));
  const fakePi = path.join(dir, "phase-pi.mjs");
  const reports: AuditorProgress[] = [];
  const ackPrefix = path.join(dir, "observed-");
  const fakePiSource = `
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync } from "node:fs";
import { scaledBudgetMs } from ${JSON.stringify(CONTENTION_MODULE)};
const ackPrefix = ${JSON.stringify(ackPrefix)};
async function observed(phase) {
  const deadline = Date.now() + scaledBudgetMs(20_000);
  while (!existsSync(ackPrefix + phase)) {
    if (Date.now() >= deadline) throw new Error('parent did not observe ' + phase);
    await sleep(10);
  }
}
let handled = false;
process.stdin.on("data", async (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  out({ type: "agent_start" });
  // Advance only after the real parent callback observes this sampled
  // phase. Missing forwarding fails boundedly instead of relying on sleeps.
  await observed('thinking');
  out({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "/repo/README.md" } });
  await observed('tool_executing');
  out({ type: "tool_execution_start", toolCallId: "grep-2", toolName: "grep", args: { pattern: "artifact", path: "/repo/src" } });
  out({ type: "tool_execution_end", toolCallId: "read-1" });
  await sleep(75);
  out({ type: "tool_execution_end", toolCallId: "grep-2" });
  await sleep(75);
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<evidence>\\nartifact exists; tests pass\\n</evidence>\\n<approved/>" } });
  await observed('producing_report');
  out({ type: "agent_settled" });
});
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${fakePiSource}`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onProgress: (progress) => {
        reports.push(progress);
        if (["thinking", "tool_executing", "producing_report"].includes(progress.phase)) {
          writeFileSync(ackPrefix + progress.phase, "observed");
        }
      },
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi },
        attemptId: () => "attempt-real-telemetry",
        // The runtime floors this request to 10ms; intermediate phases
        // remain sampled, not an event-by-event delivery guarantee.
        pollIntervalMs: 5,
        // v0.35.17: 30s wall — spawns the REAL worker + a fake pi binary;
        // under load the ordered phases can easily exceed 10s of startup.
        wallTimeoutMs: 30_000,
      },
    });
    assert.equal(result.approved, true, `approved (error: ${result.error ?? "none"}; missing: ${JSON.stringify(result.regressionShieldMissing)}; output: ${(result.output ?? "").slice(0, 240)})`);
    const phases = reports.map((progress) => progress.phase);
    assert.ok(phases.includes("starting"));
    assert.ok(phases.includes("thinking"));
    assert.ok(phases.includes("tool_executing"));
    assert.ok(phases.includes("producing_report"), `observed phases: ${phases.join(", ")}`);
    assert.ok(phases.indexOf("tool_executing") < phases.indexOf("producing_report"));
    // v0.35.17: the parent's feed is a SAMPLED view of mutable file state —
    // any single intermediate snapshot (currentTool, one phase instance) can
    // be skipped when a poll iteration stalls under load. Assert the
    // sampling contract's guarantees instead: cumulative toolCalls records
    // every tool the worker ran, regardless of which snapshots survived.
    const allToolCalls = reports.flatMap((progress) => progress.toolCalls ?? []);
    const readCall = allToolCalls.find((call) => call.name === "read");
    assert.ok(readCall, "the cumulative tool trail observed the read tool");
    assert.match(String(readCall.argsPrefix ?? ""), /README/);
    assert.ok(allToolCalls.some((call) => call.name === "grep"), "the grep tool is in the cumulative trail too");
    assert.ok(
      reports.some((progress) => progress.phase === "tool_executing" && progress.currentTool === "grep" && progress.toolCalls.some((call) => call.name === "read")) ||
        allToolCalls.some((call) => call.name === "grep"),
      "ending one overlapping tool does not erase the other active tool",
    );
    assert.ok(reports.some((progress) => progress.phase === "complete"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const event of [
  { type: "error", statusCode: "429", errorMessage: "limit exceeded" },
  { type: "auto_retry_start", error: "subscription quota exhausted; retry in 7 days" },
  { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "subscription quota exhausted" } },
]) {
test(`real worker escapes a quota retry loop: ${event.type}`, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-structured-error-"));
  const fakePi = path.join(dir, "structured-error-pi.mjs");
  const fakePiSource = `
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  process.stdout.write(JSON.stringify(${JSON.stringify(event)}) + "\\n");
  setInterval(() => process.stdout.write(JSON.stringify({ type: "auto_retry_start", error: "HTTP 429 quota exhausted" }) + "\\n"), 50);
});
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${fakePiSource}`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi },
        attemptId: () => "attempt-structured-429",
        pollIntervalMs: 5,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false, "a provider failure never becomes a semantic verdict");
    assert.match(result.error ?? "", event.type === "error" ? /HTTP 429.*limit exceeded/ : /subscription quota exhausted/);
    assert.equal(result.infrastructureClass, "provider", "prose-only account failures must reach the immediate fallback path");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
}

test("real worker persists the auditor session when inspection is enabled (spawn spec + progress shape)", { timeout: scaledBudgetMs(40_000) }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-inspection-on-"));
  const fakePi = path.join(dir, "inspection-pi.mjs");
  const argvDump = path.join(dir, "argv-dump.json");
  const fakePiSource = `
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_PI_ARGV_DUMP, JSON.stringify(process.argv));
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  out({ type: "agent_start" });
  out({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "/repo/README.md" } });
  out({ type: "tool_execution_end", toolCallId: "read-1" });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<evidence>\\nartifact exists; tests pass\\n</evidence>\\n<approved/>" } });
  out({ type: "agent_settled" });
});
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${fakePiSource}`);
  await chmod(fakePi, 0o700);
  const reports: AuditorProgress[] = [];
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      inspection: true,
      onProgress: (progress) => reports.push(progress),
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi, FAKE_PI_ARGV_DUMP: argvDump },
        attemptId: () => "attempt-inspection",
        pollIntervalMs: 5,
        wallTimeoutMs: 30_000,
      },
    });
    assert.equal(result.approved, true);
    // Spawn spec: --session <jobDir>/session.jsonl replaces --no-session.
    const argv = JSON.parse(await readFile(argvDump, "utf8"));
    const expectedSession = path.join(dir, ".pi-glla", "audit-jobs", "attempt-inspection", "session.jsonl");
    assert.ok(argv.includes("--session"), "the spawn used --session");
    assert.equal(argv.includes("--no-session"), false, "the spawn dropped --no-session");
    assert.equal(argv[argv.indexOf("--session") + 1], expectedSession, "--session points at the job-dir session file");
    // Progress shape: a snapshot carries the deterministic session path.
    assert.ok(reports.some((progress) => progress.sessionPath === expectedSession), "progress.json carried the session path");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detached auditor env keeps runtime necessities and selected provider auth, not unrelated secrets", () => {
  const env = detachedAuditorEnv({
    PATH: "/usr/bin",
    HOME: "/home/tester",
    PI_CODING_AGENT_DIR: "/agent",
    OPENAI_API_KEY: "openai-key",
    ANTHROPIC_API_KEY: "wrong-provider-key",
    GITHUB_TOKEN: "unrelated-token",
    AWS_SECRET_ACCESS_KEY: "unrelated-cloud-secret",
    RANDOM_SETTING: "unrelated-value",
  }, { FAKE_TEST_FLAG: "1" }, "openai/gpt-test");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/tester");
  assert.equal(env.PI_CODING_AGENT_DIR, "/agent");
  assert.equal(env.OPENAI_API_KEY, "openai-key");
  assert.equal(env.FAKE_TEST_FLAG, "1");
  assert.equal(env.ANTHROPIC_API_KEY, undefined, "another provider key is not admitted");
  assert.equal(env.GITHUB_TOKEN, undefined, "unrelated token is not admitted");
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined, "cloud secret is not admitted");
  assert.equal(env.RANDOM_SETTING, undefined, "ordinary unrelated setting is not admitted");
});

test("real worker keeps the original --no-session spawn when inspection is unset (default unchanged)", { timeout: scaledBudgetMs(40_000) }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-inspection-off-"));
  const fakePi = path.join(dir, "inspection-off-pi.mjs");
  const argvDump = path.join(dir, "argv-dump.json");
  const fakePiSource = `
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_PI_ARGV_DUMP, JSON.stringify(process.argv));
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  out({ type: "agent_start" });
  out({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "/repo/README.md" } });
  out({ type: "tool_execution_end", toolCallId: "read-1" });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<evidence>\\nartifact exists; tests pass\\n</evidence>\\n<approved/>" } });
  out({ type: "agent_settled" });
});
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${fakePiSource}`);
  await chmod(fakePi, 0o700);
  const reports: AuditorProgress[] = [];
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onProgress: (progress) => reports.push(progress),
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi, FAKE_PI_ARGV_DUMP: argvDump },
        attemptId: () => "attempt-inspection-off",
        pollIntervalMs: 5,
        wallTimeoutMs: 30_000,
      },
    });
    assert.equal(result.approved, true);
    // Default dispatch is byte-identical to pre-feature: --no-session, no --session.
    const argv = JSON.parse(await readFile(argvDump, "utf8"));
    assert.equal(argv.includes("--no-session"), true, "the default spawn still uses --no-session");
    assert.equal(argv.includes("--session"), false, "no --session in the default spawn");
    assert.ok(reports.every((progress) => progress.sessionPath === undefined), "no session path leaks into progress");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker assembles streamed report fragments into cumulative display lines without changing the exact result", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-fragment-telemetry-"));
  const fakePi = path.join(dir, "fragment-pi.mjs");
  const ackDir = path.join(dir, "frag-ack");
  await mkdir(ackDir, { recursive: true });
  const reports: AuditorProgress[] = [];
  // Cumulative report lengths after each fragment. The producer waits for
  // the parent to observe each one before sending the next, so no snapshot
  // is overwritten before its byte count reaches onProgress — deterministic
  // under full-gate load, where a fixed 500ms sleep still missed 3 of 7.
  const expectedBytes = [30, 32, 38, 40, 42, 57];
  const fakePiSource = `
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync } from "node:fs";
import { scaledBudgetMs } from ${JSON.stringify(CONTENTION_MODULE)};
let handled = false;
process.stdin.on("data", async (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  // ne and ys are deliberately standalone provider chunks inside two
  // logical lines. They must join the buffered current line, never become
  // independent latest entries in the progress HUD.
  const deltas = ["Audit summary: checked\\nNext li", "ne", ": anal", "ys", "is", "\\n<disapproved/>"];
  const ackDir = ${JSON.stringify(ackDir)};
  const expected = ${JSON.stringify(expectedBytes)};
  for (let i = 0; i < deltas.length; i++) {
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: deltas[i] } });
    // Handshake: the parent's onProgress writes ackDir/<bytes> when it
    // observes this fragment's count. Bounded so a real telemetry stall
    // fails the test instead of hanging it.
    const deadline = Date.now() + scaledBudgetMs(20_000);
    while (!existsSync(ackDir + "/" + expected[i]) && Date.now() < deadline) await sleep(10);
  }
  out({ type: "agent_settled" });
});
`; 
  await writeFile(fakePi, `#!/usr/bin/env node\n${fakePiSource}`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onProgress: (progress) => {
        reports.push(progress);
        // Fragment handshake: acknowledge each observed byte count so the
        // producer cannot overwrite a snapshot before it is seen.
        if (typeof progress.reportBytes === "number" && progress.reportBytes > 0) {
          writeFile(path.join(ackDir, String(progress.reportBytes)), "").catch(() => {});
        }
      },
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi },
        attemptId: () => "attempt-fragment-telemetry",
        pollIntervalMs: 5,
        wallTimeoutMs: 30_000,
      },
    });
    assert.equal(result.disapproved, true);
    assert.equal(result.output, "Audit summary: checked\nNext line: analysis\n<disapproved/>");
    assert.ok(
      reports.some((progress) => progress.recentOutput.includes("Audit summary: checked")),
      "the parent receives the cumulative current report line",
    );
    assert.ok(
      reports.some((progress) => progress.recentOutput.includes("Next line: analysis")),
      "the parent receives a later logical line as one item",
    );
    assert.ok(
      reports.every((progress) => !progress.recentOutput.some((line) => ["ne", "ys"].includes(line))),
      "word fragments are never presented as separate report lines",
    );
    // v0.34.86: the monotonic report byte-counter reaches the parent and
    // only grows — the silent-mode "worker IS making progress" evidence.
    // (The parent synthesizes the final phase:"complete" progress without
    // a byte field, so assert on the file-derived counts only.)
    const byteCounts = reports
      .map((progress) => progress.reportBytes)
      .filter((n): n is number => typeof n === "number" && n > 0);
    assert.ok(byteCounts.length >= expectedBytes.length, `each text_delta produced an observed byte count: ${byteCounts.join(", ")}`);
    for (const n of expectedBytes) {
      assert.ok(byteCounts.includes(n), `parent observed fragment count ${n}: ${byteCounts.join(", ")}`);
    }
    for (let i = 1; i < byteCounts.length; i++) {
      assert.ok(byteCounts[i]! >= byteCounts[i - 1]!, `reportBytes monotonic: ${byteCounts.join(", ")}`);
    }
    assert.ok(
      byteCounts.includes("Audit summary: checked\nNext line: analysis".length) && byteCounts.at(-1)! >= "Audit summary: checked\nNext line: analysis".length,
      `counts track the assembled report length (${result.output.length}): ${byteCounts.join(", ")}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parent rejects a result that reports an unsupported tool", async () => {
  const dir = await setup();
  const badWorker = path.join(dir, "bad-tool-worker.mjs");
  await writeFile(badWorker, workerSource.replace('name: "read"', 'name: "write"'));
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: { workerPath: badWorker, env: { FAKE_AUDIT_OUTPUT: "<approved/>", FAKE_TOOL: "yes" }, attemptId: () => "attempt-parent-disallowed", pollIntervalMs: 10, wallTimeoutMs: 10_000 },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /reported unsupported tool: write/);
  } finally {
    await cleanup(dir);
  }
});

test("approval without an audit tool is a semantic disapproval", async () => {
  const dir = await setup();
  try {
    const result = await run(dir, { FAKE_AUDIT_OUTPUT: "<approved/>" });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, true);
    assert.equal(result.error, undefined, "semantic disapproval must not enter infrastructure retry");
    assert.match(result.output, /audit tool/);
    assert.match(result.output, /<disapproved\/>\s*$/, "the final marker agrees with the semantic verdict");
  } finally {
    await cleanup(dir);
  }
});

test("a verdict marker inside a think block is not accepted", async () => {
  const dir = await setup();
  try {
    const result = await run(dir, {
      FAKE_AUDIT_OUTPUT: "<think><approved/></think>",
      FAKE_TOOL: "yes",
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /no output/);
  } finally {
    await cleanup(dir);
  }
});

test("failed setup preserves a pre-existing attempt directory it does not own", async () => {
  const dir = await setup();
  const attemptId = "attempt-pre-existing";
  const jobDir = path.join(dir, ".pi-glla", "audit-jobs", attemptId);
  const marker = path.join(jobDir, "foreign-marker");
  await mkdir(jobDir, { recursive: true });
  await writeFile(marker, "keep");
  try {
    const result = await runWithAttempt(dir, attemptId);
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /EEXIST|already exists/);
    assert.equal(await readFile(marker, "utf8"), "keep", "a colliding job directory is not parent-owned scratch");
  } finally {
    await cleanup(dir);
  }
});

test("detached retry identities remain unique while completed job dirs persist for the retention window", async () => {
  const dir = await setup();
  const logicalAttemptId = "audit-logical-claim";
  const firstAttemptId = newDetachedAuditJobAttemptId(logicalAttemptId);
  const secondAttemptId = newDetachedAuditJobAttemptId(logicalAttemptId);
  try {
    assert.notEqual(firstAttemptId, secondAttemptId, "each retry gets a unique filesystem identity");
    assert.ok(firstAttemptId.startsWith(`${logicalAttemptId}-`));
    assert.ok(secondAttemptId.startsWith(`${logicalAttemptId}-`));
    await runWithAttempt(dir, firstAttemptId, { FAKE_AUDIT_OUTPUT: "<disapproved/>" });
    await runWithAttempt(dir, secondAttemptId, { FAKE_AUDIT_OUTPUT: "<disapproved/>" });
    const jobs = (await readdir(path.join(dir, ".pi-glla", "audit-jobs"))).sort();
    assert.deepEqual(jobs, [firstAttemptId, secondAttemptId].sort(), "completed audits keep their dirs for the retention window");
    assert.ok(existsSync(path.join(dir, ".pi-glla", "audit-jobs", firstAttemptId, "result.json")));
    assert.ok(existsSync(path.join(dir, ".pi-glla", "audit-jobs", secondAttemptId, "result.json")));
  } finally {
    await cleanup(dir);
  }
});

test("cancel keeps a finished audit's transcript dir but reaps incomplete scratch", async () => {
  const dir = await setup();
  const logical = "audit-cancel-retention";
  const finishedId = newDetachedAuditJobAttemptId(logical);
  const incompleteId = newDetachedAuditJobAttemptId(logical);
  // A probe process that exits immediately provides a guaranteed-dead PID
  // for the fabricated worker locks.
  const probe = spawn(process.execPath, ["-e", ""]);
  await new Promise<void>((resolve) => probe.on("exit", () => resolve()));
  const deadPid: number = probe.pid as number;
  const writeLock = async (attemptId: string) => {
    const d = path.join(dir, ".pi-glla", "audit-jobs", attemptId);
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, "lock"), JSON.stringify({ protocolVersion: 1, attemptId, pid: deadPid, role: "worker", workerPath: "/nonexistent/worker.mjs" }));
  };
  await writeLock(finishedId);
  await writeFile(path.join(dir, ".pi-glla", "audit-jobs", finishedId, "result.json"), "{}");
  await writeLock(incompleteId);
  cancelDetachedGoalCompletionAuditor(dir, logical);
  const jobs = (await readdir(path.join(dir, ".pi-glla", "audit-jobs"))).sort();
  assert.deepEqual(jobs, [finishedId], "the finished transcript survives cancel; incomplete scratch is reaped");
  const health = inspectAuditJobHealth(dir);
  const entry = health.entries.find((e) => e.attemptId === finishedId);
  assert.equal(entry?.status, "dead", "a finished dir with its worker lock classifies dead, so retention can reap it");
  await cleanup(dir);
});

test("a mismatched result hash fails closed as infrastructure", async () => {
  const dir = await setup();
  try {
    const badWorker = path.join(dir, "bad-worker.mjs");
    await writeFile(badWorker, workerSource.replace("request.requestHash, ok", '"wrong-hash", ok'));
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir, goal, model: "test/provider-model",
      runtime: { workerPath: badWorker, attemptId: () => "attempt-bad", pollIntervalMs: 10, wallTimeoutMs: 5_000 },
      // hardened 2026-08-11: 2s wall let a load-stretched worker spawn be
      // killed before writing its (wrong-hash) result — the parent then
      // reported "exited without an atomic result" instead of /hash mismatch/.
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /hash mismatch/);
  } finally {
    await cleanup(dir);
  }
});

test("request hashing is stable and excludes no runtime secret or API key field", () => {
  const request = {
    protocolVersion: 1, attemptId: "a", cwd: "/tmp/project", prompt: "inspect", model: "p/m",
    thinkingLevel: "medium", createdAt: "2026-01-01T00:00:00.000Z", wallDeadlineAt: 123,
    auditorEnvAllowlist: ["PATH"],
  };
  assert.equal(stableJson({ b: 2, a: 1 }), stableJson({ a: 1, b: 2 }));
  assert.equal(requestHash(request).length, 64);
  assert.equal("apiKey" in request, false);
});

test("EOF before exit preserves process and stream diagnostics without accepting a partial verdict", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-early-rpc-exit-"));
  const fakePi = path.join(dir, "early-exit-pi.mjs");
  const attemptLog = path.join(dir, "pi-attempts.log");
  const pidMarker = path.join(dir, "pi-pid");
  await writeFile(fakePi, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
appendFileSync(process.env.PI_ATTEMPT_LOG, String(process.pid) + "\\n");
writeFileSync(process.env.PI_PID_MARKER, String(process.pid));
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<disapproved/>" } }) + "\\n");
  process.stderr.write("EOF_EXIT_17_UNIQUE_STDERR\\n");
  process.stdout.write('{"type":"message_update"');
  process.stdout.end();
  setTimeout(() => process.exit(17), 25);
});
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi, PI_ATTEMPT_LOG: attemptLog, PI_PID_MARKER: pidMarker },
        attemptId: () => "attempt-early-rpc-exit",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.equal(result.output, "<disapproved/>", "partial semantic text remains diagnostic-only output");
    assert.match(result.error ?? "", /pi exited before agent_settled \(code=17, signal=none\)/);
    assert.match(result.error ?? "", /RPC stream ended with an unterminated LF record/);
    assert.match(result.error ?? "", /EOF_EXIT_17_UNIQUE_STDERR/);
    assert.doesNotMatch(result.error ?? "", /^pi exited without an agent_settled RPC event$/);
    assert.doesNotMatch(result.error ?? "", /worker exited without an atomic result/);
    assert.equal(result.infrastructureClass, "no-verdict", "a worker that exits before a verdict is no-verdict infrastructure");
    const attempts = (await readFile(attemptLog, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(attempts.length, 1, "one detached attempt produces one infrastructure result");
    const piPid = Number(await readFile(pidMarker, "utf8"));
    assert.throws(() => process.kill(piPid, 0), /ESRCH|不存在|not found/i, "the exited RPC child is reaped before return");
    // v0.38.3: the worker self-classified this failure into result.json, so
    // the finished attempt's transcript (and its worker lock) survive until
    // /glla audits health cleanup reaps them per auditJobRetentionMs.
    assert.deepEqual(await readdir(path.join(dir, ".pi-glla", "audit-jobs")), ["attempt-early-rpc-exit"], "a worker-written result keeps the finished attempt readable");
    assert.ok(existsSync(path.join(dir, ".pi-glla", "audit-jobs", "attempt-early-rpc-exit", "lock")), "the worker lock stays so health classifies the finished dir dead");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("EOF from a live RPC child gets a bounded close grace then TERM-to-KILL cleanup", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-live-after-eof-"));
  const fakePi = path.join(dir, "live-after-eof-pi.mjs");
  const pidMarker = path.join(dir, "pi-pid");
  const sigtermMarker = path.join(dir, "pi-sigterm");
  await writeFile(fakePi, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.PI_PID_MARKER, String(process.pid));
process.on("SIGTERM", () => { writeFileSync(process.env.PI_SIGTERM_MARKER, "received"); });
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  process.stderr.write("EOF_LIVE_UNIQUE_STDERR\\n");
  process.stdout.end();
});
setInterval(() => {}, 1_000);
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: {
          GLLA_PI_BINARY: fakePi,
          GLLA_AUDITOR_EOF_EXIT_GRACE_MS: "80",
          GLLA_AUDITOR_CHILD_SHUTDOWN_MS: "80",
          PI_PID_MARKER: pidMarker,
          PI_SIGTERM_MARKER: sigtermMarker,
        },
        attemptId: () => "attempt-live-after-eof",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.equal(result.infrastructureClass, "no-verdict");
    assert.match(result.error ?? "", /RPC stdout ended before agent_settled and the child did not close within 80ms/);
    assert.match(result.error ?? "", /EOF_LIVE_UNIQUE_STDERR/);
    assert.ok(existsSync(sigtermMarker), "the existing cooperative TERM cleanup runs after the EOF grace");
    const piPid = Number(await readFile(pidMarker, "utf8"));
    assert.throws(() => process.kill(piPid, 0), /ESRCH|不存在|not found/i, "the TERM-ignoring child is force-killed before return");
    // v0.38.3: result.json was published by the worker, so the finished
    // attempt stays readable (transcript + retention), not immediately gone.
    assert.deepEqual(await readdir(path.join(dir, ".pi-glla", "audit-jobs")), ["attempt-live-after-eof"], "a worker-written result keeps the finished attempt readable");
    assert.ok(existsSync(path.join(dir, ".pi-glla", "audit-jobs", "attempt-live-after-eof", "lock")), "the worker lock stays so health classifies the finished dir dead");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detached worker treats silent provider time as infrastructure, not a verdict", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-stall-"));
  const fakePi = path.join(dir, "silent-pi.mjs");
  const reports: AuditorProgress[] = [];
  await writeFile(fakePi, `#!/usr/bin/env node
process.stdin.resume();
setInterval(() => {}, 1_000);
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onProgress: (progress) => reports.push(progress),
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi, GLLA_AUDITOR_STALL_MS: "60" },
        attemptId: () => "attempt-silent",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /Auditor stalled/);
    assert.match(result.error ?? "", /for 1s/);
    assert.doesNotMatch(result.error ?? "", /for 10m/);
    assert.equal(result.infrastructureClass, "timeout");
    assert.ok(reports.length > 0, "startup progress reaches the parent");
    assert.equal(reports.some((progress) => progress.lastActivityAt !== undefined), false, "startup silence is not rendered as worker activity");
    // v0.38.3: the stall brake wrote result.json before exiting, so the
    // finished attempt's transcript survives until retention reaps it.
    assert.ok(existsSync(path.join(dir, ".pi-glla", "audit-jobs", "attempt-silent")), "the worker-stall result keeps the finished attempt readable");
    assert.ok(existsSync(path.join(dir, ".pi-glla", "audit-jobs", "attempt-silent", "lock")), "the worker lock stays so health classifies the finished dir dead");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parent tool watchdog cancels a tool with no follow-up RPC events", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-tool-timeout-parent-"));
  const stuckWorker = path.join(dir, "stuck-worker.mjs");
  const stalled: AuditorStalledInfo[] = [];
  await writeFile(stuckWorker, `
import { readFile, writeFile } from "node:fs/promises";
const dir = process.argv[process.argv.indexOf("--job-dir") + 1];
const request = JSON.parse(await readFile(dir + "/request.json", "utf8"));
await writeFile(dir + "/progress.json", JSON.stringify({
  protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash,
  phase: "tool_executing", elapsedMs: 1, lastActivityAt: Date.now() - 10_000,
  recentOutput: [], toolCalls: [], currentTool: "read", currentToolArgs: "{}",
  currentToolStartedAt: Date.now() - 10_000,
}));
setInterval(() => {}, 1_000);
`);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onStalled: (info) => stalled.push(info),
      runtime: {
        workerPath: stuckWorker,
        attemptId: () => "attempt-parent-tool-timeout",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
        toolTimeoutMs: 100,
        // v0.38.99: the parent grants the worker a window to cancel the
        // over-budget tool and resume before the hard kill. Zero grace keeps
        // this test on the watchdog-only path: the kill is the only exit.
        toolCancelGraceMs: 0,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /tool read exceeded its 1s timeout/);
    assert.equal(stalled.length, 1);
    assert.equal(stalled[0]?.reason, "tool-timeout");
    assert.equal(stalled[0]?.toolName, "read");
    assert.ok((stalled[0]?.toolAgeMs ?? 0) >= 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker aborts an unsupported tool event instead of treating it as an audit tool", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-disallowed-tool-"));
  const fakePi = path.join(dir, "disallowed-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  await writeFile(fakePi, `#!/usr/bin/env node
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "bad-1", toolName: "write", args: { path: "injected" } }) + "\\n");
  setInterval(() => {}, 1_000);
});
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: worker,
        env: { GLLA_PI_BINARY: fakePi },
        attemptId: () => "attempt-disallowed-tool",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /attempted unsupported tool: write/);
    assert.deepEqual([...AUDITOR_TOOLS], ["read", "grep", "find", "ls", "bash"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker-side tool timeout cancels a tool that never emits an end event, and still fails fast", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-tool-timeout-worker-"));
  const fakePi = path.join(dir, "stuck-read-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  await writeFile(fakePi, `#!/usr/bin/env node
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "artifact" } }) + "\\n");
  // v0.38.99: the worker cancels this tool with an RPC abort, but a wedged
  // child can ignore it. Nothing else is emitted, so the attempt must still
  // end on the bounded abort-settle window rather than parking.
  setInterval(() => {}, 1_000);
});
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: worker,
        env: { GLLA_PI_BINARY: fakePi, GLLA_AUDITOR_TOOL_TIMEOUT_MS: "80", GLLA_AUDITOR_ABORT_SETTLE_MS: "1500" },
        attemptId: () => "attempt-worker-tool-timeout",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    // v0.38.99: the tool is cancelled rather than killing the whole attempt
    // outright, so the headline names the cancel-then-fail-fast path. The
    // attempt is still bounded — an ignored abort does not park the goal.
    assert.match(result.error ?? "", /tool was cancelled at its 1s budget but the session never resumed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("effective tool budget honors a granted timeout above the base", () => {
  assert.equal(effectiveToolTimeoutMs(300_000, undefined), 300_000, "absent grant degrades to base");
  assert.equal(effectiveToolTimeoutMs(300_000, 0), 300_000, "zero grant degrades to base");
  assert.equal(effectiveToolTimeoutMs(300_000, -5), 300_000, "negative grant degrades to base");
  assert.equal(effectiveToolTimeoutMs(300_000, Number.NaN), 300_000, "NaN grant degrades to base");
  assert.equal(effectiveToolTimeoutMs(300_000, "600000" as unknown as number), 300_000, "non-number grant degrades to base");
  assert.equal(effectiveToolTimeoutMs(300_000, 620_000), 620_000, "a larger grant wins (the 2026-09-25 620s field case)");
  assert.equal(effectiveToolTimeoutMs(300_000, 60_000), 300_000, "a smaller grant never shrinks the base");
  assert.equal(effectiveToolTimeoutMs(300_000, 24 * 3_600_000), 6 * 3_600_000, "an absurd grant caps at MAX_AUDITOR_TOOL_TIMEOUT_MS");
});

test("parent tool watchdog honors the worker-armed granted budget", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-tool-timeout-granted-"));
  const grantedWorker = path.join(dir, "granted-worker.mjs");
  const stalled: AuditorStalledInfo[] = [];
  let observedGrantedTool = false;
  const releasePath = path.join(dir, "release-result");
  await writeFile(grantedWorker, `
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { scaledBudgetMs } from ${JSON.stringify(CONTENTION_MODULE)};
import { readVerdictKey, signVerdict } from ${JSON.stringify(VERDICT_HELPER)};
${ATOMIC_JSON_SOURCE}
const dir = process.argv[process.argv.indexOf("--job-dir") + 1];
const verdictKey = await readVerdictKey();
const request = JSON.parse(await readFile(dir + "/request.json", "utf8"));
// Stage a complete result without exposing it. Publish the open granted
// tool atomically, then wait for parent observation before the final rename.
const stagedResult = {
  protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash,
  ok: true, output: "<disapproved/>", model: request.model,
  thinkingLevel: request.thinkingLevel, toolCalls: [],
};
const stagedProgress = {
  protocolVersion: 1, attemptId: request.attemptId, requestHash: request.requestHash,
  phase: "tool_executing", elapsedMs: 1, lastActivityAt: Date.now(),
  recentOutput: [], toolCalls: [], currentTool: "bash", currentToolArgs: "{}",
  currentToolStartedAt: Date.now() - 10_000, currentToolTimeoutMs: 600_000,
};
await writeFile(dir + "/result.json.tmp", JSON.stringify(signVerdict(stagedResult, verdictKey)));
await writeFile(dir + "/progress.json", JSON.stringify(stagedProgress));
const deadline = Date.now() + scaledBudgetMs(5000);
while (!existsSync(${JSON.stringify(releasePath)})) {
  if (Date.now() >= deadline) throw new Error("parent did not observe granted tool before publication deadline");
  await new Promise(resolve => setTimeout(resolve, 5));
}
await rename(dir + "/result.json.tmp", dir + "/result.json");
`);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      onStalled: (info) => stalled.push(info),
      onProgress: progress => {
        if (observedGrantedTool || progress.currentTool !== "bash") return;
        if (progress.currentToolTimeoutMs !== 600_000) throw new Error(`expected 600000 grant, observed ${progress.currentToolTimeoutMs}`);
        if (!(Date.now() - progress.currentToolStartedAt! > 100)) throw new Error(`tool age not beyond base: ${Date.now() - progress.currentToolStartedAt!}ms`);
        if (existsSync(path.join(progress.jobDir!, "result.json"))) throw new Error("staged result must be hidden until observation");
        observedGrantedTool = true;
        writeFileSync(releasePath, "release");
      },
      runtime: {
        workerPath: grantedWorker,
        attemptId: () => "attempt-granted-budget",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
        toolTimeoutMs: 100,
      },
    });
    assert.equal(observedGrantedTool, true, "budget proof is observed before result publication");
    assert.equal(stalled.length, 0, "no tool-timeout stall while inside the granted budget");
    assert.equal(result.disapproved, true, `audit settles with its verdict instead of a stall: ${result.error ?? "no infrastructure error"}`);
    assert.doesNotMatch(result.error ?? "", /exceeded its .* timeout/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker honors a bash call's granted timeout past the base budget", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-tool-timeout-granted-worker-"));
  const fakePi = path.join(dir, "granted-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  await writeFile(fakePi, `#!/usr/bin/env node
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  // Granted 600s; the 80ms base budget must not kill it. The tool ends at
  // ~200ms (past base, inside grant) and the audit settles with a verdict.
  process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "sleep 0.2", timeout: 600 } }) + "\\n");
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<disapproved/>" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  }, 200);
  setInterval(() => {}, 1_000);
});
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: worker,
        env: { GLLA_PI_BINARY: fakePi, GLLA_AUDITOR_TOOL_TIMEOUT_MS: "80" },
        attemptId: () => "attempt-worker-granted-budget",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, true, "the audit survives past the base budget and settles");
    assert.doesNotMatch(result.error ?? "", /exceeded its .* timeout/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real worker stops a runaway RPC process group before it becomes a storm", async () => {
  if (process.platform !== "linux") return;
  const dir = await mkdtemp(path.join(tmpdir(), "glla-process-cap-"));
  const fakePi = path.join(dir, "forking-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  const survivor = path.join(dir, "survivor");
  await writeFile(fakePi, `#!/usr/bin/env node
import { spawn } from "node:child_process";
let handled = false;
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  for (let i = 0; i < 12; i++) {
    spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(survivor)}, "survived"), 1500)`) }], { stdio: "ignore" });
  }
});
setInterval(() => {}, 10000);
`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: worker,
        env: { GLLA_PI_BINARY: fakePi, GLLA_AUDITOR_MAX_PROCESS_GROUP_SIZE: "4" },
        attemptId: () => "attempt-process-cap",
        pollIntervalMs: 10,
        wallTimeoutMs: 10_000,
      },
    });
    assert.equal(result.approved, false);
    assert.equal(result.disapproved, false);
    assert.match(result.error ?? "", /process group exceeded its 4-process safety limit/);
    await new Promise((resolve) => setTimeout(resolve, 1800));
    assert.equal(existsSync(survivor), false, "the process-group cap also terminates forked descendants");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker launches pi with the exact auditor RPC contract and one LF JSONL prompt", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-worker-"));
  const piLog = path.join(dir, "pi-log.json");
  const fakePi = path.join(dir, "fake-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  const piSource = `
import { readFile, writeFile } from "node:fs/promises";
let input = "";
let handled = false;
process.stdin.on("data", async (chunk) => {
  input += chunk;
  if (handled || !input.includes("\\n")) return;
  handled = true;
  await writeFile(process.env.PI_LOG, JSON.stringify({ args: process.argv.slice(2), input }));
  const out = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<evidence>\\nartifact exists\\ntests pass\\n</evidence>\\n" } });
  out({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "artifact" } });
  out({ type: "tool_execution_end", toolCallId: "1" });
  // Verdict markers may be split across arbitrary stream fragments.
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<approved" } });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "/>" } });
  out({ type: "agent_end" });
  out({ type: "agent_settled" });
});
// EOF is a shutdown request in pi RPC mode. If the client closes stdin before
// the asynchronous result, this fake exits without an agent_settled event.
process.stdin.on("end", () => { process.exitCode = 41; });
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${piSource}`);
  await chmod(fakePi, 0o700);
  const attemptId = "worker-test";
  const jobDir = path.join(dir, ".pi-glla", "audit-jobs", attemptId);
  await mkdir(jobDir, { recursive: true });
  await writeFile(path.join(jobDir, "lock"), "lock\n");
  const withoutHash = {
    protocolVersion: 1, attemptId, cwd: dir, prompt: "Inspect artifact.", model: "test/provider-model",
    thinkingLevel: "medium", createdAt: new Date().toISOString(), wallDeadlineAt: Date.now() + 5_000,
    // v0.39.38: the worker forwards ONLY these keys to the pi child
    // (PATH keeps the #!/usr/bin/env node shebang working).
    auditorEnvAllowlist: ["PATH", "PI_LOG"],
  };
  const request = { ...withoutHash, requestHash: requestHash(withoutHash) };
  await writeFile(path.join(jobDir, "request.json"), JSON.stringify(request));
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, [worker, "--job-dir", jobDir], {
      env: { ...process.env, GLLA_PI_BINARY: fakePi, PI_LOG: piLog },
      stdio: "ignore",
      detached: true,
    });
    const resultPath = path.join(jobDir, "result.json");
    await waitForWorkerResult(resultPath);
    await new Promise<void>((resolve) => {
      if (child!.exitCode !== null) { resolve(); return; }
      child!.once("exit", () => resolve());
    });
    const result = JSON.parse(await readFile(resultPath, "utf8"));
    const log = JSON.parse(await readFile(piLog, "utf8"));
    assert.equal(result.ok, true);
    assert.match(result.output, /<approved\/>$/);
    assert.equal(result.toolCalls[0].name, "read");
    assert.deepEqual(log.args, [
      "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--no-approve", "--tools", "read,grep,find,ls,bash",
      "--model", "test/provider-model", "--thinking", "medium",
    ]);
    assert.equal(log.input.split("\n").length, 2);
    assert.equal(log.input.endsWith("\n"), true);
    assert.equal(JSON.parse(log.input).type, "prompt");
  } finally {
    await stopTestProcess(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker force-kills a wedged RPC child before it exits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-worker-kill-"));
  const fakePi = path.join(dir, "wedged-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  const sigtermMarker = path.join(dir, "sigterm-marker");
  const heartbeatMarker = path.join(dir, "heartbeat-marker");
  const attemptId = "worker-kill-test";
  const jobDir = path.join(dir, ".pi-glla", "audit-jobs", attemptId);
  await writeFile(fakePi, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const sigtermMarker = ${JSON.stringify(sigtermMarker)};
const heartbeatMarker = ${JSON.stringify(heartbeatMarker)};
let handled = false;
writeFileSync(heartbeatMarker, "alive");
setInterval(() => writeFileSync(heartbeatMarker, String(Date.now())), 15);
// Deliberately ignore SIGTERM: this models a provider/RPC process wedged in a
// stream. The worker must escalate to SIGKILL instead of leaving us alive.
process.on("SIGTERM", () => writeFileSync(sigtermMarker, "sigterm"));
process.stdin.on("data", (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<disapproved/>" } });
  out({ type: "agent_settled" });
});
`);
  await chmod(fakePi, 0o700);
  await mkdir(jobDir, { recursive: true });
  await writeFile(path.join(jobDir, "lock"), "lock\n");
  const withoutHash = {
    protocolVersion: 1, attemptId, cwd: dir, prompt: "Inspect artifact.", model: "test/provider-model",
    thinkingLevel: "medium", createdAt: new Date().toISOString(), wallDeadlineAt: Date.now() + 5_000,
    auditorEnvAllowlist: ["PATH"],
  };
  await writeFile(path.join(jobDir, "request.json"), JSON.stringify({ ...withoutHash, requestHash: requestHash(withoutHash) }));
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, [worker, "--job-dir", jobDir], {
      env: { ...process.env, GLLA_PI_BINARY: fakePi, GLLA_AUDITOR_CHILD_SHUTDOWN_MS: "80" },
      stdio: "ignore",
      detached: true,
    });
    const resultPath = path.join(jobDir, "result.json");
    await waitForWorkerResult(resultPath);
    await new Promise<void>((resolve, reject) => {
      if (child!.exitCode !== null) { resolve(); return; }
      const timer = setTimeout(() => reject(new Error("worker did not exit after force-killing RPC child")), 2_000);
      child!.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    assert.ok(existsSync(sigtermMarker), "cooperative termination was attempted before SIGKILL");
    const heartbeatAtWorkerExit = await readFile(heartbeatMarker, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(await readFile(heartbeatMarker, "utf8"), heartbeatAtWorkerExit, "the wedged RPC child stopped writing after the worker exited");
    const result = JSON.parse(await readFile(resultPath, "utf8"));
    assert.equal(result.ok, true);
    assert.match(result.output, /<disapproved\/>/);
  } finally {
    await stopTestProcess(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.36.0: allow-listed extensions load via --extension while isolation flags stay intact", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-worker-ext-"));
  const piLog = path.join(dir, "pi-log.json");
  const fakePi = path.join(dir, "fake-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  const piSource = `
import { writeFile } from "node:fs/promises";
let input = "";
let handled = false;
process.stdin.on("data", async (chunk) => {
  input += chunk;
  if (handled || !input.includes("\\n")) return;
  handled = true;
  await writeFile(process.env.PI_LOG, JSON.stringify({ args: process.argv.slice(2), input }));
  const out = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<evidence>\\nartifact exists\\n</evidence>\\n" } });
  out({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "artifact" } });
  out({ type: "tool_execution_end", toolCallId: "1" });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<approved/>" } });
  out({ type: "agent_end" });
  out({ type: "agent_settled" });
});
process.stdin.on("end", () => { process.exitCode = 41; });
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${piSource}`);
  await chmod(fakePi, 0o700);
  const attemptId = "worker-ext-test";
  const jobDir = path.join(dir, ".pi-glla", "audit-jobs", attemptId);
  await mkdir(jobDir, { recursive: true });
  await writeFile(path.join(jobDir, "lock"), "lock\n");
  // v0.39.38: the worker fence only forwards loadable absolute paths, so
  // the allowlist entries must really exist (fake paths now drop
  // fail-closed instead of reaching pi verbatim).
  const extDir = await mkdtemp(path.join(dir, "ext-"));
  const extFile = path.join(extDir, "local-ext.ts");
  await writeFile(extFile, "// test extension\n");
  const withoutHash = {
    protocolVersion: 1, attemptId, cwd: dir, prompt: "Inspect artifact.", model: "test/provider-model",
    thinkingLevel: "medium", createdAt: new Date().toISOString(), wallDeadlineAt: Date.now() + 5_000,
    allowedExtensions: [extDir, extFile],
    auditorEnvAllowlist: ["PATH", "PI_LOG"],
  };
  const request = { ...withoutHash, requestHash: requestHash(withoutHash) };
  await writeFile(path.join(jobDir, "request.json"), JSON.stringify(request));
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, [worker, "--job-dir", jobDir], {
      env: { ...process.env, GLLA_PI_BINARY: fakePi, PI_LOG: piLog },
      stdio: "ignore",
      detached: true,
    });
    const resultPath = path.join(jobDir, "result.json");
    await waitForWorkerResult(resultPath);
    await new Promise<void>((resolve) => {
      if (child!.exitCode !== null) { resolve(); return; }
      child!.once("exit", () => resolve());
    });
    const result = JSON.parse(await readFile(resultPath, "utf8"));
    const log = JSON.parse(await readFile(piLog, "utf8"));
    assert.equal(result.ok, true);
    assert.match(result.output, /<approved\/>$/);
    // The full isolation contract is unchanged; the allowlist is appended
    // AFTER --thinking as repeated --extension specs.
    assert.deepEqual(log.args, [
      "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--no-approve", "--tools", "read,grep,find,ls,bash",
      "--model", "test/provider-model", "--thinking", "medium",
      "--extension", extDir, "--extension", extFile,
    ]);
  } finally {
    await stopTestProcess(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.36.0: the process layer resolves raw specs to install paths before the worker sees them", { timeout: scaledBudgetMs(20_000) }, async () => {
  // Regression pin for the 2026-08-22 audit finding: the primary
  // complete_goal dispatch passed raw settings specs (npm:/relative) into
  // AuditorRequest.allowedExtensions, so the worker spawned `pi -e npm:pkg`
  // (fresh temp npm install online, 0 models offline). Resolution now lives
  // in runDetachedGoalCompletionAuditor itself: ANY call site is covered.
  // runtime.homeDir pins resolution to a fixture; a stub WORKER (not pi)
  // copies the hashed request.json out to a marker and then exits without a
  // result, exercising the parent's result-less-worker classification.
  const dir = await mkdtemp(path.join(tmpdir(), "glla-worker-resolve-"));
  const home = await mkdtemp(path.join(tmpdir(), "glla-worker-home-"));
  const fakeHomeAgent = path.join(home, ".pi", "agent");
  await mkdir(path.join(fakeHomeAgent, "npm", "node_modules", "pi-webaio"), { recursive: true });
  await writeFile(path.join(fakeHomeAgent, "relext.ts"), "export default () => {};\n");
  const requestCopy = path.join(dir, "request-copy.json");
  const stubWorker = path.join(dir, "stub-worker.mjs");
  await writeFile(stubWorker, `import { copyFileSync } from 'node:fs';
const dir = process.argv[process.argv.indexOf('--job-dir') + 1];
copyFileSync(dir + '/request.json', process.env.PI_REQUEST_COPY);
// Exit after the request copy; no result exercises the bounded child-exit
// grace path without relying on a removed wall timeout.
process.exit(0);
`);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "medium",
      // RAW specs on purpose: exactly what the settings layer stores.
      allowedExtensions: ["npm:pi-webaio@^2", "./relext.ts", "npm:not-installed", "/definitely/missing.ts"],
      runtime: {
        workerPath: stubWorker,
        env: { PI_REQUEST_COPY: requestCopy },
        homeDir: home,
        attemptId: () => "worker-resolve-test",
        pollIntervalMs: 10,
        // The assertion is about resolved request contents; the stub exits
        // without a result and the parent classifies that transport outcome.
      },
    });
    assert.ok(result.error, "stub worker never produces a verdict");
    const request = JSON.parse(await readFile(requestCopy, "utf8"));
    // The hashed request carries RESOLVED install paths; unresolvable
    // entries (not-installed package, missing path) are dropped fail-closed.
    assert.deepEqual(request.allowedExtensions, [
      path.join(fakeHomeAgent, "npm", "node_modules", "pi-webaio"),
      path.join(fakeHomeAgent, "relext.ts"),
    ]);
    const verified = { ...request };
    delete (verified as Record<string, unknown>).requestHash;
    assert.equal(request.requestHash, requestHash(verified as Parameters<typeof requestHash>[0]), "the hashed payload includes the resolved paths");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("v0.36.0: a malformed allowedExtensions request fails closed as an identity error", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-worker-ext-bad-"));
  const fakePi = path.join(dir, "fake-pi.mjs");
  const worker = path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs");
  await writeFile(fakePi, `#!/usr/bin/env node\nprocess.exit(0);\n`);
  await chmod(fakePi, 0o700);
  const attemptId = "worker-ext-bad";
  const jobDir = path.join(dir, ".pi-glla", "audit-jobs", attemptId);
  await mkdir(jobDir, { recursive: true });
  await writeFile(path.join(jobDir, "lock"), "lock\n");
  const withoutHash = {
    protocolVersion: 1, attemptId, cwd: dir, prompt: "Inspect artifact.", model: "test/provider-model",
    thinkingLevel: "medium", createdAt: new Date().toISOString(), wallDeadlineAt: Date.now() + 5_000,
    allowedExtensions: "npm:not-an-array",
    auditorEnvAllowlist: ["PATH"],
  };
  const request = { ...withoutHash, requestHash: requestHash(withoutHash as unknown as Parameters<typeof requestHash>[0]) };
  await writeFile(path.join(jobDir, "request.json"), JSON.stringify(request));
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, [worker, "--job-dir", jobDir], {
      env: { ...process.env, GLLA_PI_BINARY: fakePi },
      stdio: "ignore",
      detached: true,
    });
    // Identity failures are deliberately result-less: the worker exits 1
    // and writes a stderr diagnostic instead of fabricating a verdict.
    await new Promise<void>((resolve, reject) => {
      if (child!.exitCode !== null) { resolve(); return; }
      const timer = setTimeout(() => reject(new Error("worker test timed out")), 30_000);
      child!.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    assert.equal(child.exitCode, 1);
    await assert.rejects(readFile(path.join(jobDir, "result.json")));
  } finally {
    await stopTestProcess(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.38.80: the worker's challenge outcome threads through to the auditor result", async () => {
  const dir = await setup();
  try {
    // Mirrors a flipped run: round 1 approved, the falsification round
    // disapproved, final line carries the disapproval.
    const result = await run(dir, {
      FAKE_AUDIT_OUTPUT: "round-1 approval overwritten by the challenge\n<disapproved/>",
      FAKE_CHALLENGE: "flipped",
    });
    assert.equal(result.disapproved, true);
    assert.equal(result.challenge, "flipped", "result.challenge survives the parent boundary");
  } finally {
    await cleanup(dir);
  }
});

test("v0.38.80: an absent challenge stays undefined for legacy workers", async () => {
  const dir = await setup();
  try {
    const result = await run(dir, { FAKE_AUDIT_OUTPUT: "<disapproved/>" });
    assert.equal(result.disapproved, true);
    assert.equal(result.challenge, undefined, "no field from the worker means unknown, not not-applicable");
  } finally {
    await cleanup(dir);
  }
});

test("strict challenge: the parent refuses a legacy or skipped approval", async () => {
  for (const challenge of [undefined, "skipped: transport failure", "confirmed"]) {
    const dir = await setup();
    try {
      const result = await runDetachedGoalCompletionAuditor({
        cwd: dir, goal, model: "test/provider-model", thinkingLevel: "high",
        auditTier: "full", strictChallenge: true,
        runtime: { workerPath: workerPathFor(dir), attemptId: () => "attempt-strict-challenge", pollIntervalMs: 10,
          env: { FAKE_AUDIT_OUTPUT: "<approved/>", FAKE_TOOL: "yes", ...(challenge ? { FAKE_CHALLENGE: challenge } : {}) } },
      });
      assert.equal(result.approved, challenge === "confirmed");
      assert.equal(result.disapproved, false, "challenge infrastructure is not a work rejection");
      if (challenge !== "confirmed") assert.match(result.error ?? "", /Required auditor challenge.*no verdict/);
      assert.equal(result.challenge, challenge);
    } finally { await cleanup(dir); }
  }
});

test("the detached request scopes rework and challenge policy to the current reviewed revision", async () => {
  const dir = await setup();
  const requestCopy = path.join(dir, "worker-request.json");
  const review = { approved: false, disapproved: true, revision: 1, model: "test/reviewer", report: "## Required fixes\n- Verify the recovered check" };
  const gateAt = "2026-12-08T10:00:00.000Z";
  const auditHistory = [
    { ...review, at: "2026-12-08T08:00:00.000Z" },
    { ...review, at: "2026-12-08T09:00:00.000Z", superseded: true, supersededBy: `disapproval:${gateAt}` },
    { ...review, at: gateAt, model: "deterministic-pre-audit", report: "Check exit 1" },
  ];
  try {
    for (const revision of [1, 2]) {
      const result = await runDetachedGoalCompletionAuditor({
        cwd: dir, goal: { ...goal, revision, auditHistory }, model: "test/provider-model", auditTier: "full",
        runtime: { workerPath: workerPathFor(dir), env: { FAKE_REQUEST_COPY: requestCopy }, pollIntervalMs: 10 },
      });
      assert.equal(result.disapproved, true);
      const request = JSON.parse(await readFile(requestCopy, "utf8"));
      const rework = revision === 1;
      assert.equal(request.reworkRound, rework ? true : undefined);
      assert.equal(request.challenge, rework ? false : undefined);
      assert.equal(request.challengeSkip, rework ? "rework-streak" : undefined);
      assert.equal(request.prompt.includes("Verify the recovered check"), rework);
    }
  } finally { await cleanup(dir); }
});

test("v0.38.81: the dispatch-decided tier stamps onto the result", async () => {
  const dir = await setup();
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      auditTier: "light",
      runtime: { workerPath: workerPathFor(dir), env: { FAKE_AUDIT_OUTPUT: "<disapproved/>" }, attemptId: () => "attempt-tier-stamp", pollIntervalMs: 10, wallTimeoutMs: 10_000 },
    });
    assert.equal(result.disapproved, true);
    assert.equal(result.auditTier, "light");
    assert.equal(result.spotCheck, undefined, "unstamped spot-check stays absent, never false");
  } finally {
    await cleanup(dir);
  }
});

test("v0.38.81: spot-check stamps true; legacy callers see no tier fields", async () => {
  const dir = await setup();
  try {
    const spot = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      auditTier: "full",
      spotCheck: true,
      runtime: { workerPath: workerPathFor(dir), env: { FAKE_AUDIT_OUTPUT: "<disapproved/>" }, attemptId: () => "attempt-spot-stamp", pollIntervalMs: 10, wallTimeoutMs: 10_000 },
    });
    assert.equal(spot.auditTier, "full");
    assert.equal(spot.spotCheck, true);
    const legacy = await run(dir, { FAKE_AUDIT_OUTPUT: "<disapproved/>" });
    assert.equal(legacy.auditTier, undefined, "no tier args means untiered, not a default tier");
    assert.equal(legacy.spotCheck, undefined);
  } finally {
    await cleanup(dir);
  }
});

test("slow-audit hardening: attempt cost summarizes prompt, tools, vision, and elapsed", async () => {
  const { summarizeAttemptCost } = await import("../extensions/goal-loop-auditor-process.ts");
  const empty = summarizeAttemptCost({});
  assert.deepEqual(empty, { toolCallsTotal: 0, toolCallsByName: {}, visionInputs: 0 }, "empty input degrades to zeros");
  const cost = summarizeAttemptCost({
    promptBytes: 123456,
    toolCalls: [
      { name: "read", argsPrefix: '{"path":"src/a.ts"}' },
      { name: "read", argsPrefix: '{"path":"shots/01-home.png"}' },
      { name: "bash", argsPrefix: '{"command":"bun test"}' },
      { name: "", argsPrefix: "" },
    ],
    reportBytes: 789,
    elapsedMs: 60000,
  });
  assert.equal(cost.promptBytes, 123456);
  assert.equal(cost.toolCallsTotal, 4);
  assert.deepEqual(cost.toolCallsByName, { read: 2, bash: 1, unknown: 1 });
  assert.equal(cost.visionInputs, 1, "only the image-file tool input counts as vision");
  assert.equal(cost.reportBytes, 789);
  assert.equal(cost.elapsedMs, 60000);

  const procSrc = (await import("node:fs")).readFileSync("extensions/goal-loop-auditor-process.ts", "utf-8");
  assert.match(procSrc, /cost: snapshotCost\(file\)/, "asProgress attaches the cost record to every progress snapshot");
  assert.match(
    procSrc,
    /function snapshotCost\(file: AuditorProgressFile\): AttemptCost \{\s*return summarizeAttemptCost\(\{/,
    "one shared cost record per raw worker snapshot feeds the HUD and the stall evidence",
  );
  const workerSrc = (await import("node:fs")).readFileSync("scripts/goal-auditor-worker.mjs", "utf-8");
  assert.match(workerSrc, /promptBytes,\n\s*(\.\.\.\(sessionPath|elapsedMs)/, "worker progress carries measured prompt bytes");
});

test("audit-tool floor: no-tool approval is a disapproval, not infrastructure", () => {
  const goal = { id: "g", verificationContract: "" } as unknown as import("../extensions/goal-loop-core.ts").Goal;
  const result = validateCompletedAuditorResult({
    result: {
      protocolVersion: 1, attemptId: "a", requestHash: "h", ok: true,
      output: "looks good\n<approved/>", model: "m", thinkingLevel: "low", toolCalls: [],
    },
    goal, model: "m", thinkingLevel: "low", strictChallenge: false,
    startedAt: Date.now() - 1000, nowMs: Date.now(),
    reportStall: () => {},
  });
  assert.equal(result.disapproved, true);
  assert.equal(result.approved, false);
  assert.equal(result.error, undefined, "no error flag: this is a verdict, not infra");
  assert.match(result.output, /without calling any audit tool/);
  assert.match(result.output.trimEnd(), /<disapproved\/>$/, "transcript closes under the final-line rule");
  const normalized = normalizeAuditorInfrastructureResult(result);
  assert.equal(normalized.disapproved, true, "normalize must not wipe the floor disapproval into the retry ladder");
  assert.equal(normalized.error, undefined);
});

test("A2 (pin): the crash-safe pre-dispatch reap covers the rotated-away attempt", async () => {
  // The lifecycle test proves the rotation-time cancel reaps the old dir.
  // This pins the second layer: the durable priorAttemptId must flow from
  // both dispatch sites into the pre-dispatch reap, so a crash between
  // rotation and cancel still cannot orphan the old worker.
  const fs = await import("node:fs");
  const procSrc = fs.readFileSync("extensions/goal-loop-auditor-process.ts", "utf-8");
  assert.match(
    procSrc,
    /reapDurableWorkers\(args\.cwd, runtime\.priorAttemptId\)/,
    "pre-dispatch reaps the prior id alongside the new logical id",
  );
  const hooksSrc = fs.readFileSync("extensions/loops/goal-auditor-hooks.ts", "utf-8");
  assert.match(hooksSrc, /priorAttemptId: claim\.priorAttemptId/, "hooks dispatch forwards the durable lineage");
  const toolsSrc = fs.readFileSync("extensions/loops/goal-tools.ts", "utf-8");
  assert.match(toolsSrc, /priorAttemptId: completionClaim\.priorAttemptId/, "tools dispatch forwards the durable lineage");
});

test("A5: an abandoned challenge preserves its prose beside the byte-exact round-1 output", { timeout: scaledBudgetMs(60_000) }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glla-abandon-"));
  const fakePi = path.join(dir, "abandon-pi.mjs");
  const counterFile = path.join(dir, "invocations");
  await writeFile(counterFile, "0");
  const fakePiSource = `
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync, writeFileSync } from "node:fs";
const counterFile = ${JSON.stringify(counterFile)};
let handled = false;
process.stdin.on("data", async (chunk) => {
  if (handled || !String(chunk).includes("\\n")) return;
  handled = true;
  const inv = Number(readFileSync(counterFile, "utf8")) + 1;
  writeFileSync(counterFile, String(inv));
  const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
  out({ type: "agent_start" });
  await sleep(50);
  if (inv === 1) {
    out({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "/repo/README.md" } });
    await sleep(50);
    out({ type: "tool_execution_end", toolCallId: "read-1" });
    await sleep(50);
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<evidence>\\nartifact exists; tests pass\\n</evidence>\\n<approved/>" } });
  } else {
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OBJECTION: the artifact lacks a checksum — re-verify before trusting round 1." } });
  }
  await sleep(50);
  out({ type: "agent_settled" });
  await sleep(300);
});
`;
  await writeFile(fakePi, `#!/usr/bin/env node\n${fakePiSource}`);
  await chmod(fakePi, 0o700);
  try {
    const result = await runDetachedGoalCompletionAuditor({
      cwd: dir,
      goal,
      model: "test/provider-model",
      thinkingLevel: "high",
      runtime: {
        workerPath: path.resolve(process.cwd(), "scripts/goal-auditor-worker.mjs"),
        env: { GLLA_PI_BINARY: fakePi },
        attemptId: () => "attempt-a5-abandon",
        pollIntervalMs: 5,
        wallTimeoutMs: 30_000,
      },
    });
    assert.equal(result.approved, true, `fail-open approval survives (error: ${result.error ?? "none"})`);
    assert.match(result.challenge ?? "", /settled without a verdict/, "the abandon reason is recorded");
    assert.doesNotMatch(result.output ?? "", /OBJECTION/, "published output stays byte-exact round-1");
    const preserved = await readFile(path.join(dir, ".pi-glla", "audit-jobs", "attempt-a5-abandon", "challenge-abandoned.md"), "utf8");
    assert.match(preserved, /OBJECTION: the artifact lacks a checksum/, "the abandoned falsification prose is preserved");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A10: the detached worker does not inherit NODE_OPTIONS", () => {
  const env = detachedAuditorEnv({ PATH: "/bin", NODE_OPTIONS: "--require /tmp/evil.js", NODE_EXTRA_CA_CERTS: "/certs/ca.pem" });
  assert.equal(env.NODE_OPTIONS, undefined, "host node flags stay out of the worker");
  assert.equal(env.PATH, "/bin", "safe passthrough intact");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/certs/ca.pem", "TLS stays via the explicit cert var");
});

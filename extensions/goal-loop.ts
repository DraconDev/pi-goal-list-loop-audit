import { safeDiagnostic } from "./safe-diagnostic.js";
import { VERIFICATION_VALUE_POLICY } from "./verification-value.js";
import { DURABLE_SOLUTION_POLICY, solutionJudgmentBrief } from "./durable-solution.js";
import { infrastructureRetryDelay, nextInfrastructureRetry } from "./infrastructure-retry.js";
import { respecAuditLiveScope, respecAuditStatus, respecBlockerDetails, respecBlockerActions } from "./respec-builder-ui.js";
import { respecBuilderContext } from "./respec-builder-context.js";
/**
 * goal-loop.ts — Loop 3 machinery: /loop command, tick engine, git finish.
 *
 * Decomposition step 2 (v0.34.110): extracted from extensions/loops/goal.ts.
 * - ZERO behavior change: moved bodies are byte-identical except module-level
 *   flag references rewritten to `flags.<name>` accessors.
 * - One-way imports: this module never imports from goal.ts or goal-commands.ts.
 * - Module-level mutable state owned here: loopTimer (the single loop tick
 *   timer handle). goal.ts observes it through loopTimerPending().
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { state, replaceState, persistStateLine } from "./goal-state.js";
import { backgroundDispatchHeld, loopWorkView } from "./work-lifecycle.js";
import { buildWorkLifecycleSummary } from "./goal-loop-display.js";
import { reconcileBackgroundWait } from "./background-wait-runtime.js";
import {
  appendLedger,
  archivedGoalPath,
  appendLoopProgressReceipt,
  releaseLoadHoldDurably,
  formatMainModelRecoveryStatus,
  sanitizeDisplayText,
  isStaleApiError,
  scanLedgerRecordsSince,
  nowIso,
  resolveEffectiveAggressiveSettings,
  sumNewAssistantTokens,
  supervisorPaused,
} from "./goal-loop-core.js";
import { BACKOFF_IDLE_RETRY_MS, MEASURE_TIMEOUT_MS } from "./goal-loop-backoff.js";
import { loadPromptWhole } from "./prompt-layers.js";
import {
  REPETITION,
  continueVariant,
  isActuallyStuck,
  loopInterventionDirective,
  textFingerprint,
  pushCapped,
} from "./goal-loop-repetition.js";
import {
  AUDIT_FINDINGS_REL,
  AUDIT_PLATEAU_MAX_REPRIEVES,
  GOAL_AUDIT_ONESHOT_MARKER,
  HELD_ON_RESTORE,
  isLifecycleHeldLoopReason,
  isCompactionHeldLoopReason,
  LoopState,
  LoopTickOutcome,
  applyMeasurement,
  loopInfrastructureScopeId,
  applyMetriclessTick,
  auditMeasureCmd,
  auditTarget,
  countCheckedSpecItems,
  countOpenAuditFindings,
  loopBranchName,
  loopFinishStopReason,
  parseLoopStartArgs,
  parseMetric,
  RESPEC_SPEC_CANDIDATES,
  resolveSpecFiles,
  respecTarget,
  respecNeedsDraftPhase,
  respecDraftMarkerPresent,
  respecSpecComplete,
  specFileHash,
  topOpenAuditFinding,
  LOOP_DEFAULTS,
} from "./goal-loop-forever.js";
import { loadSettings } from "./goal-settings.js";
import { isCompactionInFlightSince, normalizeMainModelFallbackRefs } from "./main-model-recovery.js";
import { createContinuationDispatch, type ContinuationDispatch } from "./goal-loop-dispatch.js";
import { attemptFreshSessionRecovery, mainModelRecoveryRuntimeStatus } from "./goal-recovery.js";
import { chooseObjectiveConflict, liveObjectives } from "./goal-objective-conflict.js";
import { releaseAuditorSurfaceForGoal } from "./loops/goal-auditor-surface.js";
import { compactLoopCompletionSummary, compactTerminalCompletionSummary } from "./completion-summary.js";
import { inferStartFromSession, type StartContextInference } from "./start-context.js";
import { createRespecBuilder, respecCoverage, type RespecBuilderState } from "./respec-builder.js";
import { runRespecBuilderAudit, cancelRespecBuilderAudit, respecToolLoadout } from "./respec-builder-runtime.js";
import { pressureAttemptPending, flushPressureAttempt } from './context-pressure-attempt.js';
import { maybeCompactTranscriptAtBoundary } from "./goal-compactor.js";

type DispatchInput = Omit<Parameters<typeof createContinuationDispatch>[0], "id" | "sentAt">;

/* ------------------------------------------------------------------ */
/* Deps contract: everything this module needs from its host.          */
/* ------------------------------------------------------------------ */

export interface LoopFlags {
  get extensionApi(): ExtensionAPI | null;
  set extensionApi(v: ExtensionAPI | null);
  get extensionApiStale(): boolean;
  set extensionApiStale(v: boolean);
  get sessionGeneration(): number;
  set sessionGeneration(v: number);
  get sessionHandoffPending(): boolean;
  set sessionHandoffPending(v: boolean);
  get initialSessionLoadPending(): boolean;
  set initialSessionLoadPending(v: boolean);
  get pendingContinuationDispatch(): ContinuationDispatch | null;
  set pendingContinuationDispatch(v: ContinuationDispatch | null);
  get continuationDispatchStoodDown(): boolean;
  set continuationDispatchStoodDown(v: boolean);
  get lastContinuationSentAt(): number;
  set lastContinuationSentAt(v: number);
  get lastContinuationSentPayload(): { content: string; display: boolean } | null;
  set lastContinuationSentPayload(v: { content: string; display: boolean } | null);
  get loopRearmSince(): number;
  set loopRearmSince(v: number);
  get loopRearmStreak(): number;
  set loopRearmStreak(v: number);
  get countedLoopTokenMessages(): Set<string>;
  set countedLoopTokenMessages(v: Set<string>);
  get mainModelAbortForRecovery(): boolean;
  set mainModelAbortForRecovery(v: boolean);
  get postCompactResyncPending(): boolean;
  set postCompactResyncPending(v: boolean);
  get staleTerminalDone(): boolean;
  set staleTerminalDone(v: boolean);
  get zombieStoodDown(): boolean;
  set zombieStoodDown(v: boolean);
  get compactionInFlightSince(): number | null;
}

export interface LoopDeps {
  flags: LoopFlags;
  GOAL_EVENT_ENTRY: string;
  accountSendRearm: (ctx: ExtensionContext, kind: "continuation" | "loop") => void;
  armQueueStuckProbe: (sentAt: number) => void;
  buildPostCompactResync: () => string;
  clearMainModelRecoveryTimer: () => void;
  dispatchAccepted: (ctx: ExtensionContext, record: ContinuationDispatch) => boolean;
  dispatchFailed: (ctx: ExtensionContext, record: ContinuationDispatch, reason: string) => void;
  dispatchPrepare: (ctx: ExtensionContext, input: DispatchInput) => ContinuationDispatch | null;
  displaySlice: (s: string, max: number) => string;
  freshCtx: () => ExtensionContext | null;
  freshCtxForGeneration: (generation: number) => ExtensionContext | null;
  goStaleTerminal: (ctx: ExtensionContext, where: string) => void;
  mainModelRecoveryActive: () => boolean;
  manuallyResumeMainModelRecovery: (ctx: ExtensionContext) => boolean;
  notifyExternal: (ctx: ExtensionContext, message: string) => void;
  persistState: (ctx: ExtensionContext) => boolean;
  probeExtensionApiStale: () => boolean;
  probeMainModelRecovery: (ctx: ExtensionContext) => Promise<void>;
  releaseContinuationDispatchStandDown: () => void;
  releaseInitialSessionLoadBarrier: () => void;
  rememberCtx: (ctx: ExtensionContext) => void;
  resetZombieRetryStreak: (cwd: string, key?: string) => void;
  resolveCarryover: (ctx: ExtensionContext, trigger: "goal" | "loop" | "list") => boolean;
  scheduleSessionTimeout: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  sendContinuation: (goalId: string) => void;
  sendRearmDelayMs: (streak: number) => number;
  sessionManagerId: (ctx: ExtensionContext) => string;
  warnIfStaleAtEntry: (ctx: ExtensionContext, what: string) => boolean;
  startDrafting: (ctx: ExtensionContext, target: "goal" | "list" | "loop", seed?: string, depth?: "normal" | "plan") => Promise<boolean>;
  activeGoalSurfaceCommand: (command: string) => string;
  archiveCurrentGoal: (ctx: ExtensionContext, status: "aborted", stopReason?: string) => boolean;
}

let deps: LoopDeps;

function formatLoopRecoveryStatusLines(ctx: ExtensionContext): string[] {
  return formatMainModelRecoveryStatus(
    state.mainModelRecovery,
    normalizeMainModelFallbackRefs(loadSettings(ctx.cwd).mainModelFallbacks),
    Date.now(), mainModelRecoveryRuntimeStatus(),
  );
}

function formatLoopRecoveryStatus(ctx: ExtensionContext): string {
  const loop = state.loop;
  const lines = [
    `Loop: ${loop?.active ? "active" : "stopped"} — ${loop ? deps.displaySlice(loop.target, 80) : "loop parked during main-model recovery"}`,
    ...formatLoopRecoveryStatusLines(ctx),
    "Resume: /loop resume retries the saved loop recovery; /loop stop drops it.",
  ];
  return lines.join("\n");
}
let flags: LoopFlags;
let GOAL_EVENT_ENTRY: string;
let accountSendRearm: LoopDeps["accountSendRearm"], armQueueStuckProbe: LoopDeps["armQueueStuckProbe"], buildPostCompactResync: LoopDeps["buildPostCompactResync"], clearMainModelRecoveryTimer: LoopDeps["clearMainModelRecoveryTimer"], dispatchAccepted: LoopDeps["dispatchAccepted"],
    dispatchFailed: LoopDeps["dispatchFailed"], dispatchPrepare: LoopDeps["dispatchPrepare"], displaySlice: LoopDeps["displaySlice"], freshCtx: LoopDeps["freshCtx"], freshCtxForGeneration: LoopDeps["freshCtxForGeneration"],
    goStaleTerminal: LoopDeps["goStaleTerminal"], mainModelRecoveryActive: LoopDeps["mainModelRecoveryActive"], manuallyResumeMainModelRecovery: LoopDeps["manuallyResumeMainModelRecovery"], notifyExternal: LoopDeps["notifyExternal"], persistState: LoopDeps["persistState"],
    probeExtensionApiStale: LoopDeps["probeExtensionApiStale"], probeMainModelRecovery: LoopDeps["probeMainModelRecovery"], releaseContinuationDispatchStandDown: LoopDeps["releaseContinuationDispatchStandDown"], releaseInitialSessionLoadBarrier: LoopDeps["releaseInitialSessionLoadBarrier"], rememberCtx: LoopDeps["rememberCtx"], resetZombieRetryStreak: LoopDeps["resetZombieRetryStreak"],
    resolveCarryover: LoopDeps["resolveCarryover"], scheduleSessionTimeout: LoopDeps["scheduleSessionTimeout"], sendContinuation: LoopDeps["sendContinuation"], sendRearmDelayMs: LoopDeps["sendRearmDelayMs"], sessionManagerId: LoopDeps["sessionManagerId"], warnIfStaleAtEntry: LoopDeps["warnIfStaleAtEntry"],
    startDrafting: LoopDeps["startDrafting"], activeGoalSurfaceCommand: LoopDeps["activeGoalSurfaceCommand"], archiveCurrentGoal: LoopDeps["archiveCurrentGoal"];

export function createGoalLoop(d: LoopDeps): void {
  deps = d; flags = d.flags; GOAL_EVENT_ENTRY = d.GOAL_EVENT_ENTRY;
  accountSendRearm = d.accountSendRearm; armQueueStuckProbe = d.armQueueStuckProbe; buildPostCompactResync = d.buildPostCompactResync; clearMainModelRecoveryTimer = d.clearMainModelRecoveryTimer; dispatchAccepted = d.dispatchAccepted;
  dispatchFailed = d.dispatchFailed; dispatchPrepare = d.dispatchPrepare; displaySlice = d.displaySlice; freshCtx = d.freshCtx; freshCtxForGeneration = d.freshCtxForGeneration;
  goStaleTerminal = d.goStaleTerminal; mainModelRecoveryActive = d.mainModelRecoveryActive; manuallyResumeMainModelRecovery = d.manuallyResumeMainModelRecovery; notifyExternal = d.notifyExternal; persistState = d.persistState;
  probeExtensionApiStale = d.probeExtensionApiStale; probeMainModelRecovery = d.probeMainModelRecovery; releaseContinuationDispatchStandDown = d.releaseContinuationDispatchStandDown; releaseInitialSessionLoadBarrier = d.releaseInitialSessionLoadBarrier; rememberCtx = d.rememberCtx; resetZombieRetryStreak = d.resetZombieRetryStreak;
  resolveCarryover = d.resolveCarryover; scheduleSessionTimeout = d.scheduleSessionTimeout; sendContinuation = d.sendContinuation; sendRearmDelayMs = d.sendRearmDelayMs; sessionManagerId = d.sessionManagerId; warnIfStaleAtEntry = d.warnIfStaleAtEntry;
  startDrafting = d.startDrafting; activeGoalSurfaceCommand = d.activeGoalSurfaceCommand; archiveCurrentGoal = d.archiveCurrentGoal;
}

function loopStartInferenceSeed(inference: StartContextInference): string | undefined {
  return inference.kind === "ambiguous" ? inference.seed : undefined;
}

function loopStartInferenceDescription(inference: StartContextInference): string {
  if (inference.kind === "clear") {
    const source = inference.source === "current-prompt" ? "the current prompt" : "the bounded recent conversation";
    return `Inferred from ${source}: "${displaySlice(inference.objective, 180)}".`;
  }
  if (inference.kind === "ambiguous") return "The bounded recent conversation contains more than one or an underspecified objective.";
  return inference.reason === "no-context"
    ? "There is no usable recent conversation to inherit."
    : "The bounded recent conversation has no single actionable objective.";
}

/* ------------------------------------------------------------------ */
/* Moved body (band b2 from goal.ts).                                  */
/* ------------------------------------------------------------------ */

// cap, or /loop stop. There is NO auditor in loop 3 — the metric is the
// verdict.
// =================================================================

let loopTimer: NodeJS.Timeout | null = null;

function clearLoopTimer(): void {
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
}

function isLoopActive(): boolean {
  return !!state.loop?.active;
}

// Resumable-stop predicate, hoisted to module scope (field 2026-09-16,
// loop sweep): /loop resume and /loop refine share it so a held loop is
// refinable wherever it is resumable.
// v0.29.20: plain plateau stops are resumable too — pre-gate plateaus
// could be false (hegemon/polis stopped 2026-07-31 with open findings
// on 429-dead turns), and an explicit resume is the user's call; the
// v0.29.19 gate + re-armed counters make the resumed run honest.
export const RESUMABLE_STOP = (r?: string): boolean =>
  r === HELD_ON_RESTORE ||
  isCompactionHeldLoopReason(r) ||
  !!r?.startsWith("audit infrastructure:") ||
  !!r?.startsWith("blocked project requirements:") ||
  !!r?.startsWith("provider errors —") ||
  !!r?.startsWith("main model recovery —") ||
  !!r?.startsWith("stopped by user —") ||
  !!r?.startsWith("plateau —") ||
  !!r?.startsWith("stalled:") ||
  !!r?.startsWith("stuck —") ||
  !!r?.startsWith("time bound reached") ||
  !!r?.startsWith("token budget exhausted") ||
  // v0.35.54 (collect-pass HIGH finding): the v0.35.31 "metric never
  // moved" stop message promises "/loop resume retries or /loop stop",
  // but this predicate never matched that prefix — the promised command
  // answered "No held loop to resume" and, with propose_loop_refine
  // gated on an ACTIVE loop, the only recovery was /loop stop + a fresh
  // start discarding iteration history. Same class as the v0.35.25
  // issue-#14 zombie prefix (fixed there, missed for this brand-new
  // prefix). Resuming re-arms the counters; if the metric is still dead
  // it re-stops loudly after its window — and a measure-changing
  // propose_loop_refine (usable again once resumed) re-scopes the era so
  // the never-moved grace re-arms.
  !!r?.startsWith("metric never moved —") ||
  // v0.35.25 (issue #14): abortZombieRun parks with
  // "stopped: automatic zero-stream abort — … (/loop resume to retry)"
  // and its user-facing message PROMISES that resume command. The
  // predicate it lands in never matched the prefix, so /loop resume
  // answered "No held loop to resume" and the preserved iteration,
  // best value, and history were unreachable without re-drafting.
  !!r?.startsWith("stopped: automatic zero-stream abort") ||
  // v0.38.27 (ported from Bjynt's PR #46): /loop pause is a soft-hold
  // parallel to /goal pause. The loop stays resumable; finishLoopGit
  // was skipped, so resume picks up iteration/best/history verbatim.
  !!r?.startsWith("paused by user (/loop pause)") ||
  // v0.38.104 (audit finding): parkLoopOnWrongBranch parks with
  // "branch changed — expected X, current Y (where)" and its notification
  // promises the resume path ("check out X explicitly, then resume"). This
  // predicate never matched that prefix, so /loop resume answered "No held
  // loop to resume" and the loop's iteration/best/history were unreachable
  // without a fresh /loop start — the same drift class already fixed for
  // the "metric never moved" and "automatic zero-stream abort" prefixes.
  // Resuming is safe: /loop resume refuses while HEAD is off the scratch
  // branch, which is the exact order the park message tells the user to
  // follow.
  !!r?.startsWith("branch changed —");

/** Shared admission for the broad resume command and the loop handler.
 * Blocker and branch checks still run in cmdLoop before dispatch. */
export function isHeldLoopResumable(loop: LoopState | null | undefined): boolean {
  return !!loop && !loop.active && (RESUMABLE_STOP(loop.stopReason)
    || (!!loop.builder && !!loop.stopReason?.startsWith("max iterations reached")));
}

async function resolveLoopStartConflict(ctx: ExtensionContext, target: string): Promise<boolean> {
  const current = liveObjectives(state);
  if (current.length === 0) return true;
  const choice = await chooseObjectiveConflict(ctx, "loop", target, current);
  if (choice === "cancel") {
    ctx.ui.notify("New loop cancelled; the current objective is unchanged.", "info");
    return false;
  }
  if (choice === "update") {
    if (current.length === 1 && current[0]!.kind === "loop" && state.loop?.active) {
      state.loop = { ...state.loop, refineHint: target };
      persistState(ctx);
      appendLedger(ctx.cwd, "loop_refine_hint", { iteration: state.loop.iteration, hint: target.slice(0, 300), via: "active-start-conflict" });
      ctx.ui.notify("Update selected — the current loop will use this refinement hint; no second loop was started.", "info");
    } else {
      ctx.ui.notify("Update selected, but this cross-mode start has no safe in-place loop edit. No replacement was started.", "info");
    }
    return false;
  }
  for (const item of current) {
    if (item.kind === "loop" && isLoopActive()) {
      await cmdLoop("stop", ctx);
      if (isLoopActive()) return false;
    } else if (item.kind !== "loop" && state.goal && ["active", "paused", "auditing"].includes(state.goal.status)) {
      const replacedGoal = state.goal;
      const stopReason = "replaced by new loop objective";
      const recap = compactTerminalCompletionSummary({
        goal: replacedGoal,
        status: "aborted",
        stopReason,
        archivePath: path.relative(ctx.cwd, archivedGoalPath(ctx.cwd, replacedGoal.id)) || archivedGoalPath(ctx.cwd, replacedGoal.id),
      });
      if (!archiveCurrentGoal(ctx, "aborted", stopReason)) return false;
      ctx.ui.notify(`Previous ${replacedGoal.policy === "list" ? "list item" : "goal"} was replaced by the new loop objective.\nRecap: ${recap}`, "info");
      notifyExternal(ctx, `${replacedGoal.policy === "list" ? "List item" : "Goal"} replaced by new loop objective: ${recap}`);
    }
  }
  return true;
}

/** Run the user's measure command. Orchestrator-side, never agent-side. */
export type MeasurementOutcome =
  | { kind: "reading"; value: number }
  | { kind: "infrastructure"; failureClass: "transport" | "no-verdict" | "config"; diagnostic: string };

async function runMeasure(ctx: ExtensionContext, cmd: string): Promise<MeasurementOutcome> {
  if (!flags.extensionApi || flags.extensionApiStale) return { kind: "infrastructure", failureClass: "transport", diagnostic: "Measurement executor unavailable or stale" };
  try {
    const result = await flags.extensionApi.exec("bash", ["-c", cmd], { cwd: ctx.cwd, timeout: MEASURE_TIMEOUT_MS });
    const r = result as any;
    const code = typeof r?.code === "number" ? r.code : (typeof r?.exitCode === "number" ? r.exitCode : 1);
    if (code !== 0 || typeof r?.stdout !== "string") return { kind: "infrastructure", failureClass: "no-verdict",
      diagnostic: safeDiagnostic(`Measurement ${typeof r?.code !== "number" && typeof r?.exitCode !== "number" ? "exit code missing" : code !== 0 ? `exit ${code}` : "stdout missing"}${typeof r?.stderr === "string" && r.stderr.trim() ? `; stderr: ${r.stderr}` : ""}`)! };
    const value = parseMetric(r.stdout);
    // A successful process without a numeric verdict is still a broken
    // measurement contract, not a productive iteration or plateau evidence.
    return value === null ? { kind: "infrastructure", failureClass: "config",
      diagnostic: safeDiagnostic(`Measurement ${r.stdout.trim() ? "stdout is not a finite numeric verdict: " + r.stdout : "stdout empty"}${typeof r.stderr === "string" && r.stderr.trim() ? `; stderr: ${r.stderr}` : ""}`)! } : { kind: "reading", value };
  } catch (error) {
    return { kind: "infrastructure", failureClass: "transport", diagnostic: `Measurement exception: ${safeDiagnostic(error) ?? "executor failed without a message"}` };
  }
}

/** Commit the wait before the single timer owner is allowed to arm. */
export function paceLoopInfrastructureFailure(ctx: ExtensionContext, kind: "measurement" | "provider", failureClass: "transport" | "no-verdict" | "config" | "provider", diagnostic?: unknown): boolean {
  const loop = state.loop;
  if (!loop?.active) return false;
  const previous = { ...loop };
  loop.infrastructureRetry = nextInfrastructureRetry(loopInfrastructureScopeId(loop), failureClass, infrastructureNow(), loop.infrastructureRetry, diagnostic);
  loop.infrastructureRetryKind = kind;
  if (!persistState(ctx)) { loop.infrastructureRetry = previous.infrastructureRetry; loop.infrastructureRetryKind = previous.infrastructureRetryKind; return false; }
  appendLedger(ctx.cwd, "loop_infrastructure_wait", { kind, ...loop.infrastructureRetry });
  scheduleLoopTick(ctx);
  return true;
}

function stopLoopAtInfrastructureBound(ctx: ExtensionContext): boolean {
  const loop = state.loop!;
  let reason: string | undefined;
  if (loop.timeLimitHours !== undefined && infrastructureNow() - Date.parse(loop.startedAt) >= loop.timeLimitHours * 3_600_000) reason = `time bound reached (${loop.timeLimitHours}h)`;
  else if (loop.tokenBudget !== undefined && (loop.tokensUsed ?? 0) >= loop.tokenBudget) reason = "token budget exhausted";
  else if (loop.maxIterations > 0 && loop.iteration >= loop.maxIterations) reason = `max iterations reached (${loop.maxIterations})`;
  if (!reason) return false;
  const previous = { ...loop };
  loop.active = false; loop.stopReason = reason;
  if (!persistState(ctx)) { loop.active = previous.active; loop.stopReason = previous.stopReason; }
  clearLoopTimer();
  return true;
}

/** git wrapper for branch=1 mode. Returns bounded stdout/stderr; never throws. */
async function runGit(ctx: ExtensionContext, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  if (!flags.extensionApi) return { ok: false, stdout: "", stderr: "extension API unavailable" };
  try {
    const result = await flags.extensionApi.exec("git", args, { cwd: ctx.cwd });
    const r = result as any;
    const code = typeof r?.code === "number" ? r.code : (r?.exitCode ?? 1);
    return {
      ok: code === 0,
      stdout: String(r?.stdout ?? "").trim(),
      stderr: String(r?.stderr ?? "").trim().slice(0, 300),
    };
  } catch (error) {
    return { ok: false, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

/** The current tick's rebind closure while a loop mutation is in flight. */
let branchGuardRebind: (() => boolean) | null = null;

/**
 * Branch mode owns mutations, not merely the eventual return path. A user,
 * agent, or auto-committer can move HEAD while an iteration is running; the
 * next add/commit/reset must fail closed instead of operating on whichever
 * branch happens to be checked out now. Park durably and never try to repair
 * HEAD from here.
 */
async function parkLoopOnWrongBranch(ctx: ExtensionContext, loop: LoopState, where: string): Promise<boolean> {
  if (!loop.branchName) return false;
  const actual = await runGit(ctx, ["rev-parse", "--abbrev-ref", "HEAD"]);
  // HEAD is ground truth: when we are still on the loop's branch there is
  // nothing to park — return before consulting the in-flight tick guard.
  // The guard's rebind fails whenever state.loop was replaced (a concurrent
  // /loop stop spreads a new inactive object before its own finish), so
  // consulting it first vetoes the stop's own branch restoration and strands
  // the user on the scratch branch with a false "branch changed" park.
  if (actual.ok && actual.stdout === loop.branchName) return false;
  if (branchGuardRebind && !branchGuardRebind()) return true;
  const reason = `branch changed — expected ${loop.branchName}, current ${actual.ok ? actual.stdout : "unknown"} (${where})`;
  loop.active = false;
  loop.stopReason = reason;
  clearToolActivityState();
  persistState(ctx);
  appendLedger(ctx.cwd, "loop_git_branch_changed", {
    expected: loop.branchName,
    actual: actual.ok ? actual.stdout : "unknown",
    where,
  });
  // v0.38.104: this is a LOOP park, so it must name the LOOP surface. The
  // goal-keyed helper renders /goal resume or /list resume, and in a
  // loop-only session that command answers "Nothing to resume"; the repo
  // already carries recoverySurfaceCommand("loop", …) for exactly this.
  ctx.ui.notify(`Loop parked: ${reason}. No add, commit, reset, or checkout was attempted. Check out ${loop.branchName} explicitly, then /loop resume.`, "warning");
  notifyExternal(ctx, `Loop parked after HEAD changed: ${reason}`);
  announceQueuedListAfterLoopEnd(ctx);
  return true;
}

export function loopPrompt(loop: LoopState, regressionNote: string, strategyNote: string, boundsNote: string, interventionNote = "", variantNote = "", hypothesisNote = "", refineHintNote = ""): string {
  const solutionPolicy = `${DURABLE_SOLUTION_POLICY}\n\n${VERIFICATION_VALUE_POLICY}\n\n${solutionJudgmentBrief(loop.durableSolution, { mode: loop.builder ? "project" : "loop", id: loop.builder?.projectId ?? loop.startedAt, revision: loop.builder?.revision ?? loop.refinements?.length ?? 0 })}\n\n`;
  if (loop.builder) {
    return solutionPolicy + loadPromptWhole("goal-loop-respec-builder.md")
      .replace(/\$\{ITERATION\}/g, String(loop.iteration + 1))
      .replace(/\$\{BUILDER_PHASE\}/g, loop.builder.phase)
      .replace(/\$\{SPEC_FILE\}/g, () => loop.specFile ?? "SPEC.md")
      .replace(/\$\{REFINE_HINT\}/g, () => loop.refineHint ?? "none")
      .replace(/\$\{BUILDER_STATE\}/g, () => respecBuilderContext(loop.builder!))
      .replace(/\$\{BOUNDS_NOTE\}/g, () => boundsNote)
      .replace(/\$\{INTERVENTION_NOTE\}/g, () => interventionNote);
  }
  // A bare draft phase without a spec file (corrupt/hand-migrated state)
  // cannot draft to nowhere: fall through to the standard prompt instead
  // of throwing on path.basename(undefined) and killing the dispatch.
  if (respecNeedsDraftPhase(loop) && loop.specFile) {
    return solutionPolicy + loadPromptWhole("goal-loop-respec-draft.md")
      .replace(/\$\{SPEC_FILE\}/g, loop.specFile!)
      .replace(/\$\{ITERATION\}/g, String(loop.iteration + 1))
      .replace(/\$\{BOUNDS_NOTE\}/g, boundsNote)
      .replace(/\$\{REFINE_HINT\}/g, loop.refineHint ?? "(none)")
      .replace(/\$\{INTERVENTION_NOTE\}/g, interventionNote);
  }
  // v0.23.0: metricless loops get their own prompt — no metric section,
  // anti-doorknob rules instead of anti-gaming rules.
  const metricless = !loop.measureCmd;
  const tmpl = loadPromptWhole(metricless ? "goal-loop-forever-metricless.md" : "goal-loop-forever.md");
  return solutionPolicy + tmpl
    .replace(/\$\{ITERATION\}/g, String(loop.iteration + 1))
    .replace(/\$\{TARGET\}/g, loop.target)
    .replace(/\$\{MEASURE_CMD\}/g, loop.measureCmd ?? "none")
    .replace(/\$\{DIRECTION\}/g, loop.direction ?? "none")
    .replace(/\$\{DIRECTION_WORD\}/g, loop.direction === "min" ? "lower is better" : "higher is better")
    .replace(/\$\{LAST_VALUE\}/g, loop.lastValue === null ? "(none yet)" : String(loop.lastValue))
    .replace(/\$\{BEST_VALUE\}/g, loop.bestValue === null ? "(none yet)" : String(loop.bestValue))
    .replace(/\$\{STALL_COUNT\}/g, String(loop.stallCount))
    .replace(/\$\{PLATEAU_WINDOW\}/g, String(loop.plateauWindow))
    .replace(/\$\{REGRESSION_NOTE\}/g, regressionNote)
    .replace(/\$\{STRATEGY_NOTE\}/g, strategyNote)
    .replace(/\$\{BOUNDS_NOTE\}/g, boundsNote)
    .replace(/\$\{INTERVENTION_NOTE\}/g, interventionNote)
    .replace(/\$\{VARIANT_NOTE\}/g, variantNote)
    .replace(/\$\{HYPOTHESIS_NOTE\}/g, hypothesisNote)
    .replace(/\$\{REFINE_HINT\}/g, refineHintNote);
}

function scheduleLoopTick(ctx: ExtensionContext): void {
  // v0.35.15: `/glla pause` freezes loop re-arms too — the supervisor's
  if (supervisorPaused(state)) return;
  scheduleLoopTickWithUrgency(ctx, false);
}

function scheduleLoopTickUrgent(ctx: ExtensionContext): void {
  if (supervisorPaused(state)) return;
  scheduleLoopTickWithUrgency(ctx, true);
}

let infrastructureNow = () => Date.now();
/** Inject only the existing timer owner/clock; dispatch still uses production fences. */
export function __testOnlyLoopInfrastructureScheduler(now: () => number, schedule: LoopDeps["scheduleSessionTimeout"]): () => void {
  const priorNow = infrastructureNow, priorSchedule = scheduleSessionTimeout;
  infrastructureNow = now;
  scheduleSessionTimeout = schedule;
  return () => { infrastructureNow = priorNow; scheduleSessionTimeout = priorSchedule; };
}

function scheduleLoopTickWithUrgency(ctx: ExtensionContext, urgent: boolean): void {
  if (backgroundDispatchHeld(state)) return;
  // v0.35.15: `/glla pause` freezes loop re-arms too — the supervisor's
  // automatic machinery includes the metric loop's turn dispatch.
  if (supervisorPaused(state)) return;
  if (mainModelRecoveryActive()) return;
  if (pressureAttemptPending(ctx)) return;
  // In-flight auto-compaction: no loop turns into a compacting host.
  // Urgent (explicit starts/resumes) bypasses like force does for goals.
  if (!urgent && isCompactionInFlightSince(flags.compactionInFlightSince)) {
    appendLedger(ctx.cwd, "loop_tick_deferred_compaction", {});
    return;
  }
  if (flags.sessionHandoffPending || flags.initialSessionLoadPending || flags.extensionApiStale || flags.staleTerminalDone || flags.zombieStoodDown || flags.continuationDispatchStoodDown || flags.pendingContinuationDispatch || !isLoopActive()) return;
  rememberCtx(ctx);
  clearLoopTimer();
  let delay = 0;
  try {
    delay = ctx.isIdle() && !ctx.hasPendingMessages() ? 0 : BACKOFF_IDLE_RETRY_MS;
  } catch {
    return;
  }
  // A cadence is an intentional maturity gap between successful iterations,
  // not a replacement for the busy-send backoff. Explicit starts/resumes are
  // urgent wakes and bypass the gap once; automatic re-arms honor it.
  if (!urgent) {
    const loop = state.loop;
    const intervalMs = loop?.minimumIterationIntervalMs;
    const completedAt = loop?.lastIterationCompletedAt ? Date.parse(loop.lastIterationCompletedAt) : Number.NaN;
    if (intervalMs !== undefined && Number.isFinite(completedAt)) {
      delay = Math.max(delay, completedAt + intervalMs - Date.now());
    }
  }
  const scheduled = state.loop!;
  const attemptId = scheduled.builder?.audit?.attemptId;
  const retryDelay = infrastructureRetryDelay(scheduled.builder?.audit?.infrastructureRetry, infrastructureNow());
  delay = Math.max(delay, retryDelay, infrastructureRetryDelay(scheduled.infrastructureRetry, infrastructureNow()));
  const retry = scheduled.infrastructureRetry;
  let timer: NodeJS.Timeout;
  timer = scheduleSessionTimeout(() => {
    if (loopTimer !== timer || state.loop?.startedAt !== scheduled.startedAt
        || state.loop.builder?.audit?.attemptId !== attemptId || state.loop.infrastructureRetry !== retry || freshCtx()?.cwd !== ctx.cwd) return;
    sendLoopTurn();
  }, Math.min(2_147_483_647, Math.max(0, delay)));
  loopTimer = timer;
}

function sendLoopTurn(): void {
  // L6: the timer FIRED — clear the handle before any early return, or
  // loopTimerPending() lies and suppresses legitimate sends elsewhere.
  loopTimer = null;
  if (backgroundDispatchHeld(state)) return;
  // v0.35.15: same as sendContinuation — pre-pause loop timers must not
  // dispatch turns while the supervisor is frozen.
  if (supervisorPaused(state)) return;
  if (mainModelRecoveryActive()) return;
  if (flags.sessionHandoffPending || flags.initialSessionLoadPending || flags.extensionApiStale || flags.staleTerminalDone || flags.zombieStoodDown || flags.continuationDispatchStoodDown || flags.pendingContinuationDispatch) return;
  if (!isLoopActive() || !flags.extensionApi) return;
  const ctx = freshCtx();
  if (ctx && pressureAttemptPending(ctx)) {
    flushPressureAttempt(ctx, { compactionInFlight: isCompactionInFlightSince(flags.compactionInFlightSince) });
    return;
  }
  if (!ctx || !ctx.isIdle() || ctx.hasPendingMessages()) {
    if (!ctx) {
      // v0.33.1: mirror sendContinuation — probe the handle (terminal exit)
      // and advance the streak so the cadence backs off instead of spinning
      // a flat 50ms below every watchdog.
      if (probeExtensionApiStale()) return;
      flags.loopRearmStreak++;
    } else accountSendRearm(ctx, "loop");
    loopTimer = scheduleSessionTimeout(() => sendLoopTurn(), sendRearmDelayMs(flags.loopRearmStreak)); // v0.28.29: backing-off cadence
    return;
  }
  const loop = state.loop!;
  if (loop.infrastructureRetry && stopLoopAtInfrastructureBound(ctx)) return;
  if (infrastructureRetryDelay(loop.infrastructureRetry, infrastructureNow()) > 0) { scheduleLoopTick(ctx); return; }
  if (loop.infrastructureRetry && loop.infrastructureRetryKind === "measurement") { void runLoopTick(ctx); return; }
  if (loop.builder?.phase === "auditing") {
    if (infrastructureRetryDelay(loop.builder.audit?.infrastructureRetry, infrastructureNow()) > 0) { scheduleLoopTick(ctx); return; }
    void runRespecBuilderAudit(ctx);
    return;
  }
  // A loop host may never emit agent_settled. Check the actual idle send
  // boundary, just as goal/list dispatch does, before preparing a new turn.
  try {
    if (maybeCompactTranscriptAtBoundary(ctx, {
      supervising: true, auditInFlight: state.goal?.status === "auditing", paused: supervisorPaused(state),
    }, () => {
      const current = freshCtx();
      if (current && state.loop?.active && state.loop.startedAt === loop.startedAt) scheduleLoopTick(current);
    })) return;
  } catch { /* preventive compaction must not block ordinary loop work */ }
  if (respecNeedsDraftPhase(loop) && loop.respecPhase !== "draft") {
    loop.respecPhase = "draft";
    loop.target = `Draft the comprehensive ${path.basename(loop.specFile!)} from the current codebase before reconciliation`;
    persistState(ctx);
    appendLedger(ctx.cwd, "respec_draft_recovered", { specFile: loop.specFile, iteration: loop.iteration });
  }
  // v0.29.10: "regressed" = the last two measurements moved the WRONG way
  // — not merely "didn't beat best". The old trigger (any non-improving
  // iteration) cried REGRESSED on stalls and on the audit loop's
  // degenerate baseline-0, telling agents to undo GOOD fixes (junk-runner
  // 2026-07-30: 17→16 was real progress; the prompt demanded a revert).
  const hist = loop.history;
  const prevValue = hist.length >= 2 ? hist[hist.length - 2]!.value : null;
  const lastHistValue = hist.length >= 1 ? hist[hist.length - 1]!.value : null;
  const trueRegression = prevValue !== null && lastHistValue !== null && loop.direction !== undefined &&
    (loop.direction === "min" ? lastHistValue > prevValue : lastHistValue < prevValue);
  const regressionNote = trueRegression
    ? loop.kind === "audit"
      ? "**The closed-findings count went DOWN last iteration — a checked finding was reopened or findings.md was rewritten (both forbidden). Restore the closed entries, then keep fixing the highest-severity OPEN items.**"
      : "**Your last change REGRESSED the metric. Undo it first, then try a different small change.**"
    : "";
  // Strategy rotation (from pi-loop-mode's one good idea): one stall before
  // the plateau window closes, stop polishing and change approach entirely.
  const strategyNote = loop.stallCount >= loop.plateauWindow - 1 && loop.stallCount > 0
    ? "**You are one stall from a plateau stop. Small tweaks are not working — try a FUNDAMENTALLY different approach: different file, different technique, or revert and rethink the angle of attack.**" +
      // v0.33.2: a metric flat AT BEST may mean the spec stopped capturing
      // "better" — the loop holds the evidence, so it says so (was: the
      // prompt said "call propose_loop_refine" but the loop never suggested it).
      (loop.lastValue !== null && loop.lastValue === loop.bestValue
        ? " **The metric has been flat at best — if the spec no longer captures 'better' (saturated metric, drifted target), call propose_loop_refine.**"
        : "")
    : "";
  // v0.34.0: divergence bail (pi-auto-review's one good idea) — N consecutive
  // iterations moving the metric the WRONG way means the changes themselves
  // are hurting (audit loops: fixes breaking things / findings reopening).
  // Note-only: the agent reassesses; nothing auto-stops.
  let trailingRegressions = 0;
  if (loop.direction) {
    for (let i = hist.length - 1; i > 0; i--) {
      const a = hist[i - 1]!.value, b = hist[i]!.value;
      if (a === null || b === null) break; // metricless ticks carry no value
      const regressed = loop.direction === "min" ? b > a : b < a;
      if (regressed) trailingRegressions++; else break;
    }
  }
  const divergenceNote = trailingRegressions >= 3
    ? `**${trailingRegressions} consecutive regressions — every recent change moved the metric the WRONG way. Stop making small edits and reassess the whole approach: are the fixes breaking things, or is the measure being gamed? If the target itself is drifting, call propose_loop_refine or recommend /loop stop.**`
    : "";
  const strategyNote2 = strategyNote + (strategyNote && divergenceNote ? " " : "") + divergenceNote;
  // v0.15.0: arbitrary bounds (never "completion") — surface what's armed.
  // v0.23.0: for metricless loops the bounds are the ONLY stop (no
  // plateau), so the note names that — and an unbounded metricless loop
  // gets the furnace warning.
  const metricless = !loop.measureCmd;
  const bounds: string[] = [];
  if (loop.timeLimitHours !== undefined) bounds.push(`${loop.timeLimitHours}h`);
  if (loop.tokenBudget !== undefined) bounds.push(`${loop.tokenBudget.toLocaleString()} tokens (used ${(loop.tokensUsed ?? 0).toLocaleString()})`);
  let boundsNote = "";
  if (metricless) {
    if (loop.maxIterations > 0) bounds.unshift(`${loop.maxIterations} iterations`);
    boundsNote = bounds.length
      ? `\n- Bounds armed: the loop ends after ${bounds.join(" or ")} — or /loop stop. There is NO plateau stop.`
      : `\n- NO bounds armed — this loop ends only at /loop stop. Spend each iteration like it costs money; it does.`;
  } else if (bounds.length) {
    boundsNote = `\n- Arbitrary bounds: the loop also stops after ${bounds.join(" or ")}`;
  }
  if (loop.minimumIterationIntervalMs !== undefined) {
    boundsNote += `\n- Minimum cadence: wait at least ${Math.ceil(loop.minimumIterationIntervalMs / 1_000)}s after each completed iteration before the next automatic wake; explicit starts/resumes are urgent.`;
  }
  // v0.24.0: a stuck intervention REPLACES the pep talk — the rotating
  // directive names why the loop is stuck and what rung of the ladder it's on.
  // v0.29.19: a plateau reprieve's one-shot shove takes priority over the
  // stuck directive (they can't both be meaningful in the same iteration).
  const reprieveNote = loop.auditReprieveNote ?? "";
  const interventionNote = reprieveNote || ((loop.consecutiveStuck ?? 0) > 0 && loop.lastStuckReason
    ? loopInterventionDirective(loop.consecutiveStuck!, loop.lastStuckReason, loop.recentTexts ?? [])
    : "");
  // v0.24.0: identical prompts invite identical answers — rotate the base
  // instruction (metricless loops; metric loops already vary via values).
  const variantNote = metricless ? continueVariant(loop.iteration) : "";
  // v0.33.2: one-shot prompt payloads, consumed on use.
  const hypothesisNote = loop.hypothesisFeedback ?? "";
  const refineHintValue = loop.refineHint;
  const refineHintNote = refineHintValue
    ? `**The operator suggests refining the spec:** ${refineHintValue} — if the current spec no longer captures "better", call propose_loop_refine (target and/or measureCmd${loop.specFile ? " and/or specText/specAppend" : ""}); if it still stands, say why in one line and keep working.`
    : "";
  try {
    let loopResync = "";
    if (flags.postCompactResyncPending) { try { loopResync = buildPostCompactResync(); } catch { loopResync = ""; } } // v0.33.1
    const attempt = dispatchPrepare(ctx, {
      generation: flags.sessionGeneration,
      ownerSessionId: sessionManagerId(ctx),
      kind: "loop",
      iteration: loop.iteration + 1,
      marker: `[LOOP ITERATION ${loop.iteration + 1}]`,
      resync: Boolean(loopResync),
    });
    if (!attempt) return;
    // L5: build once — the retry payload is verbatim by construction.
    const loopTurnContent = loopResync + loopPrompt(loop, regressionNote, strategyNote2, boundsNote, interventionNote, variantNote, hypothesisNote, refineHintNote);
    // Pi's custom-message dispatch can snapshot tools before its turn hooks.
    // Apply the same visibility policy before the first model request.
    const api = flags.extensionApi;
    if (typeof api.getActiveTools === "function" && typeof api.setActiveTools === "function") {
      const active = api.getActiveTools();
      const next = respecToolLoadout(api, active, !!loop.builder, loadSettings(ctx.cwd).toolOverrides);
      if (next !== active) api.setActiveTools(next);
    }
    api.sendMessage({
      customType: GOAL_EVENT_ENTRY,
      content: loopTurnContent,
      display: false,
    }, { triggerTurn: true, deliverAs: "followUp" });
    flags.lastContinuationSentPayload = { content: loopTurnContent, display: false }; // v0.34.88: verbatim retry payload
    if (!dispatchAccepted(ctx, attempt)) return;
    // One-shot directives are consumed only after the dispatch is durably
    // accepted. A prepare/send failure above leaves the operator hint,
    // hypothesis feedback, and audit reprieve armed for the next attempt.
    const liveLoop = state.loop;
    if (liveLoop?.active) {
      if (reprieveNote) liveLoop.auditReprieveNote = undefined;
      if (hypothesisNote) liveLoop.hypothesisFeedback = undefined;
      if (refineHintNote) liveLoop.refineHint = undefined;
      // v0.39.38 (audit): the consume must land on disk, not just in RAM —
      // otherwise a crash before the next state write replays the
      // reprieve/hint prompts on the next turn.
      if (reprieveNote || hypothesisNote || refineHintNote) {
        if (!persistStateLine(ctx.cwd, state)) {
          // Fail closed: storage is broken, so keep RAM and disk in
          // agreement by re-arming the one-shots and say so loudly — a
          // crash now replays them, but with a ledger trace and an
          // operator error instead of silent duplication.
          if (reprieveNote) liveLoop.auditReprieveNote = reprieveNote;
          if (hypothesisNote) liveLoop.hypothesisFeedback = hypothesisNote;
          if (refineHintNote) liveLoop.refineHint = refineHintValue;
          appendLedger(ctx.cwd, "loop_oneshot_consume_persist_failed", { iteration: loop.iteration, attemptId: attempt.id });
          ctx.ui.notify("glla: the loop turn was sent but its one-shot consume could not be persisted, so reprieve/hint prompts may replay. Fix .pi-glla storage, then resume explicitly.", "error");
        }
      }
    }
    // v0.26.1: the send path is ledgered — the hegemon zombie spun 619
    // refires with zero visibility into whether sends were landing.
    flags.loopRearmStreak = 0; flags.loopRearmSince = 0; // v0.28.5 (E3): an accepted dispatch clears the storm
    appendLedger(ctx.cwd, "loop_turn_sent", { iteration: loop.iteration, attemptId: attempt.id, generation: attempt.generation });
    if (flags.pendingContinuationDispatch === null) return; // before_agent_start acked synchronously
    flags.lastContinuationSentAt = attempt.sentAt;
    armQueueStuckProbe(flags.lastContinuationSentAt);
  } catch (err) {
    // stale API — next agent_end reschedules (but if none comes, the
    // heartbeat's stall escalation stops the spin — v0.26.1).
    if (flags.pendingContinuationDispatch) dispatchFailed(ctx, flags.pendingContinuationDispatch, err instanceof Error ? err.message : String(err));
    appendLedger(ctx.cwd, "loop_turn_send_failed", { error: err instanceof Error ? err.message : String(err) });
    // v0.26.7: stale runtime is terminal, not transient — go loud now.
    if (isStaleApiError(err)) {
      if (!attemptFreshSessionRecovery(ctx, "sendLoopTurn")) goStaleTerminal(ctx, "sendLoopTurn");
    }
  }
}

/** agent_end hook for loop 3: measure → judge → continue or stop. */
let loopTickInFlight = false;
async function runLoopTick(initialCtx: ExtensionContext, event?: any): Promise<void> {
  if (loopTickInFlight) return;
  loopTickInFlight = true;
  try { await runLoopTickInner(initialCtx, event); }
  finally { loopTickInFlight = false; }
}

async function runLoopTickInner(initialCtx: ExtensionContext, event?: any): Promise<void> {
  if (backgroundDispatchHeld(state) || supervisorPaused(state) || !state.loop?.active) return;
  if (infrastructureRetryDelay(state.loop.infrastructureRetry, infrastructureNow()) > 0) return;
  // v0.34.20: measurement/git work is asynchronous. Rebind the local
  // context after every await or abandon the tick; never let a replacement
  // session inherit the agent_end context.
  const generation = flags.sessionGeneration;
  const initial = freshCtxForGeneration(generation);
  if (!initial) return;
  let ctx: ExtensionContext = initial;
  const rebind = (): boolean => {
    const current = freshCtxForGeneration(generation);
    if (!current || current.cwd !== initial.cwd) return false;
    ctx = current;
    return true;
  };
  let loop = state.loop!;
  // v0.35.4: a concurrent /loop stop / pause / main-model park / resume /
  // refine replaces state.loop with a NEW object ({...state.loop, ...} spread
  // sites) while this tick is parked on a long await (runMeasure can take
  // minutes). Mutations on the captured object never reach the durable record
  // (persistState saves the LIVE state.loop), and finishLoopGit would git
  // reset/checkout against the wrong run. Abandon the tick when the loop
  // object was replaced by something missing/inactive; rebind only to a
  // replacement that is still ACTIVE (e.g. refineHint), so this iteration's
  // measurement stays attachable to the live run.
  const rebindLoop = (): boolean => {
    if (!rebind()) return false;
    if (state.loop === loop) return true;
    const replaced = state.loop;
    if (replaced && replaced.active) {
      loop = replaced;
      return true;
    }
    appendLedger(ctx.cwd, "loop_tick_abandoned", {
      iteration: loop.iteration,
      reason: replaced ? "loop object replaced mid-tick (inactive)" : "loop removed mid-tick",
    });
    return false;
  };
  branchGuardRebind = rebindLoop;
  try {
  // v0.15.0: token budget is an arbitrary bound; accumulate orchestrator-side.
  if (event?.messages) {
    loop.tokensUsed = (loop.tokensUsed ?? 0) + sumNewAssistantTokens(event.messages as unknown[], flags.countedLoopTokenMessages);
  }
  if (loop.builder?.phase === "auditing") {
    if (event && !loop.builder.audit?.infrastructureRetry) applyMetriclessTick(loop, nowIso());
    persistState(ctx);
    if (!loop.active) {
      ctx.ui.notify(`Project held: ${loop.stopReason}; requirements remain unfinished. /loop status shows saved work.`, "warning");
      return;
    }
    void runRespecBuilderAudit(ctx);
    return;
  }
  const metricless = !loop.measureCmd;
  if (loop.infrastructureRetry && stopLoopAtInfrastructureBound(ctx)) return;
  const measuredLoop = loop;
  const measuredCommand = loop.measureCmd;
  const measuredScope = loopInfrastructureScopeId(loop);
  const measurement = metricless ? null : await runMeasure(ctx, loop.measureCmd!);
  if (!rebindLoop()) return;
  if (loop !== measuredLoop || loop.measureCmd !== measuredCommand || loopInfrastructureScopeId(loop) !== measuredScope || supervisorPaused(state) || backgroundDispatchHeld(state)) return;
  if (measurement?.kind === "infrastructure") {
    if (stopLoopAtInfrastructureBound(ctx)) return;
    paceLoopInfrastructureFailure(ctx, "measurement", measurement.failureClass, measurement.diagnostic);
    return;
  }
  loop.infrastructureRetry = undefined;
  loop.infrastructureRetryKind = undefined;
  const value = measurement?.kind === "reading" ? measurement.value : null;
  // Hypothesis line (pi-autoresearch's good idea): the agent's stated intent
  // for the turn goes into the ledger, making loop history auditable.
  let hypothesis: string | undefined;
  let lastAssistantText = "";
  if (event) {
    const last = [...(event.messages as any[])].reverse().find((m) => m.role === "assistant");
    lastAssistantText = last && Array.isArray(last.content) ? last.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : "";
    hypothesis = lastAssistantText.match(/^HYPOTHESIS:\s*(.+)$/m)?.[1]?.trim().slice(0, 200);
  }
  // Sticky handoff: a marker emitted before the spec was complete still
  // counts once the spec later completes — the two need not coincide in
  // one turn. The structural gate still applies either way.
  if (respecNeedsDraftPhase(loop) && loop.specFile) {
    if (respecDraftMarkerPresent(lastAssistantText)) loop.respecMarkerSeen = true;
    if (loop.respecMarkerSeen && respecSpecComplete(loop.specFile)) {
      loop.respecPhase = "reconcile";
      loop.respecMarkerSeen = undefined;
      loop.target = respecTarget(path.basename(loop.specFile));
    loop.consecutiveStuck = 0;
    loop.recentPrints = [];
    loop.recentTexts = [];
    loop.recentToolResults = [];
    appendLedger(ctx.cwd, "respec_draft_completed", { specFile: loop.specFile, iteration: loop.iteration });
    ctx.ui.notify("Respec draft written — starting reconciliation against its Rules and descriptive sections.", "info");
    }
  }
  // v0.24.0 anti-repetition: roll the behavior windows, then classify. The
  // plateau stop watches the NUMBER; this watches the WORK — a metricless
  // loop (no number) has no other defense against doorknob-polishing.
  const toolsUsed = loop.toolsThisTurn ?? 0;
  loop.toolsThisTurn = 0;
  loop.toollessStreak = toolsUsed === 0 ? (loop.toollessStreak ?? 0) + 1 : 0;
  // v0.25.1 multi-signal stuck gate: gather the iteration's progress
  // signals BEFORE classifying — file writes (tool_result bumps), git
  // commits since the iteration began (HEAD advance), spec_item_progress
  // ledger events since the iteration began. ANY positive signal exempts
  // the iteration: stable verification from a shipping loop is the goal
  // state of a metricless loop, not the stuck state.
  const iterStartHead = loop.iterMetrics?.iterationStartHead;
  const iterStartAt = loop.iterMetrics?.iterationStartAt;
  const currentHeadRes = await runGit(ctx, ["rev-parse", "HEAD"]);
  if (!rebindLoop()) return;
  const currentHead = currentHeadRes.ok ? currentHeadRes.stdout : undefined;
  let gitCommits = 0;
  if (iterStartHead && currentHead && iterStartHead !== currentHead) {
    const countRes = await runGit(ctx, ["rev-list", "--count", `${iterStartHead}..HEAD`]);
    if (!rebindLoop()) return;
    const n = Number.parseInt(countRes.stdout, 10);
    if (countRes.ok && Number.isFinite(n) && n > 0) gitCommits = n;
  }
  let specItemProgress = 0;
  if (iterStartAt) {
    try {
      // The question is TIME-BOUNDED — "spec-item progress since this
      // iteration started" — so the READ must be bounded too.
      //
      // `scanLedgerRecords` reads EVERY ledger byte: the segments are
      // append-only and never pruned, so at a long-lived downstream
      // project the corpus grows without limit (334 segments / 2.7 GiB
      // was observed in the field). That made a question worth one
      // bounded slice cost a full-history synchronous main-thread read.
      //
      // `scanLedgerRecordsSince` visits the segments newest-first and
      // stops at the first one that contributes no qualifying row, so
      // the cost is proportional to the ANSWER rather than to the
      // history. Same rows, bounded work.
      const sinceMs = Date.parse(iterStartAt);
      if (Number.isFinite(sinceMs)) {
        scanLedgerRecordsSince(ctx.cwd, sinceMs, (entry) => {
          if (entry.type === "spec_item_progress" && entry.at && entry.at >= iterStartAt) specItemProgress++;
        });
      }
    } catch { /* no ledger yet */ }
  }
  // v0.33.2: respec spec drift + checkbox progress — hash compared per
  // tick (external edits ledger spec_updated); newly checked boxes emit
  // the spec_item_progress signal the stuck gate already consumes (it was
  // consumed-but-never-emitted until now).
  if (loop.specFile) {
    const hash = specFileHash(loop.specFile);
    if (hash && loop.specHash && loop.specHash !== hash) {
      appendLedger(ctx.cwd, "spec_updated", { via: "external", iteration: loop.iteration });
      ctx.ui.notify("Spec file changed mid-loop — drift ledgered (spec_updated).", "info");
    }
    if (hash) loop.specHash = hash;
    const checked = countCheckedSpecItems(loop.specFile);
    if (checked !== null && loop.specChecked !== undefined && checked > loop.specChecked) {
      appendLedger(ctx.cwd, "spec_item_progress", { iteration: loop.iteration, newlyChecked: checked - loop.specChecked, totalChecked: checked });
    }
    if (checked !== null) loop.specChecked = checked;
  }
  const iterSignals = {
    fileWrites: loop.iterMetrics?.fileWrites ?? 0,
    gitCommits,
    specItemProgress,
    currentHead,
  };
  const previousText = loop.recentTexts && loop.recentTexts.length > 0 ? loop.recentTexts[loop.recentTexts.length - 1] : undefined;
  if (lastAssistantText) {
    loop.recentPrints = pushCapped(loop.recentPrints ?? [], textFingerprint(lastAssistantText), REPETITION.printWindow);
    loop.recentTexts = pushCapped(loop.recentTexts ?? [], lastAssistantText, REPETITION.textWindow);
  }
  const stuckReason = isActuallyStuck({
    assistantText: lastAssistantText,
    recentPrints: loop.recentPrints ?? [],
    previousText,
    recentToolResults: loop.recentToolResults ?? [],
    toollessStreak: loop.toollessStreak ?? 0,
    fileWriteCount: iterSignals.fileWrites,
    gitCommitCount: iterSignals.gitCommits,
    specItemProgressCount: iterSignals.specItemProgress,
  }, loop.toolSameRepeat);
  // Reset the accumulators so the NEXT iteration measures only itself.
  loop.iterMetrics = {
    fileWrites: 0,
    iterationStartHead: iterSignals.currentHead ?? loop.iterMetrics?.iterationStartHead,
    iterationStartAt: nowIso(),
  };
  if (stuckReason) {
    loop.consecutiveStuck = (loop.consecutiveStuck ?? 0) + 1;
    loop.lastStuckReason = stuckReason;
    appendLedger(ctx.cwd, "loop_stuck", { iteration: loop.iteration, reason: stuckReason, consecutive: loop.consecutiveStuck });
    if (loop.consecutiveStuck === 1 || loop.consecutiveStuck >= REPETITION.hardResetAfter) {
      ctx.ui.notify(`Loop stuck (${loop.consecutiveStuck}×): ${stuckReason}`, "warning");
    }
  } else {
    loop.consecutiveStuck = 0;
    loop.lastStuckReason = undefined;
  }
  const completedAt = nowIso();
  let outcome: LoopTickOutcome = metricless ? applyMetriclessTick(loop, completedAt) : applyMeasurement(loop, value, completedAt);
  loop.lastIterationCompletedAt = completedAt;
  // v0.33.2: close the hypothesis feedback loop — the prediction went into
  // the ledger; now the VERDICT rides the next iteration's prompt.
  if (loop.lastHypothesis) {
    const h = loop.history;
    const cur = h.length >= 1 ? h[h.length - 1]!.value : null;
    const prev = h.length >= 2 ? h[h.length - 2]!.value : null;
    if (metricless || cur === null) {
      loop.hypothesisFeedback = `Last iteration you predicted: "${loop.lastHypothesis}". ${metricless ? "Metricless loop — no number to verify it against; say honestly whether the prediction landed." : "The measure printed no number — the prediction is unverifiable."}`;
    } else {
      const moved = prev === null
        ? `first measurement ${cur}`
        : cur === prev
          ? `flat at ${cur}`
          : loop.direction === "min"
            ? (cur < prev ? `improved ${prev} → ${cur}` : `regressed ${prev} → ${cur}`)
            : (cur > prev ? `improved ${prev} → ${cur}` : `regressed ${prev} → ${cur}`);
      loop.hypothesisFeedback = `Last iteration you predicted: "${loop.lastHypothesis}". Result: metric ${moved} (best ${loop.bestValue}).`;
    }
  }
  loop.lastHypothesis = hypothesis;
  persistState(ctx);
  appendLoopProgressReceipt(ctx.cwd, loop, iterSignals);
  appendLedger(ctx.cwd, "loop_measured", {
    iteration: loop.iteration,
    value,
    best: loop.bestValue,
    stall: loop.stallCount,
    hypothesis,
    stuck: stuckReason,
  });
  // branch=1 mode: commit improvements, hard-reset regressions — always and
  // only on the scratch branch. v0.23.0: a metricless loop has no regression
  // signal, so every iteration stands and is committed. v0.35.4: a FLAT
  // (tied-best) or NULL measure is NOT a regression (v0.29.10/E5 — null
  // carries no movement information), so only a genuine worse-than-best
  // value hard-resets; flat/null iterations keep their work in the tree
  // for the next tick (or the terminal commit below).
  if (loop.branchName && outcome.kind === "continue") {
    if (await parkLoopOnWrongBranch(ctx, loop, "iteration commit/reset")) return;
    if (metricless || outcome.improved) {
      await runGit(ctx, ["add", "-A"]);
      if (!rebindLoop()) return;
      const committed = await runGit(ctx, ["commit", "-m", metricless ? `pi-glla-loop: iteration ${loop.iteration}` : `pi-glla-loop: iteration ${loop.iteration} (${loop.direction}=${loop.bestValue})`]);
      if (!rebindLoop()) return;
      appendLedger(ctx.cwd, "loop_git", { action: "commit", iteration: loop.iteration, ok: committed.ok });
    } else if (value !== null && value !== loop.bestValue) {
      const reset = await runGit(ctx, ["reset", "--hard", "HEAD"]);
      if (!rebindLoop()) return;
      appendLedger(ctx.cwd, "loop_git", { action: "reset", iteration: loop.iteration, ok: reset.ok });
    }
    persistState(ctx);
  }
  // v0.38.104: the tick-local wrappers are gone — the terminal commit now
  // lives at module scope (commitPendingTerminalWork) so EVERY route into
  // finishLoopGit commits first, not just the two in-tick stops that used to
  // call it. The tick still revalidates between every await via the guard.
  const commitTerminalWork = async (): Promise<boolean> =>
    commitPendingTerminalWork(ctx, loop, { stillValid: rebindLoop, ctx: () => ctx });
  // v0.24.0: the top of the stuck ladder — bounded and surfaced, same
  // philosophy as a plateau stop. The loop ends WITH the reason, not in silence.
  // v0.25.0: aggressiveMode raises the ladder (default 5 → 10, explicit wins).
  const maxStuckInterventions = resolveEffectiveAggressiveSettings(loadSettings(ctx.cwd)).stuckMaxInterventions;
  if (outcome.kind !== "stop" && (loop.consecutiveStuck ?? 0) >= maxStuckInterventions) {
    loop.active = false;
    clearToolActivityState();
    loop.stopReason = `stuck — ${loop.lastStuckReason} (${loop.consecutiveStuck} consecutive interventions)`;
    persistState(ctx);
    if (!await commitTerminalWork()) return;
    if (await finishLoopGit(ctx, loop)) return;
    if (!rebindLoop()) return;
    const recap = compactLoopCompletionSummary({ ...loop, historyLength: loop.history.length });
    ctx.ui.notify(`Loop stopped: ${loop.stopReason}. ${loop.history.length} iterations recorded.\nRecap: ${recap}`, "warning");
    appendLedger(ctx.cwd, "loop_stopped", { reason: loop.stopReason, iterations: loop.iteration, best: loop.bestValue, recap });
    notifyExternal(ctx, `Loop stopped: ${loop.stopReason}. Recap: ${recap}`);
    // v0.35.41: same contract as every other stop route below — a stuck
    // ladder stop frees the surface, so the waiting queue is announced.
    announceQueuedListAfterLoopEnd(ctx);
    return;
  }
  if (outcome.kind === "stop") {
    clearToolActivityState();
    // v0.29.19: an audit loop's plateau is only honest when the well is
    // ACTUALLY dry. Plateauing with open findings means the agent fumbled
    // (or the provider ate) N turns — not "nothing left" (field: hegemon
    // stopped at best 74 with 13 OPEN boxes; polis at best 46 with 3+).
    // Stand the stop down with a strategy shove — bounded: the plateau
    // after the last reprieve stops with an honest blocked-named reason.
    if (loop.kind === "audit" && outcome.reason.startsWith("plateau —")) {
      const open = countOpenAuditFindings(ctx.cwd);
      if (open > 0) {
        const reprieves = (loop.auditPlateauReprieves ?? 0) + 1;
        if (reprieves <= AUDIT_PLATEAU_MAX_REPRIEVES) {
          loop.active = true;
          loop.stopReason = undefined;
          loop.stallCount = 0;
          loop.auditPlateauReprieves = reprieves;
          const topFinding = topOpenAuditFinding(ctx.cwd); // v0.33.2: name what to close, not just the count
          loop.auditReprieveNote = `PLATEAU REPRIEVE (${reprieves}/${AUDIT_PLATEAU_MAX_REPRIEVES}): ${open} finding(s) still OPEN in ${AUDIT_FINDINGS_REL} — the plateau stop does not fire while the well isn't dry. Stop hunting and stop narrating: pick the smallest OPEN finding and CLOSE it this iteration (fix commit + checked box).${topFinding ? ` Top open: ${topFinding}` : ""} ${AUDIT_PLATEAU_MAX_REPRIEVES - reprieves} reprieve(s) remain.`;
          persistState(ctx);
          appendLedger(ctx.cwd, "audit_plateau_reprieve", { open, reprieves, best: loop.bestValue });
          ctx.ui.notify(`Audit loop plateau reprieve (${reprieves}/${AUDIT_PLATEAU_MAX_REPRIEVES}): ${open} open findings — the well isn't dry, continuing.`, "info");
          scheduleLoopTick(ctx);
          return;
        }
        const honest = `plateau — no closure in ${loop.plateauWindow}×${reprieves} iterations despite ${open} open findings (treat as blocked; /loop resume to push again)`;
        loop.stopReason = honest;
        persistState(ctx);
        outcome = { kind: "stop", reason: honest };
      }
    }
    if (!await commitTerminalWork()) return;
    if (await finishLoopGit(ctx, loop)) return;
    if (!rebindLoop()) return;
    const recap = compactLoopCompletionSummary({ ...loop, historyLength: loop.history.length });
    ctx.ui.notify(`Loop stopped: ${outcome.reason}. ${loop.history.length} iterations recorded.\nRecap: ${recap}`, "info");
    appendLedger(ctx.cwd, "loop_stopped", { reason: outcome.reason, iterations: loop.iteration, best: loop.bestValue, recap });
    notifyExternal(ctx, `Loop stopped: ${outcome.reason}. Recap: ${recap}`);
    announceQueuedListAfterLoopEnd(ctx);
    return;
  }
  scheduleLoopTick(ctx);
  } finally {
    if (branchGuardRebind === rebindLoop) branchGuardRebind = null;
  }
}

/** v0.35.22 (note.md Next #3, field 2026-08-21): when a loop ends by ANY
 * route, a queued item that was blocked while the loop owned the surface
 * (field: the repair card behind a paused suspicious goal — the user was
 * told "/list next starts it" but it silently no-oped) is startable again.
 * We ANNOUNCE that loudly instead of auto-dispatching: /loop stop and
 * /glla cancel are stop gestures (v0.34.121: cancel must not touch an
 * unrelated waiting queue), so the surface frees up and says so — the user
 * (or the normal cascade) decides what runs. Never a dead SILENT entry. */
export function announceQueuedListAfterLoopEnd(ctx: ExtensionContext): void {
  if (state.goal && state.goal.status === "active") return;
  const waiting = state.list?.length ?? 0;
  if (waiting === 0) return;
  const head = state.list![0]!.objective.slice(0, 80);
  ctx.ui.notify(
    `The loop ended — ${waiting} queued list item${waiting === 1 ? "" : "s"} can start again (up next: "${head}"). /list next starts it.`,
    "info",
  );
}

/** v0.35.4 / v0.38.104: a terminal stop never destroys the last iteration's
 * work. The continue-gate means plateau/bounds/stuck stops skip the commit,
 * and finishLoopGit's unconditional `reset --hard` would then erase the
 * final iteration — including an IMPROVING one stopped by maxIterations, or
 * the iteration still in flight when the user typed `/loop stop`.
 *
 * Module scope, not a tick closure: `/loop stop`, `/loop finish` and
 * `/glla wipe` all reach finishLoopGit WITHOUT going through runLoopTick, so
 * a tick-local helper could never protect them (v0.38.104 finding). The tick
 * passes a guard so it still revalidates `state.loop` between every await. */
async function commitPendingTerminalWork(
  ctx: ExtensionContext,
  loop: LoopState,
  tick?: { stillValid: () => boolean; ctx: () => ExtensionContext },
): Promise<boolean> {
  if (!loop.branchName) return true;
  // The tick's live ctx can be rebound across an await; out-of-tick callers
  // keep the ctx they were handed.
  const liveCtx = () => (tick ? tick.ctx() : ctx);
  const stillValid = () => (tick ? tick.stillValid() : true);
  if (await parkLoopOnWrongBranch(liveCtx(), loop, "terminal commit")) return false;
  if (!stillValid()) return false;
  const pending = await runGit(liveCtx(), ["status", "--porcelain"]);
  if (!stillValid()) return false;
  if (!pending.ok) {
    await parkLoopOnGitFailure(liveCtx(), loop, "status", pending);
    return false;
  }
  if (pending.stdout.length === 0) return true;
  const added = await runGit(liveCtx(), ["add", "-A"]);
  if (!stillValid()) return false;
  if (!added.ok) {
    await parkLoopOnGitFailure(liveCtx(), loop, "add", added);
    return false;
  }
  const committed = await runGit(liveCtx(), ["commit", "-m", `pi-glla-loop: iteration ${loop.iteration} (${loop.direction ?? "spec"}=${loop.bestValue ?? "n/a"})`]);
  if (!stillValid()) return false;
  appendLedger(liveCtx().cwd, "loop_git", { action: "commit-terminal", iteration: loop.iteration, ok: committed.ok });
  if (!committed.ok) {
    await parkLoopOnGitFailure(liveCtx(), loop, "terminal commit", committed);
    return false;
  }
  return true;
}

/** Park (never force-finish) when a terminal git step fails, so uncommitted
 * work is left on the scratch branch for the operator instead of being reset. */
async function parkLoopOnGitFailure(ctx: ExtensionContext, loop: LoopState, action: string, result: { ok: boolean; stderr?: string }): Promise<boolean> {
  if (result.ok || !loop.branchName) return false;
  const reason = `git ${action} failed during loop finish — terminal work remains uncommitted on ${loop.branchName}: ${(result.stderr || "unknown git error").replace(/\s+/g, " ").trim().slice(0, 160)}`;
  loop.active = false;
  loop.stopReason = reason;
  clearToolActivityState();
  persistState(ctx);
  appendLedger(ctx.cwd, "loop_git_finish_failed", { action, branch: loop.branchName, iteration: loop.iteration, error: reason });
  ctx.ui.notify(`Loop parked: ${reason}. No destructive reset or checkout was attempted; inspect and commit the branch manually.`, "warning");
  notifyExternal(ctx, `Loop parked after ${action} failed; terminal work remains on ${loop.branchName}.`);
  return true;
}

/** On loop stop (any reason): return to the original branch, tell the user
 * where the work lives and how to merge it. Scratch branch is never deleted. */
async function finishLoopGit(ctx: ExtensionContext, loop: LoopState): Promise<boolean> {
  if (!loop.branchName) return false;
  const generation = flags.sessionGeneration;
  if (await parkLoopOnWrongBranch(ctx, loop, "finish")) return true;
  // v0.38.104: the single choke point. Every terminal route — the tick's own
  // stops, `/loop stop`, `/loop finish`, `/glla wipe` — commits the pending
  // diff here, so the `reset --hard` below can only ever discard what git
  // already recorded. A parked commit (git failure, HEAD moved, or a tick
  // that lost its loop) returns true: finish without the destructive reset.
  if (!(await commitPendingTerminalWork(ctx, loop))) return true;
  // Uncommitted remnants (final stalled iterations were reset already, but be safe).
  const reset = await runGit(ctx, ["reset", "--hard", "HEAD"]);
  if (!reset.ok) {
    const reason = `git reset failed during loop finish — terminal work remains on ${loop.branchName}: ${(reset.stderr || "unknown git error").replace(/\s+/g, " ").trim().slice(0, 160)}`;
    loop.active = false;
    loop.stopReason = reason;
    clearToolActivityState();
    persistState(ctx);
    appendLedger(ctx.cwd, "loop_git_finish_failed", { action: "reset", branch: loop.branchName, iteration: loop.iteration, error: reason });
    ctx.ui.notify(`Loop parked: ${reason}. Checkout was not attempted; inspect the branch manually.`, "warning");
    notifyExternal(ctx, `Loop parked after reset failed; terminal work remains on ${loop.branchName}.`);
    return true;
  }
  const afterReset = freshCtxForGeneration(generation);
  if (!afterReset) return true;
  ctx = afterReset;
  if (loop.originalBranch) {
    const checkout = await runGit(ctx, ["checkout", loop.originalBranch]);
    if (!checkout.ok) {
      const reason = `git checkout failed during loop finish — work remains on ${loop.branchName}: ${(checkout.stderr || "unknown git error").replace(/\s+/g, " ").trim().slice(0, 160)}`;
      loop.active = false;
      loop.stopReason = reason;
      clearToolActivityState();
      persistState(ctx);
      appendLedger(ctx.cwd, "loop_git_finish_failed", { action: "checkout", branch: loop.branchName, iteration: loop.iteration, error: reason });
      ctx.ui.notify(`Loop parked: ${reason}. No success recap was written.`, "warning");
      notifyExternal(ctx, `Loop parked after checkout failed; work remains on ${loop.branchName}.`);
      return true;
    }
    const afterCheckout = freshCtxForGeneration(generation);
    if (!afterCheckout) return true;
    ctx = afterCheckout;
  }
  const recap = compactLoopCompletionSummary({ ...loop, historyLength: loop.history.length });
  ctx.ui.notify(
    `Loop work is on branch ${loop.branchName} (${loop.iteration} iterations, best ${loop.bestValue ?? "n/a"}).\nRecap: ${recap}\nMerge with: git merge ${loop.branchName} — or delete with: git branch -D ${loop.branchName}`,
    "info",
  );
  appendLedger(ctx.cwd, "loop_git", { action: "finish", branch: loop.branchName, returnedTo: loop.originalBranch });
  return false;
}

interface LoopConfig {
  target: string;
  builder?: RespecBuilderState;
  respecPhase?: "draft" | "reconcile";
  /** Empty string = metricless spec loop (v0.23.0). */
  measureCmd: string;
  direction?: "min" | "max";
  plateauWindow: number;
  maxIterations: number;
  branch: boolean;
  force?: boolean;
  timeLimitHours?: number;
  tokenBudget?: number;
  /** v0.35.x: optional metricless minimum cadence in milliseconds. */
  minimumIterationIntervalMs?: number;
  /** v0.25.1: /loop start toolsamerepeat=N (0 = disable legacy check). */
  toolSameRepeat?: number;
  /** v0.29.10: don't seed bestValue from the pre-work baseline measure —
   * the first REAL measurement becomes the baseline. For loops whose
   * metric is created BY the first iteration (the audit loop: 0 open
   * findings just means findings.md doesn't exist yet); a seeded 0 pins
   * best at a value no iteration can beat, stalling every iteration. */
  deferBaseline?: boolean;
  /** v0.29.10: audit loops get audit-flavoured regression wording. */
  kind?: "audit";
  /** v0.33.2: respec loops carry their spec file (drift detection,
   * checkbox progress, refine specText writes). */
  specFile?: string;
}

/** Shared loop-start path: /loop start AND propose_loop_draft (after Confirm). */
async function startLoopFromConfig(ctx: ExtensionContext, cfg: LoopConfig): Promise<boolean> {
  // A lifecycle-held loop is parked awaiting a decision, not gone — never
  // silently replace it with a fresh start (field 2026-10-02: a held respec
  // draft loop was discarded by a fresh /loop respec after reload; the held
  // loop's history was lost). Explicit stops/pauses keep today's behavior:
  // the user already decided those. Runs BEFORE the load-hold release so a
  // cancel leaves the hold (and the held loop) untouched.
  const held = state.loop;
  if (held && !held.active && isLifecycleHeldLoopReason(held.stopReason)) {
    if (!ctx.hasUI) {
      ctx.ui.notify(`A loop is held (${displaySlice(held.target, 80)} — ${held.stopReason}); headless start refused — resume it explicitly with /loop resume.`, "warning");
      appendLedger(ctx.cwd, "loop_fresh_start_refused_held", { target: held.target.slice(0, 120), stopReason: held.stopReason });
      return false;
    }
    let choice: string | undefined;
    try {
      choice = await ctx.ui.select(
        `A loop is held: ${displaySlice(held.target, 80)} (iteration ${held.iteration} — ${held.stopReason}). Resume it instead of starting fresh?`,
        ["Resume the held loop", "Start fresh (discards the held loop)", "Cancel"],
      );
    } catch {
      choice = undefined;
    }
    if (choice === undefined || choice === "Cancel") {
      ctx.ui.notify("New loop cancelled; the held loop is unchanged.", "info");
      return false;
    }
    if (choice.startsWith("Resume")) {
      await cmdLoop("resume", ctx);
      // The resume path adjudicates (branch check, active-goal guard) and
      // notifies either way — report what is actually active now.
      return isLoopActive();
    }
    appendLedger(ctx.cwd, "loop_held_discarded", { target: held.target.slice(0, 120), stopReason: held.stopReason, via: "explicit-fresh-start" });
  }
  releaseInitialSessionLoadBarrier();
  // v0.35.23 (note.md Next #2): explicitly starting a loop is the decision
  // a load hold waits for — release it or the first tick would be frozen.
  releaseLoadHoldDurably(state, ctx, "loop-start");
  if (!(await resolveLoopStartConflict(ctx, cfg.target))) return false;
  const conflictIdsAtStart = liveObjectives(state).map((item) => item.id).sort().join(",");
  // branch=1 mode: scratch branch ONLY. Refuse on non-git or dirty tree —
  // we never mix uncommitted user work into the loop's branch.
  let branchName: string | undefined;
  let originalBranch: string | undefined;
  if (cfg.branch) {
    const isRepo = await runGit(ctx, ["rev-parse", "--is-inside-work-tree"]);
    if (!isRepo.ok) {
      ctx.ui.notify("branch=1 requires a git repository.", "warning");
      return false;
    }
    const dirty = await runGit(ctx, ["status", "--porcelain"]);
    if (!dirty.ok || dirty.stdout.length > 0) {
      ctx.ui.notify("branch=1 requires a clean working tree — commit or stash your changes first.", "warning");
      return false;
    }
    const current = await runGit(ctx, ["rev-parse", "--abbrev-ref", "HEAD"]);
    originalBranch = current.ok ? current.stdout : undefined;
    branchName = loopBranchName(nowIso(), cfg.target);
    const created = await runGit(ctx, ["checkout", "-b", branchName]);
    if (!created.ok) {
      ctx.ui.notify(`Failed to create scratch branch ${branchName}.`, "warning");
      return false;
    }
  }
  // v0.35.4: refusals AFTER the scratch-branch checkout must put the user
  // back on their original branch — nothing else remembers it (state.loop
  // is only created on success). The scratch branch is never deleted here:
  // the auto-commit daemon may have landed commits on it while the baseline
  // measure ran, and deleting it would discard them.
  const restoreOriginalBranch = async (): Promise<void> => {
    if (!branchName || !originalBranch) return;
    const back = await runGit(ctx, ["checkout", originalBranch]);
    if (!back.ok) {
      ctx.ui.notify(
        `Loop start refused AND the branch restore failed — you are still on scratch branch ${branchName} (the measure may have left uncommitted changes blocking checkout).`, "warning",
      );
    }
  };
  // Baseline measurement before the first agent turn. A measure that
  // produces no number has not established a usable measurement contract.
  // Admission is separate from an active loop's no-verdict retry: refuse
  // without consent (force=1 overrides for
  // measures that only work after the agent builds something first).
  // v0.23.0: metricless loops skip the baseline entirely — there is no
  // measure to run, and no plateau to protect.
  const metricless = !cfg.measureCmd;
  const baselineOutcome = metricless || cfg.deferBaseline ? null : await runMeasure(ctx, cfg.measureCmd);
  const baseline = baselineOutcome?.kind === "reading" ? baselineOutcome.value : null;
  if (!metricless && !cfg.deferBaseline && baseline === null && !(cfg as { force?: boolean }).force) {
    ctx.ui.notify(
      `/loop start refused: the measure produced no number.\nCommand: ${cfg.measureCmd}\nFix it so it prints exactly one number, or re-run with force=1 if it only works after the agent builds something first.\n(Non-numeric goal — research, docs, features? Use /goal: the independent auditor verifies semantically. /loop only believes a number.)`,
      "warning",
    );
    await restoreOriginalBranch();
    return false;
  }
  const conflictIdsNow = liveObjectives(state).map((item) => item.id).sort().join(",");
  if (conflictIdsNow !== conflictIdsAtStart && !(await resolveLoopStartConflict(ctx, cfg.target))) {
    await restoreOriginalBranch();
    return false;
  }
  if (!resolveCarryover(ctx, "loop")) {
    await restoreOriginalBranch();
    return false;
  } // v0.28.14: surface/clear stale leftovers
  // Starting a loop is an objective boundary. Do this only after all refusal
  // gates pass so a failed start leaves the current activity evidence intact.
  const beforeAdmission = { ...state };
  replaceState({
    ...state,
    loop: {
      target: cfg.target,
      builder: cfg.builder,
      respecPhase: cfg.respecPhase,
      measureCmd: cfg.measureCmd || undefined,
      direction: cfg.direction,
      iteration: 0,
      maxIterations: cfg.maxIterations,
      plateauWindow: cfg.plateauWindow,
      stallCount: 0,
      bestValue: cfg.deferBaseline ? null : baseline,
      lastValue: cfg.deferBaseline ? null : baseline,
      kind: cfg.kind,
      active: true,
      history: [],
      startedAt: nowIso(),
      timeLimitHours: cfg.timeLimitHours,
      tokenBudget: cfg.tokenBudget,
      minimumIterationIntervalMs: cfg.minimumIterationIntervalMs,
      tokensUsed: 0,
      branchName,
      originalBranch,
      toolSameRepeat: cfg.toolSameRepeat,
      specFile: cfg.specFile,
      specHash: cfg.specFile ? specFileHash(cfg.specFile) ?? undefined : undefined,
      specChecked: cfg.specFile ? countCheckedSpecItems(cfg.specFile) ?? undefined : undefined,
      iterMetrics: { fileWrites: 0, iterationStartAt: nowIso() },
    },
  });
  if (!persistState(ctx)) {
    replaceState(beforeAdmission);
    ctx.ui.notify("Loop start could not be saved. The new loop did not start. Fix .pi-glla storage and retry.", "warning");
    await restoreOriginalBranch();
    return false;
  }
  clearToolActivityState();
  releaseContinuationDispatchStandDown();
  appendLedger(ctx.cwd, "loop_started", { target: cfg.target, measureCmd: cfg.measureCmd || "none", direction: cfg.direction ?? "none", baseline, branch: branchName, timeLimitHours: cfg.timeLimitHours, tokenBudget: cfg.tokenBudget, minimumIterationIntervalMs: cfg.minimumIterationIntervalMs });
  ctx.ui.notify(
    cfg.respecPhase === "draft"
      ? `Respec big draft started: research the project and write ${path.basename(cfg.specFile!)}. Reconciliation waits for the completed draft. /loop pause and /loop stop remain available.`
      : metricless
      ? `Loop started (metricless spec loop — NO plateau stop): ${displaySlice(cfg.target, 60)}\nEnds only at ${cfg.maxIterations > 0 ? `max ${cfg.maxIterations} iterations` : "no iteration cap"}${cfg.timeLimitHours ? ` · ${cfg.timeLimitHours}h` : ""}${cfg.tokenBudget ? ` · ${cfg.tokenBudget.toLocaleString()} tokens` : ""} · /loop stop. Every iteration must make ONE real, inspectable change — cosmetic churn is the doorknob failure.` +
        (cfg.minimumIterationIntervalMs ? ` · cadence ≥ ${Math.ceil(cfg.minimumIterationIntervalMs / 1_000)}s` : "") +
        (branchName ? `\nbranch mode: committing each iteration to ${branchName}` : "")
      : `Loop started: ${displaySlice(cfg.target, 60)}\nBaseline: ${cfg.deferBaseline ? "deferred — the first real measurement seeds it" : (baseline ?? "(forced without a number — first turn must produce one)")} · direction ${cfg.direction} · window ${cfg.plateauWindow} · ${cfg.maxIterations > 0 ? `max ${cfg.maxIterations}` : "no iteration cap"}` +
        (cfg.minimumIterationIntervalMs ? ` · cadence ≥ ${Math.ceil(cfg.minimumIterationIntervalMs / 1_000)}s` : "") +
        (branchName ? `\nbranch mode: committing improvements to ${branchName}` : ""),
    "info",
  );
  scheduleLoopTickUrgent(ctx);
  return true;
}

/** One operator-requested review, not a recurring loop or an unblocking verdict. */
function recheckProjectBlockers(ctx: ExtensionContext): void {
  const api = flags.extensionApi;
  if (!api) { ctx.ui.notify("GLLA cannot dispatch a review from this session; saved work remains held.", "warning"); return; }
  const loop = state.loop;
  if (!loop?.builder || !loop.builder.requirements.some(r => r.status === "blocked")) {
    ctx.ui.notify("No recorded project blockers to recheck. /loop status shows saved work.", "info"); return;
  }
  if (supervisorPaused(state)) {
    ctx.ui.notify("Supervisor is paused. Resume supervision before requesting a blocker recheck.", "warning"); return;
  }
  if (!ctx.isIdle() || ctx.hasPendingMessages()) {
    ctx.ui.notify("A turn is running or queued. Let it finish before /loop recheck; no duplicate review was queued.", "info"); return;
  }
  const content = ["[PROJECT BLOCKER RECHECK — ONE OPERATOR-REQUESTED REVIEW]",
    "This saved project is unfinished. A null goal is normal: loop.builder holds this project contract. Read the last state record, not the last arbitrary journal event. Do not infer completion or absence of work from an empty conversation or a green unrelated suite.",
    "Inspect the saved blockers against the current project. Ordinary implementation failures, missing evidence and unrun checks are repair work: use block_project_requirement with kind=work, id, reason and a concrete nextAction. Then plan the repair increment and continue building/refining if the loop is active.",
    "Keep genuine external dependencies blocked and explain the actor, specific next step, expected result and why you cannot proceed. Do not invent operator requirements or silently weaken the adopted acceptance criteria.",
    "This review leaves the saved hold intact until a journaled reclassification. It cannot override a user/supervisor pause, a budget stop or a branch guard. If the loop remains held, report the precise remaining dependency and stop; do not repeatedly request rechecks.",
    `<builder_state>\n${respecBuilderContext(loop.builder)}\n</builder_state>`,
    `Saved loop: active=${loop.active}; hold=${sanitizeDisplayText(loop.stopReason ?? "none")}`].join("\n\n");
  try {
    api.sendMessage({ customType: GOAL_EVENT_ENTRY, content, display: false }, { triggerTurn: true, deliverAs: "followUp" });
    appendLedger(ctx.cwd, "respec_blocker_recheck_requested", { projectId: loop.builder.projectId, cycle: loop.builder.cycle, requirementIds: loop.builder.requirements.filter(r => r.status === "blocked").map(r => r.id) });
    ctx.ui.notify("Rechecking saved project blockers once. Repair work can continue after reclassification; genuine dependencies remain held.", "info");
  } catch (error) {
    ctx.ui.notify(`Blocker recheck could not be sent; saved work remains held. Retry /loop recheck. ${sanitizeDisplayText(String(error))}`, "warning");
  }
}

/** Commit an operator hold/end before stopping timers, cancelling the
 * verifier or letting a different objective acquire the loop slot. */
function commitOperatorLoopEnd(ctx: ExtensionContext, stopReason: string, verb: string): boolean {
  const loop = state.loop;
  if (!loop) return false;
  const recovery = state.mainModelRecovery;
  const ownsRecovery = recovery?.kind === "loop";
  state.loop = { ...loop, active: false, stopReason };
  if (ownsRecovery) state.mainModelRecovery = undefined;
  if (!persistState(ctx)) {
    state.loop = loop;
    state.mainModelRecovery = recovery;
    ctx.ui.notify(`Loop ${verb} could not be saved. The previous state still applies. Fix .pi-glla storage and retry /loop ${verb}.`, "warning");
    return false;
  }
  if (loop.builder) cancelRespecBuilderAudit(ctx.cwd, loop.startedAt);
  clearLoopTimer();
  clearToolActivityState();
  if (ownsRecovery) {
    clearMainModelRecoveryTimer();
    flags.mainModelAbortForRecovery = false;
    flags.continuationDispatchStoodDown = false;
  }
  return true;
}

async function cmdLoop(args: string, ctx: ExtensionContext): Promise<void> {
  const parts = args.trim().split(/\s+/);
  const sub = (parts[0] ?? "").toLowerCase();
  const rest = args.trim().slice(sub.length).trim();
  // Status and blocker inspection remain available on a stale handle. Every
  // other route can mutate or dispatch work, so reject it before any state,
  // recovery, or drafting side effect.
  if (!["status", "blockers"].includes(sub) && warnIfStaleAtEntry(ctx, `/loop${sub ? ` ${sub}` : ""}`)) return;
  if (sub === "blockers") {
    ctx.ui.notify(state.loop?.builder ? respecBlockerDetails(state.loop.builder) : "No saved project. /loop status shows loop or recovery state.", "info");
    return;
  }
  if (sub === "recheck") {
    releaseInitialSessionLoadBarrier();
    releaseLoadHoldDurably(state, ctx, "loop-recheck");
    recheckProjectBlockers(ctx); return;
  }
  if (!sub || sub === "resume") {
    releaseInitialSessionLoadBarrier();
    // v0.38.96 (field 2026-09-23): same release the held-loop path does
    // below, but at entry — the recovery branches return before it, and a
    // manual-resume probe fired under a load hold dies silently on the
    // supervisorPaused gate (hold consumed, loop still held, nothing armed).
    releaseLoadHoldDurably(state, ctx, "loop-resume");
    if (state.mainModelRecovery?.manualResumeRequired && state.mainModelRecovery.kind === "loop") {
      manuallyResumeMainModelRecovery(ctx);
      return;
    }
    if ((state.mainModelRecovery?.retryAt || state.mainModelRecovery?.pendingModelSwitch) && state.mainModelRecovery.kind === "loop") {
      clearMainModelRecoveryTimer();
      flags.continuationDispatchStoodDown = false;
      ctx.ui.notify("Retrying the saved main-model recovery now — one provider probe, then the configured fallback models if needed.", "info");
      void probeMainModelRecovery(ctx);
      return;
    }
    // v0.39.35 (field 2026-10-15, junk-runner): a parked loop whose saved
    // recovery lost its timer (a restart drops in-memory timers; the retry
    // then sits held on unrestored context) and carries no manual flag is
    // stranded — the widget still promises "/loop resume retries the
    // recovery" but every resume verb shrugged. An explicit resume re-arms
    // the probe exactly like the armed-timer branch above; the probe itself
    // stays gated (supervisor pause, load hold, episode currency).
    if (state.mainModelRecovery?.kind === "loop"
      && ((state.mainModelRecovery.attempts ?? 0) > 0 || !!state.mainModelRecovery.firstFailureAt)
      && state.loop) {
      clearMainModelRecoveryTimer();
      flags.continuationDispatchStoodDown = false;
      ctx.ui.notify("Retrying the saved main-model recovery now — one provider probe, then the configured fallback models if needed.", "info");
      void probeMainModelRecovery(ctx);
      return;
    }
    // /loop with no args (or /loop resume, v0.28.22) → resume a held loop
    // if one is waiting; otherwise draft the loop config (metric design is
    // the whole game for a long-running loop; never start one blind).
    if (isLoopActive()) {
      if (state.loop?.backgroundWait) {
        reconcileBackgroundWait(ctx);
        ctx.ui.notify(`${buildWorkLifecycleSummary({ ...state, goal: null })} — the dependency checkpoint is retained; /loop status shows its exact run ids.`, "info");
        return;
      }
      if (flags.continuationDispatchStoodDown) {
        releaseContinuationDispatchStandDown();
        releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
        scheduleLoopTickUrgent(ctx);
        ctx.ui.notify("Loop dispatch stand-down cleared — retrying one continuation explicitly.", "info");
      } else {
        ctx.ui.notify("A loop is already active — /loop status to inspect, /loop stop to end it.", "info");
      }
      return;
    }
    const stored = state.loop;
    if (stored && isHeldLoopResumable(stored)) {
      if (stored.builder && stored.builder.requirements.some(r => r.status === "blocked") && !stored.builder.requirements.some(r => r.status === "open")) {
        if (stored.stopReason?.startsWith("blocked project requirements:")) recheckProjectBlockers(ctx);
        else ctx.ui.notify(`Project stays held: every unfinished requirement is blocked.\n${respecBlockerActions(stored.builder)}`, "warning");
        return;
      }
      // Branch-mode stop returns HEAD to originalBranch. Refuse a resume from
      // there rather than letting the next tick commit loop work to the
      // user's branch; the user can explicitly check out the recorded
      // scratch branch after preserving any intervening work.
      if (stored.branchName) {
        const currentBranch = await runGit(ctx, ["rev-parse", "--abbrev-ref", "HEAD"]);
        if (!currentBranch.ok || currentBranch.stdout !== stored.branchName) {
          appendLedger(ctx.cwd, "loop_resume_blocked_wrong_branch", {
            expected: stored.branchName,
            actual: currentBranch.ok ? currentBranch.stdout : "unknown",
          });
          ctx.ui.notify(`Loop resume refused: branch mode requires HEAD on ${stored.branchName}, but the current branch is ${currentBranch.ok ? currentBranch.stdout : "unknown"}. Check out the scratch branch explicitly, then run /loop resume.`, "warning");
          return;
        }
      }
      // v0.28.14: one-active-thing — a held loop must not resume over an
      // active goal/list-item (this was the last unguarded stacking path).
      if (state.goal && state.goal.status === "active") {
        ctx.ui.notify(`A goal is active — the held loop stays held. ${activeGoalSurfaceCommand("pause")} or ${activeGoalSurfaceCommand("cancel")} it first, then /loop resume.`, "warning");
        return;
      }
      // An explicit resume starts a fresh activity era as well as a fresh
      // continuation window; tool callbacks from the held run are not live.
      clearToolActivityState();
      // An explicit resume re-arms the counters: fresh stall window,
      // cleared dead-turn/stuck streaks, reprieves restored — the user
      // saying "push again" wins over the ladder's memory (v0.29.19).
      // Time and token bounds are per supervised run window: resuming a
      // bound-stopped loop preserves its iteration/history/best but starts a
      // fresh elapsed-time window or token budget instead of stopping again
      // on the same bound.
      const resetTimeWindow = stored.stopReason?.startsWith("time bound reached") ?? false;
      const resetTokenBudget = stored.stopReason?.startsWith("token budget exhausted") ?? false;
      const resumedAt = nowIso();
      state.loop = {
        ...stored,
        ...(stored.builder?.audit && stored.stopReason?.startsWith("audit infrastructure:") && !stored.builder.audit.infrastructureRetry ? { builder: { ...stored.builder, audit: { ...stored.builder.audit, infrastructureRetry: nextInfrastructureRetry(stored.builder.audit.attemptId, "provider", Date.now()) } } } : {}),
        active: true,
        stopReason: undefined,
        completionSummary: undefined,
        consecutiveErrors: 0,
        consecutiveStuck: 0,
        lastStuckReason: undefined,
        stallCount: 0,
        auditPlateauReprieves: 0,
        ...(resetTimeWindow ? { startedAt: resumedAt } : {}),
        ...(resetTokenBudget ? { tokensUsed: 0 } : {}),
        ...(stored.builder && stored.stopReason?.startsWith("max iterations reached") ? { maxIterations: stored.iteration + stored.maxIterations } : {}),
      };
      if (!persistState(ctx)) { state.loop = stored; return; }
      // An explicit resume grants the zero-stream watchdog a fresh budget
      // for this loop: the operator saying "push again" wins over the
      // exhausted streak (same precedent as the stall-window reset above).
      resetZombieRetryStreak(ctx.cwd, "loop");
      if (resetTimeWindow || resetTokenBudget) {
        appendLedger(ctx.cwd, "loop_bound_window_reset", {
          timeWindow: resetTimeWindow,
          tokenBudget: resetTokenBudget,
          iteration: stored.iteration,
        });
      }
      // v0.35.23 (note.md Next #2): an explicit resume is exactly the
      // decision a load hold waits for — release it or the tick below
      // would be frozen.
      releaseLoadHoldDurably(state, ctx, "loop-resume");
      releaseContinuationDispatchStandDown();
      releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
      scheduleLoopTickUrgent(ctx);
      const boundResetNote = resetTimeWindow
        ? " · fresh time window"
        : resetTokenBudget
          ? " · fresh token budget"
          : "";
      ctx.ui.notify(
        `Loop resumed: iteration ${stored.iteration}/${stored.maxIterations > 0 ? stored.maxIterations : "∞"} · best ${stored.bestValue ?? "n/a"}${boundResetNote} — ${displaySlice(stored.target, 60)}`,
        "info",
      );
      return;
    }
    if (sub === "resume") {
      ctx.ui.notify("No held loop to resume. /loop to draft one, or /loop start \"<target>\" for an infinite metricless loop.", "info");
      return;
    }
    await startDrafting(ctx, "loop");
    return;
  }

  if (sub === "status") {
    const loop = state.loop;
    if (!loop) {
      if (state.mainModelRecovery?.kind === "loop") {
        ctx.ui.notify(formatLoopRecoveryStatus(ctx), "info");
        return;
      }
      ctx.ui.notify("No loop. /loop to draft one, /loop start \"<target>\" for an infinite metricless loop, or add measure=\"<cmd>\" direction=min|max for a metric loop [window=5] [max=50] [time=<hours>] [tokens=<budget>] [cadence=<seconds>]", "info");
      return;
    }
    const lines = [
      `Loop: ${loopWorkView(loop, state).lifecycle === "waiting" ? "waiting" : loop.active ? "active" : isLifecycleHeldLoopReason(loop.stopReason) ? "held" : "stopped"} — ${displaySlice(loop.target, 80)}`,
      buildWorkLifecycleSummary({ ...state, goal: null }),
      `Metric: ${loop.measureCmd ? `${sanitizeDisplayText(loop.measureCmd)} (${loop.direction})` : "none — metricless spec loop (no plateau)"}`,
      ...(loop.infrastructureRetry ? [`Infrastructure ${loop.infrastructureRetryKind}: ${loop.infrastructureRetry.failureClass}${loop.infrastructureRetry.diagnostic ? ` — ${safeDiagnostic(loop.infrastructureRetry.diagnostic)}` : ""} · failures ${loop.infrastructureRetry.failures} · retry ${new Date(loop.infrastructureRetry.nextRetryAt).toISOString()} (not a live worker)`] : []),
      `Iteration ${loop.iteration}/${loop.maxIterations > 0 ? loop.maxIterations : "∞"} · best ${loop.bestValue ?? "n/a"} · last ${loop.lastValue ?? "n/a"} · stall ${loop.stallCount}/${loop.plateauWindow}`,
    ];
    if (loop.backgroundWait) {
      lines.push(`Background checkpoint: ${sanitizeDisplayText(loop.backgroundWait.reason)}`);
      for (const dependency of loop.backgroundWait.dependencies) lines.push(`Dependency ${sanitizeDisplayText(dependency.runId)}: ${dependency.outcome}${dependency.asyncDir ? ` · artifact ${sanitizeDisplayText(dependency.asyncDir)}` : ""}`);
    }
    const bounds: string[] = [];
    if (loop.builder) {
      const coverage = respecCoverage(loop.builder);
      lines.push(`Project: ${loop.builder.phase} · increment ${loop.builder.cycle} · verified ${coverage.verified}/${coverage.total} · remaining ${coverage.remaining} · blocked ${coverage.blocked}`);
      if (loop.active && loop.builder.phase === "auditing") lines.push(respecAuditStatus(loop.builder, Date.now(), respecAuditLiveScope(ctx.cwd, loop.startedAt)));
      if (!loop.builder.requirements.length) lines.push("Requirements: intended scope is still being drafted.");
      for (const requirement of loop.builder.requirements) {
        lines.push(`${sanitizeDisplayText(requirement.id)} [${requirement.status}]: ${sanitizeDisplayText(requirement.text)}`);
        lines.push(`  Done when: ${sanitizeDisplayText(requirement.acceptance)}`);
        if (requirement.blockedReason) lines.push(`  Blocker: ${sanitizeDisplayText(requirement.blockedReason)}`);
        if (requirement.evidence) lines.push(`  Evidence: ${sanitizeDisplayText(requirement.evidence.attemptId)} · ${sanitizeDisplayText(requirement.evidence.model)} · ${sanitizeDisplayText(requirement.evidence.report)}`);
      }
    }
    if (loop.timeLimitHours !== undefined) bounds.push(`time ≤ ${loop.timeLimitHours}h`);
    if (loop.tokenBudget !== undefined) bounds.push(`tokens ${(loop.tokensUsed ?? 0).toLocaleString()}/${loop.tokenBudget.toLocaleString()}`);
    if (bounds.length) lines.push(`Bounds: ${bounds.join(" · ")}`);
    if (loop.minimumIterationIntervalMs !== undefined) {
      const lastCompleted = loop.lastIterationCompletedAt ? Date.parse(loop.lastIterationCompletedAt) : Number.NaN;
      const nextDelay = Number.isFinite(lastCompleted) ? Math.max(0, lastCompleted + loop.minimumIterationIntervalMs - Date.now()) : 0;
      lines.push(`Cadence: ≥ ${Math.ceil(loop.minimumIterationIntervalMs / 1_000)}s between iterations${nextDelay > 0 ? ` · next in ${Math.ceil(nextDelay / 1_000)}s` : " · ready"}`);
    }
    if (loop.refinements?.length) lines.push(`Spec refined ${loop.refinements.length}× (latest: iteration ${loop.refinements[loop.refinements.length - 1]!.iteration})`);
    if (loop.stopReason) lines.push(`${isLifecycleHeldLoopReason(loop.stopReason) ? "Held" : "Stopped"}: ${sanitizeDisplayText(loop.stopReason)}`);
    if (isHeldLoopResumable(loop)) lines.push("Resume: /loop resume continues the saved loop; /loop stop drops it.");
    if (!loop.active && loop.completionSummary) {
      // User-facing status is a change story, not a gate/test transcript.
      // The durable loop.completionSummary remains available in the archive
      // and auditor inputs; only the displayed projection is compact.
      lines.push(`Summary:\n${loop.builder ? loop.completionSummary : compactLoopCompletionSummary(loop)}`);
    }
    if (state.mainModelRecovery?.kind === "loop") lines.push(...formatLoopRecoveryStatusLines(ctx));
    const tail = loop.history.slice(-5);
    if (tail.length > 0) {
      lines.push("Recent: " + tail.map((h) => `${h.value ?? "ERR"}${h.improved ? "↑" : ""}`).join(" "));
    }
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }

  if (sub === "start") {
    let cfg;
    if (!rest) {
      const inference = inferStartFromSession(ctx.sessionManager);
      if (inference.kind !== "clear") {
        ctx.ui.notify(
          `/${sub} could not safely choose a loop target: ${loopStartInferenceDescription(inference)} Falling back to the normal loop drafting flow; metric design and its Confirm gate remain required.`,
          "warning",
        );
        await startDrafting(ctx, "loop", loopStartInferenceSeed(inference));
        return;
      }
      // Bare-start inference carries only the target. Metric commands,
      // direction, bounds, and branch mode remain explicit command arguments;
      // this keeps a stale conversation from silently changing loop policy.
      ctx.ui.notify(
        `${loopStartInferenceDescription(inference)} /loop start is explicit consent; starting the inferred target in the existing metricless form. Add measure=\"<cmd>\" direction=min|max when a numeric metric is intended.`,
        "info",
      );
      cfg = {
        target: inference.objective,
        measureCmd: "",
        direction: undefined,
        plateauWindow: LOOP_DEFAULTS.plateauWindow,
        maxIterations: 0,
        branch: false,
        force: false,
      } satisfies LoopConfig;
    } else {
      try {
        cfg = parseLoopStartArgs(rest);
      } catch (err) {
        ctx.ui.notify(
          `/loop start: ${err instanceof Error ? err.message : String(err)}\n(Non-numeric goal — research, docs, features? Use /goal: the auditor verifies semantically. /loop only believes a number. Or /loop with no args to draft.)`,
          "warning",
        );
        return;
      }
    }
    await startLoopFromConfig(ctx, cfg);
    return;
  }

  // v0.28.14: /loop cancel is a first-class alias — users reached for
  // /goal cancel to kill loops because "cancel" is the verb they know.
  if (sub === "refine" || sub === "polish") {
    // v0.33.2: the operator's respec verb. The refine flow stays
    // agent-proposed + user-confirmed (propose_loop_refine) — this command
    // queues the operator's suggestion into the next iteration's prompt.
    // ("polish" accepted as an alias: the widget footer advertised it
    // before the command existed — now it does.)
    // Field 2026-09-16 (loop sweep): a resumable-held loop is refinable —
    // the hint rides the next iteration whenever it resumes. A dead loop
    // (user stop/finish/maxed) stays refused with the honest fresh-start
    // path; queuing onto it would promise a prompt that never comes.
    const stored = state.loop;
    if (!stored) {
      ctx.ui.notify("No active loop to refine — /loop start first.", "warning");
      return;
    }
    if (!stored.active && !RESUMABLE_STOP(stored.stopReason)) {
      // A broken measure is fixed from the agent side, not by restarting:
      // point there instead of at a fresh start.
      if (stored.stopReason?.startsWith("measure command broken —")) {
        ctx.ui.notify("That loop stopped on a broken measure — the hint was not queued. Have the agent repair it via propose_loop_refine (it test-runs the new measure), then /loop resume.", "warning");
        return;
      }
      ctx.ui.notify(`That loop ended (${stored.stopReason ?? "stopped"}) — the hint was not queued. /loop start begins a fresh run.`, "warning");
      return;
    }
    const hint = rest.trim();
    if (!hint) {
      ctx.ui.notify("Usage: /loop refine <what the spec should capture better> — the suggestion rides the next iteration's prompt; the agent proposes via propose_loop_refine and you confirm.", "info");
      return;
    }
    state.loop!.refineHint = hint.slice(0, 300);
    persistState(ctx);
    appendLedger(ctx.cwd, "loop_refine_hint", { iteration: state.loop!.iteration, hint: state.loop!.refineHint });
    if (!stored.active) {
      // Refine-and-resume (owner choice): the hint is queued first, then
      // the byte-identical resume path runs — wrong-branch and active-goal
      // guards keep their voices and the loop stays held when they fire.
      ctx.ui.notify("Refine hint queued — it rides the next iteration's prompt. Resuming the held loop now.", "info");
      return cmdLoop("resume", ctx);
    }
    ctx.ui.notify("Refine hint queued — it rides the next iteration's prompt.", "info");
    return;
  }

  if (sub === "stop" || sub === "cancel") {
    if (!state.loop) {
      ctx.ui.notify("No loop to stop.", "info");
      return;
    }
    // Replace even a held reason, only if the operator stop can be saved.
    if (!commitOperatorLoopEnd(ctx, `stopped by user (/loop ${sub})`, sub)) return;
    const stopGeneration = flags.sessionGeneration;
    if (await finishLoopGit(ctx, state.loop)) {
      announceQueuedListAfterLoopEnd(ctx);
      return;
    }
    const afterFinish = freshCtxForGeneration(stopGeneration);
    if (!afterFinish) return;
    ctx = afterFinish;
    appendLedger(ctx.cwd, "loop_stopped", { reason: "user", iterations: state.loop.iteration, best: state.loop.bestValue });
    const recap = compactLoopCompletionSummary({ ...state.loop, historyLength: state.loop.history.length });
    ctx.ui.notify(
      `Loop stopped after ${state.loop.iteration} iterations. Best: ${state.loop.bestValue ?? "n/a"}.\nRecap: ${recap}`,
      "info",
    );
    notifyExternal(ctx, `Loop stopped by user after ${state.loop.iteration} iterations (best: ${state.loop.bestValue ?? "n/a"}). Recap: ${recap}`);
    announceQueuedListAfterLoopEnd(ctx);
    return;
  }

  // v0.38.27 (ported from Bjynt's PR #46): soft-hold, parallel to /goal
  // pause and /glla pause. The loop stops firing iterations but stays in
  // a resumable held state — NO finishLoopGit, NO hard-stop ledger, NO
  // list-queue advance. /loop resume picks it up via RESUMABLE_STOP with
  // iteration, best value, and history preserved verbatim.
  if (sub === "pause") {
    if (!state.loop) {
      ctx.ui.notify("No loop to pause.", "info");
      return;
    }
    if (!state.loop.active) {
      ctx.ui.notify(`Loop is not active (${state.loop.stopReason ?? "held"}). Use /loop resume to continue, or /loop status to inspect.`, "info");
      return;
    }
    if (!commitOperatorLoopEnd(ctx, "paused by user (/loop pause)", sub)) return;
    appendLedger(ctx.cwd, "loop_paused", { reason: "user", iterations: state.loop.iteration, best: state.loop.bestValue });
    ctx.ui.notify(
      `Loop paused after ${state.loop.iteration} iterations. Best: ${state.loop.bestValue ?? "n/a"}.\nUse /loop resume to continue.`,
      "info",
    );
    notifyExternal(ctx, `Loop paused by user after ${state.loop.iteration} iterations (best: ${state.loop.bestValue ?? "n/a"}). /loop resume to continue.`);
    return;
  }

  // v0.25.1: a CLEAN end — "completed: <reason>", distinct from
  // stuck/plateau/stopped-by-user. Additive: /loop stop is untouched.
  if (sub === "finish") {
    if (state.loop?.builder && state.loop.builder.phase !== "complete") {
      ctx.ui.notify("Project requirements are not independently verified. /loop stop ends work without calling the project complete; /loop status shows what remains.", "warning");
      return;
    }
    if (!state.loop) {
      ctx.ui.notify("No loop to finish.", "info");
      return;
    }
    const reason = loopFinishStopReason(rest);
    if (!commitOperatorLoopEnd(ctx, reason, sub)) return;
    const finishGeneration = flags.sessionGeneration;
    if (await finishLoopGit(ctx, state.loop)) {
      announceQueuedListAfterLoopEnd(ctx);
      return;
    }
    const afterFinish = freshCtxForGeneration(finishGeneration);
    if (!afterFinish) return;
    ctx = afterFinish;
    appendLedger(ctx.cwd, "loop_stopped", { reason, iterations: state.loop.iteration, best: state.loop.bestValue });
    const recap = compactLoopCompletionSummary({ ...state.loop, historyLength: state.loop.history.length });
    ctx.ui.notify(
      `Loop finished (${reason}) after ${state.loop.iteration} iterations. Best: ${state.loop.bestValue ?? "n/a"}.\nRecap: ${recap}`,
      "info",
    );
    notifyExternal(ctx, `Loop finished: ${reason}. Recap: ${recap}`);
    announceQueuedListAfterLoopEnd(ctx);
    return;
  }

  if (sub === "audit") {
    // v0.29.0: the project-audit loop (user design: "the looper running
    // audits to see where to progress and what to fix — the thing that
    // fires at the end of goals and lists"). Unlike respec this is a
    // METRIC loop: the orchestrator counts CLOSED findings every iteration,
    // direction=max (v0.29.14 — open-count/min punished discovery), and the
    // plateau stop is the termination — no fixes landing for the window =
    // the well is dry. User typed the command = the act (same auto-start
    // rule as respec).
    // v0.35.0: activation below asks before replacing any live objective.
    // v0.31.1: a paused/active one-shot audit goal + this loop = two stacked
    // audit initiatives (junk-runner 2026-07-31: the held one-shot read as
    // "stalled" for 8h while the loop did all the work — the agent conflated
    // them and proposed completing the goal for the loop's work). Warn, name
    // the supersession, don't block — the user's agency, the user's call.
    if (state.goal && state.goal.objective.includes(GOAL_AUDIT_ONESHOT_MARKER)) {
      appendLedger(ctx.cwd, "audit_stack_warn", { have: "goal", starting: "loop", goalStatus: state.goal.status });
      ctx.ui.notify(
        `Heads up: a ${state.goal.status} one-shot audit goal exists in this session — the audit loop SUPERSEDES it (one pass + fixes IS the loop's job). ${activeGoalSurfaceCommand("cancel")} clears it; one audit initiative per session.`,
        "warning",
      );
    }
    await startLoopFromConfig(ctx, {
      target: auditTarget(ctx.cwd),
      measureCmd: auditMeasureCmd(ctx.cwd),
      direction: "max",
      plateauWindow: LOOP_DEFAULTS.plateauWindow,
      maxIterations: 0,
      branch: false,
      force: false,
      // v0.29.10: the audit loop's metric is CREATED by iteration 1 —
      // seeding best from the pre-discovery 0 stalls every iteration and
      // plateau-stops mid-work at the window. Defer the baseline.
      deferBaseline: true,
      kind: "audit",
    });
    return;
  }

  if (sub === "respec") {
    // The rest is operator intent, not a discarded pseudo-option string.
    // Draft requirements from this direction plus the current project/spec.
    const intent = rest || "Develop this project toward the intended capabilities in its instructions, spec and recent operator discussion.";
    const specs = resolveSpecFiles(ctx.cwd);
    let selectedSpec = specs[0] ?? path.join(ctx.cwd, RESPEC_SPEC_CANDIDATES[0]!);
    if (specs.length > 1) {
      const choice = await ctx.ui.select("Both SPEC.md and spec.md exist — which is the project spec?", specs.map(file => path.basename(file)));
      const selected = specs.find(file => path.basename(file) === choice);
      if (!selected) { ctx.ui.notify("Respec cancelled; no project started.", "info"); return; }
      selectedSpec = selected;
    }
    await startLoopFromConfig(ctx, {
      target: `Build the intended project: ${intent}`,
      builder: createRespecBuilder(intent),
      measureCmd: "", plateauWindow: LOOP_DEFAULTS.plateauWindow,
      maxIterations: 0, branch: false, force: false,
      specFile: selectedSpec,
    });
    return;
  }

  // v0.35.33: /loop plan [target] — the extended draft for a loop config:
  // deep research + multi-round metric design, same propose_loop_draft Confirm.
  // Explicit sub BEFORE the natural-language fallthrough (otherwise "plan"
  // would become a loop TARGET).
  if (sub === "plan") {
    if (isLoopActive()) {
      ctx.ui.notify("A loop is already active — /loop status to inspect, /loop stop to end it.", "info");
      return;
    }
    await startDrafting(ctx, "loop", rest || undefined, "plan");
    return;
  }

  // Anything else is a natural-language target (v0.22.4): draft it — the
  // metric is the whole game for a loop, and /loop start with full params
  // is the skip-drafting path. Previously this fell through to a usage
  // line, so "/loop make the tests faster" did nothing useful.
  if (isLoopActive()) {
    ctx.ui.notify("A loop is already active — /loop status to inspect, /loop stop to end it.", "info");
    return;
  }
  await startDrafting(ctx, "loop", args.trim());
}

// =================================================================
// Tools exposed to the agent
// =================================================================

const STALE_TOOL_CONTEXT_MESSAGE =
  "This tool call crossed a session replacement before it could run. No stale context was used; wait for a fresh session_start and retry.";


/* ------------------------------------------------------------------ */
/* Registration surface.                                               */
/* ------------------------------------------------------------------ */

export function loopTimerPending(): boolean {
  return loopTimer !== null;
}

export { cmdLoop, finishLoopGit, isLoopActive, clearLoopTimer, scheduleLoopTick, runLoopTick, startLoopFromConfig, STALE_TOOL_CONTEXT_MESSAGE };

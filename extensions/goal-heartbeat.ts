// ============================================================================
// goal-heartbeat.ts — decomposition step 4 (v0.34.112)
// ============================================================================
// The heartbeat/watchdog cluster extracted from extensions/loops/goal.ts:
//   - subagent-hang watchdog machinery (v0.34.85 + v0.34.102 + v0.34.105)
//   - heartbeatTick() — the orphan/stale/latch/refire/wedge watchdog
//   - startHeartbeat() — the production event-first/adaptive fallback driver
//   - the 5 test-only heartbeat hooks
//
// Positioning invariants (docs/GLLA-POSITIONING-AND-DECOMPOSITION-2026-08-08.md):
//   - ZERO behavior change: moved function bodies are byte-identical except
//     mechanical `flags.X` accessor re-spellings for goal.ts-owned lets.
//   - One-way imports: this module NEVER imports from extensions/loops/goal.ts.
//   - Module-level flags stay owned by goal.ts (single mutable state object),
//     observed here through the HeartbeatFlags accessor (mirror-lets pattern,
//     same as goal-loop.ts's LoopFlags / goal-recovery.ts's RecoveryFlags).
//   - Ledger event names unchanged (heartbeat_refire, pending_latch_stuck,
//     wedge_alert, zombie_run_suspected, continuation_unanswered,
//     stranded_audit_recovered, subagent_hang_detected, ...).
// ============================================================================

import { reconcileBackgroundWait } from "./background-wait-runtime.js";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { state, replaceState, persistStateLine } from "./goal-state.js";
import {
  DEFAULT_STALL_ESCALATION_REFIRES,
  appendLedger,
  nowIso,
  resolveEffectiveAggressiveSettings,
  supervisorPaused,
  type Goal,
} from "./goal-loop-core.js";
import { loadSettings } from "./goal-settings.js";
import { decisionAutoSelectDue as decisionAutoSelectDueNow, resolveDecisionAutoSelectMinutes } from "./decision-auto-select.js";
import { isCompactionInFlightSince, classifyMainModelFailure, isEagerRetryFailure, type MainModelFailureKind } from "./main-model-recovery.js";
import {
  HEARTBEAT_STALL_MS,
  PENDING_LATCH_STUCK_MS,
  WEDGE_ALERT_DEFAULT_MINUTES,
  shouldFirePendingLatchWatchdog,
  shouldHeartbeatRefire,
  shouldWedgeAlert,
} from "./goal-loop-backoff.js";
import { isLoopActive, loopTimerPending, scheduleLoopTick } from "./goal-loop.js";
import { auditorWorkerLiveForAttempt } from "./goal-loop-auditor-process.js";
import { respecBuilderAuditInFlight } from "./respec-builder-runtime.js";
import { mainModelRecoveryActive, markCompletionAuditRecoveryPending, probeMainModelRecovery } from "./goal-recovery.js";
import type { ContinuationDispatch } from "./goal-loop-dispatch.js";
import type { AgentPhase, AgentStatus } from "./goal-agents-panel.js";
import { blockedByLabel } from "./goal-agents-panel.js";
import { ContinuousSupervisor, SUPERVISION_MAX_POLL_MS, type SupervisionSignal } from "./continuous-supervision.js";

/** goal.ts-owned module lets the heartbeat reads/writes through this accessor.
 * Getters/setters are wired by goal.ts at factory time (mirror-lets pattern). */
export interface HeartbeatFlags {
  get zombieStoodDown(): boolean;
  set zombieStoodDown(v: boolean);
  get initialSessionLoadPending(): boolean;
  get sessionGeneration(): number;
  get lastCtx(): ExtensionContext | null;
  get extensionApi(): unknown;
  get extensionApiStale(): boolean;
  set extensionApiStale(v: boolean);
  get completionAuditInFlight(): boolean;
  get completionAuditRecoveryArmed(): boolean;
  get lastActivityAt(): number;
  get staleTerminalDone(): boolean;
  set staleTerminalDone(v: boolean);
  get sessionHandoffPending(): boolean;
  set sessionHandoffPending(v: boolean);
  get compactionGraceUntil(): number;
  get compactionInFlightSince(): number | null;
  get continuationDispatchStoodDown(): boolean;
  get pendingContinuationDispatch(): ContinuationDispatch | null;
  get postCompactResumeOwed(): boolean;
  set postCompactResumeOwed(v: boolean);
  get postCompactResyncPending(): boolean;
  set postCompactResyncPending(v: boolean);
  get abortedStandDown(): boolean;
  get continuationTimer(): NodeJS.Timeout | null;
  get continuationStartTimer(): NodeJS.Timeout | null;
  get lastStreamActivityAt(): number;
  get lastContinuationSentAt(): number;
  get lastRealActivityAt(): number;
  get consecutiveStalls(): number;
  set consecutiveStalls(v: number);
  get heartbeatNudges(): number;
  get inFlightToolCalls(): ReadonlyMap<string, { name: string; arg?: string; at: number }>;
  get contextStarvedStreak(): number;
  get lastContextStarvedAt(): number;
  get heartbeatTimer(): NodeJS.Timeout | null;
  set heartbeatTimer(v: NodeJS.Timeout | null);
  get heartbeatStaleStreak(): number;
  set heartbeatStaleStreak(v: number);
}

/** goal.ts functions the heartbeat calls, injected as mirror-lets. */
export interface HeartbeatDeps {
  absorbStaleIfSuperseded(ctx: ExtensionContext): boolean;
  goStaleTerminal(ctx: ExtensionContext, where: string): void;
  probeExtensionApiStaleRaw(): boolean;
  tryAbsorbHostSuccessor(ctx: ExtensionContext, via: string): boolean;
  rememberCtx(ctx: ExtensionContext): void;
  freshCtx(): ExtensionContext | null;
  activeGoalSurfaceCommand(command: string): string;
  notifyExternal(ctx: ExtensionContext, message: string): void;
  // S9: boolean — the overdue backstop must prove its park-clear landed
  // before latching (goal.ts injects the real updateGoal, already boolean).
  updateGoal(patch: Partial<Goal>, ctx: ExtensionContext): boolean;
  /** Park durable completion debt without touching a retained stale context. */
  parkCompletionAuditRecovery(cwd: string, reason: string): boolean;
  /** Apply a durable verdict for an unowned claim, without launching a worker. */
  reconcileOrphanedCompletionAudit(ctx: ExtensionContext): boolean;
  isSupervising(): boolean;
  isActionableGoal(): boolean;
  scheduleContinuation(ctx: ExtensionContext, force?: boolean, delayMs?: number): void;
  noteActivity(real?: boolean): void;
  escalateStallNow(ctx: ExtensionContext, threshold: number): boolean;
  isContextStarvedRefused(): boolean;
  goalNoun(): string;
  continuationUnansweredMs: number;
  continuationUnansweredThrottleMs: number;
  /** Abort and durably park the owner of a confirmed zero-stream turn. */
  abortZombieRun(ctx: ExtensionContext, generation: number, goalId: string | undefined, lastStreamActivityAt: number): boolean;
  /** v0.39.x (the stuck-question clock): adopt the RECOMMENDED continue-work
   * option of a decision pause whose configured delay elapsed. Injected from
   * goal.ts (goal-commands owns the pause actions, so the adoption path lives
   * beside the picker — the heartbeat must stay acyclic). */
  adoptRecommendedDecision(ctx: ExtensionContext, minutes: number): Promise<"adopted" | "refused" | "stale">;
}

let flags: HeartbeatFlags;
const continuousSupervisor = new ContinuousSupervisor();
let heartbeatExecuting = false;
let absorbStaleIfSuperseded: HeartbeatDeps["absorbStaleIfSuperseded"];
let goStaleTerminal: HeartbeatDeps["goStaleTerminal"];
let probeExtensionApiStaleRaw: HeartbeatDeps["probeExtensionApiStaleRaw"];
let tryAbsorbHostSuccessor: HeartbeatDeps["tryAbsorbHostSuccessor"];
let rememberCtx: HeartbeatDeps["rememberCtx"];
let freshCtx: HeartbeatDeps["freshCtx"];
let activeGoalSurfaceCommand: HeartbeatDeps["activeGoalSurfaceCommand"];
let notifyExternal: HeartbeatDeps["notifyExternal"];
let updateGoal: HeartbeatDeps["updateGoal"];
let parkCompletionAuditRecovery: HeartbeatDeps["parkCompletionAuditRecovery"];
let reconcileOrphanedCompletionAudit: HeartbeatDeps["reconcileOrphanedCompletionAudit"];
let isSupervising: HeartbeatDeps["isSupervising"];
let isActionableGoal: HeartbeatDeps["isActionableGoal"];
let scheduleContinuation: HeartbeatDeps["scheduleContinuation"];
let noteActivity: HeartbeatDeps["noteActivity"];
let escalateStallNow: HeartbeatDeps["escalateStallNow"];
let isContextStarvedRefused: HeartbeatDeps["isContextStarvedRefused"];
let goalNoun: HeartbeatDeps["goalNoun"];
let continuationUnansweredMs: HeartbeatDeps["continuationUnansweredMs"];
let continuationUnansweredThrottleMs: HeartbeatDeps["continuationUnansweredThrottleMs"];
let abortZombieRun: HeartbeatDeps["abortZombieRun"];
let adoptRecommendedDecision: HeartbeatDeps["adoptRecommendedDecision"];

export function createGoalHeartbeat(flagsArg: HeartbeatFlags, d: HeartbeatDeps): void {
  flags = flagsArg;
  absorbStaleIfSuperseded = d.absorbStaleIfSuperseded;
  goStaleTerminal = d.goStaleTerminal;
  probeExtensionApiStaleRaw = d.probeExtensionApiStaleRaw;
  tryAbsorbHostSuccessor = d.tryAbsorbHostSuccessor;
  rememberCtx = d.rememberCtx;
  freshCtx = d.freshCtx;
  activeGoalSurfaceCommand = d.activeGoalSurfaceCommand;
  notifyExternal = d.notifyExternal;
  updateGoal = d.updateGoal;
  parkCompletionAuditRecovery = d.parkCompletionAuditRecovery;
  reconcileOrphanedCompletionAudit = d.reconcileOrphanedCompletionAudit;
  isSupervising = d.isSupervising;
  isActionableGoal = d.isActionableGoal;
  scheduleContinuation = d.scheduleContinuation;
  noteActivity = d.noteActivity;
  escalateStallNow = d.escalateStallNow;
  isContextStarvedRefused = d.isContextStarvedRefused;
  goalNoun = d.goalNoun;
  continuationUnansweredMs = d.continuationUnansweredMs;
  continuationUnansweredThrottleMs = d.continuationUnansweredThrottleMs;
  abortZombieRun = d.abortZombieRun;
  adoptRecommendedDecision = d.adoptRecommendedDecision;
}

// ----------------------------------------------------------------------------
// Heartbeat module state (moved from goal.ts — owned HERE, not by goal.ts)
// ----------------------------------------------------------------------------
let lastZombieAlertAt = 0;
let lastWedgeAlertAt = 0;
// A zero-stream warning is intentionally not an immediate abort: a long
// provider operation can be quiet briefly while its turn remains healthy.
// Once the bounded grace expires, the owner parks the goal and aborts the
// host turn exactly once. The key fences repeated heartbeat ticks and lets a
// later explicit resume start a fresh, independently bounded attempt.
let lastZombieAbortKey = "";
// Field 2026-09-22: the stand-down branch logged on EVERY heartbeat tick
// (219 zombie_run_stood_down_user_input in a day) while a wait was pending.
// Latch it per silent episode exactly like the abort key.
let lastZombieStandDownKey = "";
let zombieRunSilentMsOverride: number | null = null;
let zombieRunAbortGraceMsOverride: number | null = null;

const ZOMBIE_RUN_SILENT_MS = 20 * 60_000;
const ZOMBIE_RUN_ABORT_GRACE_MS = 10 * 60_000;
const ZOMBIE_RUN_ALERT_THROTTLE_MS = 10 * 60_000;

// v0.35.26 (issue #13): ONE shared name set for "the parent is legitimately
// stream-silent because it is blocked on a subagent call" — consumed by both
// the zombie stand-down and the wedge-alert hint so the two sites cannot
// drift apart again (that drift is exactly the bug). The legacy built-in
// names (Agent / get_subagent_result / steer_subagent) are joined by the
// pi-subagents extension's registrations: its foreground dispatch tool is
// named "subagent" and its blocking background wait is "subagent_wait"
// (field 2026-08-21: a healthy foreground child wrote Postgres records for
// 30 productive minutes while the parent was stream-silent on `subagent` —
// the watchdog aborted it at the grace boundary anyway).
const SUBAGENT_WAIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Agent",
  "get_subagent_result",
  "steer_subagent",
  "subagent",
  "subagent_wait",
]);
const isSubagentWaitCall = (t: { name?: string }): boolean =>
  typeof t.name === "string" && SUBAGENT_WAIT_TOOL_NAMES.has(t.name);

// v0.36.1 (field: resume-after-long-decision-wait): a turn blocked INSIDE a
// tool handler that is waiting on HUMAN input is stream-silent by design —
// glla's own goal-toolkit verbs await Confirm/select pickers (drafting
// confirms, decision popups, task-list review), and the structured-question
// provider blocks in `ask_user_question` for as long as the user is away.
// The zombie watchdog read that silence as a hung provider stream, aborted
// the dialog mid-answer ("Operation aborted"), parked the goal, and its
// one bounded auto-retry re-opened the SAME dialog — so the second silence
// parked permanently. A human-input wait must stand the zombie branch down
// exactly like a subagent wait: detection+notify territory (wedge alert),
// never an abort.
const USER_INPUT_WAIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  // glla goal-toolkit verbs whose handlers can await user UI:
  "pause_goal", // decision popup (maybeDecisionPopup)
  "propose_goal_draft", // drafting confirm + interview
  "propose_loop_draft",
  "propose_loop_refine",
  "propose_task_list",
  "list_add", // batch drafting interview
  "list_activate", // item activation → drafting
  // structured-question providers (the companion we test against):
  "ask_user_question",
]);
export const isUserInputWaitCall = (t: { name?: string }): boolean =>
  typeof t.name === "string" && USER_INPUT_WAIT_TOOL_NAMES.has(t.name);

// ============================================================================
// v0.35.28 (issue #16): due-wait backstop — the durable invariant that a
// pauseKind "wait" actually resumes when its pauseResumeAt lapses.
//
// Field report: a goal sat paused for 30+ minutes past its scheduled
// auto-resume while the agent narrated "the system should have auto-resumed
// by now". Investigation found auto-resume relied SOLELY on in-memory
// timers: agent-authored waits (pause_goal kind="wait") armed NO timer at
// all while their own copy promised automatic continuation; error-brake
// cooldowns were not re-armed on session_start; and every scheduled resume
// died with the session that created it. The heartbeat now compares wall
// time against pauseResumeAt on every tick and re-fires the route.
const WAIT_OVERDUE_GRACE_MS = 90 * 1_000;
/** One backstop attempt per (goalId:resumeAt) pair — the underlying route
 * rewrites pauseResumeAt when it re-parks, which re-arms the key. */
let lastOverdueWaitKey = "";

// ---------------------------------------------------------------------------
// v0.39.x — the STUCK-QUESTION clock (operator: "auto select recommended
// answer after a longer delay so we don't get stuck in case we are thrown an
// odd question").
//
// A decision pause has no clock: it waits for a human forever. The opt-in
// setting `decisionAutoSelectMinutes` gives it one, and this backstop is the
// surface-independent half — the picker countdown covers the dialog case, and
// this covers every case where no dialog ever opened (headless rigs, the
// popup setting turned off, an Escape, a restart mid-question).
//
// The eligibility rule is NOT here: adoptRecommendedDecision (goal-commands,
// injected through HeartbeatDeps) refuses anything that is not a continue-work
// answer. This module only decides WHEN the clock is due.
//
// One adoption per (goalId:pauseDecidedAt) pair. A REFUSED answer is latched
// (nothing to do until the operator acts); a failed adoption is left
// UNLATCHED so the next tick retries — same question, same clock, and the
// paused-is-safe invariant is untouched because nothing was resumed.
let lastDecisionAutoSelectKey = "";
let decisionAutoSelectInFlight = false;
/** The `decision_auto_select_due` ledger fence, separate from the adoption
 * latch: a FAILED adoption is retried (no latch), but the "your clock expired"
 * row must not be re-written on every retry tick. Re-armed by a new episode. */
let lastDecisionAutoSelectDueKey = "";

/** The cwd the last healthy heartbeat observed — settings live there. */
function heartbeatCwd(): string | undefined {
  try {
    return flags.lastCtx?.cwd || undefined;
  } catch {
    return undefined; // a disposed host throws on ANY property access
  }
}

/** Minutes when the delay is armed AND has actually elapsed, else undefined. */
function decisionAutoSelectWaitMinutes(): number | undefined {
  const goal = state.goal;
  if (!goal || goal.status !== "paused" || goal.pauseKind !== "decision") return undefined;
  const cwd = heartbeatCwd();
  if (!cwd) return undefined;
  const minutes = resolveDecisionAutoSelectMinutes(loadSettings(cwd).decisionAutoSelectMinutes);
  if (minutes === undefined) return undefined;
  if (supervisorPaused(state)) return undefined;
  if (!decisionAutoSelectDueNow(goal, minutes, Date.now())) return undefined;
  const key = `${goal.id}:${goal.pauseDecidedAt ?? goal.updatedAt}`;
  if (key === lastDecisionAutoSelectKey) return undefined;
  return minutes;
}

function decisionAutoSelectBackstop(ctx: ExtensionContext, minutes: number): void {
  // A stale/handed-off handle cannot carry the resume the adoption performs:
  // the pause would be consumed with nothing scheduled (exactly the
  // paused-is-safe violation the overdue-wait backstop documents above).
  if (flags.sessionHandoffPending || flags.staleTerminalDone || flags.extensionApiStale) return;
  if (mainModelRecoveryActive() || state.mainModelRecovery?.manualResumeRequired) return;
  if (decisionAutoSelectInFlight) return;
  const goal = state.goal;
  if (!goal || goal.status !== "paused" || goal.pauseKind !== "decision") return;
  const key = `${goal.id}:${goal.pauseDecidedAt ?? goal.updatedAt}`;
  if (lastDecisionAutoSelectDueKey !== key) {
    lastDecisionAutoSelectDueKey = key;
    appendLedger(ctx.cwd, "decision_auto_select_due", {
      goalId: goal.id,
      minutes,
      ...(goal.pauseDecidedAt ? { waitedMs: Date.now() - Date.parse(goal.pauseDecidedAt) } : {}),
    });
  }
  decisionAutoSelectInFlight = true;
  void adoptRecommendedDecision(ctx, minutes)
    // A decision can resume a held loop, leaving the original goal paused.
    // Consume this episode's timer even when the resumed work is elsewhere.
    .then(() => { lastDecisionAutoSelectKey = key; })
    .catch(() => { /* retry on the next tick — the pause is unchanged */ })
    .finally(() => { decisionAutoSelectInFlight = false; });
}

export function __testOnlyResetDecisionAutoSelect(): void {
  lastDecisionAutoSelectKey = "";
  lastDecisionAutoSelectDueKey = "";
  decisionAutoSelectInFlight = false;
}

function overdueWaitDue(): boolean {
  const goal = state.goal;
  if (!goal || goal.status !== "paused" || goal.pauseKind !== "wait") return false;
  if (typeof goal.pauseResumeAt !== "string") return false;
  const dueMs = Date.now() - Date.parse(goal.pauseResumeAt);
  if (!Number.isFinite(dueMs) || dueMs < WAIT_OVERDUE_GRACE_MS) return false;
  // Manual /glla pause and the v0.35.23 load hold freeze ALL automatic
  // dispatch — an overdue wait under them stays frozen until an explicit
  // resume releases the hold (same consent boundary as session_start).
  if (supervisorPaused(state)) return false;
  return `${goal.id}:${goal.pauseResumeAt}` !== lastOverdueWaitKey;
}

function overdueWaitBackstop(ctx: ExtensionContext): void {
  // v0.35.48 (audit finding): this backstop MUTATES DURABLE STATE — parked →
  // active, pauseResumeAt cleared — and then dispatches. It may only fire
  // when the dispatch surface can actually carry the resume; otherwise it
  // manufactures an ACTIVE goal with nothing scheduled until a fresh
  // session_start (the paused-is-safe invariant, broken).
  //   - mid-handoff or stale-latched windows: stay parked; when a healthy
  //     session rebinds, subsequent ticks re-arm the backstop naturally.
  //   - active main-model recovery: ONLY recovery-routed waits may fire
  //     (the probe route re-parks with a FRESH resumeAt on failure); an
  //     unrelated agent-authored wait would dispatch into the same broken
  //     model, so it stays parked until recovery resolves.
  // These gates sit BEFORE the lastOverdueWaitKey latch: a skipped window
  // must stay retriable on later ticks, never latched as "already done".
  if (flags.sessionHandoffPending || flags.staleTerminalDone || flags.extensionApiStale) return;
  if (mainModelRecoveryActive() && !(state.goal?.pauseReason ?? "").startsWith("main model recovery")) return;
  if (!overdueWaitDue()) return;
  const goal = state.goal!;
  const reason = goal.pauseReason ?? "";
  const parkedResumeAt = goal.pauseResumeAt!;
  const overdueKey = `${goal.id}:${parkedResumeAt}`;
  if (reason.startsWith("main model recovery")) {
    lastOverdueWaitKey = overdueKey;
    appendLedger(ctx.cwd, "wait_pause_overdue_resume", {
      goalId: goal.id,
      pauseResumeAt: parkedResumeAt,
      overdueMs: Date.now() - Date.parse(parkedResumeAt),
      reason: reason.slice(0, 160),
      route: "main-model-probe",
    });
    // S9 (probe route): the probe is async and may no-op (no recovery
    // state) or throw before re-parking — either leaves the SAME wait
    // parked under a latched key, which the backstop would then never
    // retry (the only production re-arm is a pauseResumeAt rewrite). On
    // settle, release the latch when our key is still latched and the same
    // wait is still parked, so the next tick retries. A re-park (fresh
    // resumeAt) or a resume (goal active) keeps the latch — both re-arm
    // naturally.
    void probeMainModelRecovery(ctx)
      .catch(() => { /* re-parks with a fresh resumeAt on failure */ })
      .finally(() => {
        const current = state.goal;
        if (
          lastOverdueWaitKey === overdueKey
          && current
          && current.id === goal.id
          && current.status === "paused"
          && current.pauseKind === "wait"
          && current.pauseResumeAt === parkedResumeAt
        ) {
          lastOverdueWaitKey = "";
        }
      });
    return;
  }
  // Agent-authored waits and error-brake cooldowns alike: the stated wait
  // condition's deadline has passed — clear the park and re-dispatch, with
  // a recovery stamp so the continuation prompt tells the agent it was
  // ITSELF that was recovered (issue #16 part 2).
  // S9 (continuation route): prove the park-clear landed BEFORE latching
  // or ledgering. A failed write under a latched key (and a "resumed"
  // ledger line) would park the wait forever with the evidence claiming it
  // resumed — the file's own "never latched as already done" principle,
  // applied to the write itself.
  const parkCleared = updateGoal({
    status: "active",
    pauseKind: undefined,
    pauseResumeAt: undefined,
    pauseReason: undefined,
    pauseSuggestedAction: undefined,
    autoResumedAt: new Date().toISOString(),
    autoResumedEvent: `overdue wait resumed (${reason.slice(0, 80) || "time-gated wait"})`,
  }, ctx);
  if (!parkCleared) return;
  lastOverdueWaitKey = overdueKey;
  appendLedger(ctx.cwd, "wait_pause_overdue_resume", {
    goalId: goal.id,
    pauseResumeAt: parkedResumeAt,
    overdueMs: Date.now() - Date.parse(parkedResumeAt),
    reason: reason.slice(0, 160),
    route: "continuation",
  });
  scheduleContinuation(ctx, true);
}

/** Test-only: reset the due-wait backstop latch between isolated rigs. */
export function __testOnlyResetOverdueWaitBackstop(): void {
  lastOverdueWaitKey = "";
}

// S7: stranded silence must measure REAL agent activity. The heartbeat's
// own refires and latch-watchdog notes refresh flags.lastActivityAt (a
// deliberate re-arm cadence), so a stranded clock on lastActivityAt
// measures silence-since-last-refire — refires landing inside the 90s
// window keep pushing a genuinely stranded audit's recovery out.
// flags.lastRealActivityAt only moves on real turns (agent_end /
// tool_call); fall back to lastActivityAt only when no real turn was ever
// observed (a fresh session that stranded before its first turn).
function strandedQuietMs(): number {
  const honest = flags.lastRealActivityAt > 0 ? flags.lastRealActivityAt : flags.lastActivityAt;
  return Date.now() - honest;
}

// Contract commands (including their retry) run under the mechanical
// runner's own timeouts BEFORE a job directory exists. Track only that
// bounded await, never the later launch or a persisted "starting" phase.
type PreAuditOwner = { generation: number; goalId: string; attemptId: string };
let mechanicalOwner: PreAuditOwner | undefined;

export async function withMechanicalPreAudit<T>(owner: PreAuditOwner, run: () => Promise<T>): Promise<T> {
  mechanicalOwner = owner;
  try {
    return await run();
  } finally {
    if (mechanicalOwner === owner) mechanicalOwner = undefined;
  }
}

function runningMechanicalPreAudit(): boolean {
  return mechanicalOwner !== undefined
    && mechanicalOwner.generation === flags.sessionGeneration
    && mechanicalOwner.goalId === state.goal?.id
    && mechanicalOwner.attemptId === state.goal.pendingCompletion?.attemptId;
}

function zombieRunSilentMs(): number {
  return zombieRunSilentMsOverride ?? ZOMBIE_RUN_SILENT_MS;
}

function zombieRunAbortGraceMs(): number {
  return zombieRunAbortGraceMsOverride ?? ZOMBIE_RUN_ABORT_GRACE_MS;
}

/** Test-only: shrink the zero-stream windows without changing production
 * defaults. Passing null restores the 20m warning + 10m abort grace. */
export function __testOnlySetZombieRunWindows(silentMs: number | null, abortGraceMs: number | null = null): void {
  zombieRunSilentMsOverride = silentMs;
  zombieRunAbortGraceMsOverride = abortGraceMs;
  lastZombieAlertAt = 0;
  lastZombieAbortKey = "";
  lastZombieStandDownKey = "";
}

/** Test-only reset for the process-global watchdog state. */
export function __testOnlyResetZombieRunWatchdog(): void {
  zombieRunSilentMsOverride = null;
  zombieRunAbortGraceMsOverride = null;
  lastZombieAlertAt = 0;
  lastZombieAbortKey = "";
  lastZombieStandDownKey = "";
}

/** v0.35.17: release the one-shot abort latch when the bounded automatic
 * retry dispatches a fresh attempt. Without this, a retry whose send never
 * even starts (no agent_start to advance the stream clock) would reproduce
 * the exact abort key of its parent episode and the heartbeat could warn but
 * NEVER re-abort — a permanently BUSY-silent session. */
export function releaseZombieAbortKey(): void {
  lastZombieAbortKey = "";
  lastZombieStandDownKey = "";
}

let lastUnansweredAlertAt = 0;

// v0.35.4: one-shot-per-episode latch for the context-starved warning. The
// old second-precision timestamp gate re-emitted on every heartbeat tick
// that landed in a fresh second (~once per 15s tick while the 90s refusal
// window held — six re-fires per episode). Fires once per refusal episode
// and re-arms only after isContextStarvedRefused() clears (a real
// compaction or the window lapsing).
let starvedRefusedNotified = false;

// heartbeatStaleDebounce is overridable via __testOnlySetHeartbeatStaleDebounce.
const HEARTBEAT_STALE_DEBOUNCE = 3;
let heartbeatStaleDebounce = HEARTBEAT_STALE_DEBOUNCE;
// =================================================================
// v0.34.85 — subagent hang watchdog
// =================================================================
// note.md Screenshots 161019/161032: subagents frozen at 10697s (3h) with
// zero stream activity — repeated "BUSY with zero stream activity" warnings
// at 22/31/41 min. The auditor's detached worker has a heartbeat-without-
// progress watchdog (auditor-process.ts, 10m default); subagent sessions
// have NONE — a wedged subagent burns parent tokens for hours before anyone
// notices. This watchdog gives subagents the same fail-fast: a subagent
// whose pi-subagents record is still "running" but shows NO new progress
// (tool uses or assistant output tokens) for SUBAGENT_HANG_NO_PROGRESS_MS
// (5m default — SHORTER than the auditor's 10m, because a hung subagent
// costs parent tokens on every turn) is surfaced to the user and ledgered
// `subagent_hang_detected`. A much longer second threshold can request one
// child-specific abort; zero disables that action while retaining detection.
const SUBAGENT_HANG_NO_PROGRESS_MS = 5 * 60_000;
const SUBAGENT_HANG_ESCALATION_DEFAULT_MINUTES = 30;
const SUBAGENT_HANG_ESCALATION_MIN_MS = 5 * 60_000;
// v0.34.102 (field: pully W161 rehearsal agent aac4ab1e, 2026-08-08T08:15
// → 10:13 — a 118-minute wedge where `subagent_hang_detected` NEVER fired
// because the manager record was unreachable and classifyHungSubagents
// skipped the probe at `if (!rec) continue`). When the pi-subagents record
// is ABSENT (manager not loaded, record pruned, or poll shape changed) the
// probe's own event-derived evidence — spawn time + compacted/steered
// refreshes — is the only liveness signal left. Long-wait threshold so a
// healthy child that merely lacks a pollable record isn't flagged as hung;
// a wedged child with NO event evidence at all trips this.
const SUBAGENT_HANG_EVENT_ONLY_MS = 20 * 60_000;
/** Re-alert throttle — one user-facing hang warning per streak window. */
const SUBAGENT_HANG_ALERT_THROTTLE_MS = 5 * 60_000;
/** Ended probes are pruned an hour after completion (HUD/final-state reads). */
const SUBAGENT_HANG_PRUNE_MS = 60 * 60_000;

function pruneEndedSubagentHangProbes(now = Date.now()): void {
  for (const [id, probe] of subagentHangProbes) {
    if (probe.endedAt !== undefined && now - probe.endedAt >= SUBAGENT_HANG_PRUNE_MS) {
      subagentHangProbes.delete(id);
    }
  }
}

function hasLiveSubagentHangProbes(now = Date.now()): boolean {
  pruneEndedSubagentHangProbes(now);
  for (const probe of subagentHangProbes.values()) {
    if (probe.endedAt === undefined) return true;
  }
  return false;
}

interface SubagentHangProbe {
  recordId: string;
  /** Persisted pi session id used to locate the child transcript directly. */
  sessionId?: string;
  agentType?: string;
  summary?: string;
  spawnedAt: number;
  /** Host generation that observed this child spawn. */
  ownerGeneration: number;
  /** Last time the subagent delivered NEW progress (tool use / output tokens). */
  lastProgressAt: number;
  /** Last polled record.toolUses — progress when it increases. */
  lastToolUses: number;
  /** Last polled record.lifetimeUsage.output — progress when it increases. */
  lastOutputTokens: number;
  /** Last current-package status-artifact activity timestamp observed. */
  lastObservedActivityAt?: number;
  /** Throttle: last user-facing hang warning for this subagent. */
  hangAlertedAt?: number;
  /** One-shot action state for the current no-progress episode. */
  hangAction?: "abort-requested" | "unavailable" | "failed";
  hangActionAt?: number;
  endedAt?: number;
}

const subagentHangProbes = new Map<string, SubagentHangProbe>();

/** pi-subagents publishes a cross-package manager registry
 * (Symbol.for("pi-subagents:manager"), agent-manager.ts) exposing
 * getRecord(id) with LIVE toolUses / lifetimeUsage / status — the join that
 * lets the main session distinguish "working" from "wedged" without any
 * cross-extension stream event. Defensive: absent when pi-subagents isn't
 * loaded or the record shape changes (falls back to event-only evidence). */
const SUBAGENT_MANAGER_KEY = Symbol.for("pi-subagents:manager");
type SubagentRecordPoll = {
  agentType?: string;
  summary?: string;
  toolUses?: number;
  lifetimeUsage?: { output?: number };
  status?: string;
  /** Manager execution start; queued records initially expose spawn time. */
  startedAt?: number;
  /** Current pi-subagents async status artifact liveness fields. */
  lastActivityAt?: number;
  currentTool?: string;
  asyncDir?: string;
  sessionId?: string;
  /** Present on pi-subagents records; required before automatic control. */
  parentAgentId?: string;
};
type SubagentManagerPoll = {
  getRecord?: (id: string) => SubagentRecordPoll | undefined;
  /** Optional future registry capability; never fall back to a parent abort. */
  abort?: (id: string) => boolean;
};

/** Current pi-subagents does not publish the old global manager registry. Its
 * public async lifecycle event includes an asyncDir whose status.json is the
 * durable, read-only source for live counters and ownership. Keep only the
 * minimal observed metadata here; never import the provider's internals. */
export type CurrentSubagentObservation = SubagentRecordPoll & {
  ownerGeneration: number;
  terminal?: boolean;
};
const currentSubagentObservations = new Map<string, CurrentSubagentObservation>();

function eventRecordId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const e = data as { id?: unknown; runId?: unknown };
  const id = typeof e.id === "string" && e.id.trim() ? e.id.trim() : e.runId;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

function eventString(data: unknown, key: string): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function eventNumber(data: unknown, key: string): number | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function currentSummary(data: unknown): string | undefined {
  const task = eventString(data, "task");
  if (task && !/^\[prompt redacted\]$/i.test(task)) return task;
  const goal = eventString(data, "goal");
  if (goal && !/^\[prompt redacted\]$/i.test(goal)) return goal;
  return eventString(data, "mode") ?? "async run";
}

function normalizeCurrentStatus(value: unknown): string {
  switch (value) {
    case "queued":
    case "pending":
      return "queued";
    case "running":
      return "running";
    case "paused":
      return "queued";
    case "complete":
    case "completed":
      return "completed";
    case "failed":
    case "partial":
      return "failed";
    case "stopped":
    case "rejected":
      return "stopped";
    default:
      return "running";
  }
}

function currentOutputTokens(raw: Record<string, unknown>): number | undefined {
  const tokens = raw.tokens;
  if (tokens && typeof tokens === "object") {
    const output = (tokens as Record<string, unknown>).output;
    if (typeof output === "number" && Number.isFinite(output) && output >= 0) return output;
  }
  const steps = raw.steps;
  if (!Array.isArray(steps)) return undefined;
  let total = 0;
  let found = false;
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const stepTokens = (step as Record<string, unknown>).tokens;
    if (!stepTokens || typeof stepTokens !== "object") continue;
    const output = (stepTokens as Record<string, unknown>).output;
    if (typeof output === "number" && Number.isFinite(output) && output >= 0) {
      total += output;
      found = true;
    }
  }
  return found ? total : undefined;
}

function readCurrentSubagentRecord(id: string, observed: CurrentSubagentObservation): SubagentRecordPoll {
  let raw: Record<string, unknown> | undefined;
  if (observed.asyncDir && path.isAbsolute(observed.asyncDir)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(observed.asyncDir, "status.json")).toString("utf8"));
      if (parsed && typeof parsed === "object") raw = parsed as Record<string, unknown>;
    } catch {
      // The provider may publish the lifecycle event before status.json is
      // flushed, or remove it immediately after terminal delivery. The event
      // observation remains a valid bounded fallback.
    }
  }
  if (raw && typeof raw.runId === "string" && raw.runId !== id) raw = undefined;
  const status = raw ? normalizeCurrentStatus(raw.state ?? raw.status) : observed.status ?? "running";
  const output = raw ? currentOutputTokens(raw) : undefined;
  const parentWorkflowRunId = raw?.parentWorkflowRunId ?? observed.parentAgentId;
  return {
    ...observed,
    ...(raw?.toolCount !== undefined ? { toolUses: raw.toolCount as number } : {}),
    ...(output !== undefined ? { lifetimeUsage: { output } } : {}),
    status,
    ...(raw?.startedAt !== undefined ? { startedAt: raw.startedAt as number } : {}),
    ...(raw?.lastActivityAt !== undefined ? { lastActivityAt: raw.lastActivityAt as number } : {}),
    ...(raw?.currentTool !== undefined ? { currentTool: raw.currentTool as string } : {}),
    ...(typeof parentWorkflowRunId === "string" && parentWorkflowRunId.trim()
      ? { parentAgentId: parentWorkflowRunId }
      : { parentAgentId: undefined }),
  };
}

function observeCurrentSubagent(data: unknown, terminalStatus?: string): void {
  const id = eventRecordId(data);
  if (!id) return;
  const prior = currentSubagentObservations.get(id);
  const parentWorkflowRunId = eventString(data, "parentWorkflowRunId");
  // Audit 2026-09-28: terminal precedence. Event order across the
  // completion/terminal events is not guaranteed: failed/stopped always
  // apply (the terminal event carries the authoritative detail, and a
  // failure must survive a late or premature async-complete either way),
  // "completed" never rewrites a failed/stopped terminal, and non-terminal
  // events never clear a terminal flag (late progress after termination).
  // The retry nudge's once-per-run guard reads prior.terminal, so a flipped
  // flag would double-notify on redelivery.
  const terminalPatch = terminalStatus === "failed" || terminalStatus === "stopped"
    ? { status: terminalStatus, terminal: true }
    : prior?.terminal
      ? {}
      : terminalStatus
        ? { status: terminalStatus, terminal: true }
        : { status: prior?.status ?? "running", terminal: false };
  const next: CurrentSubagentObservation = {
    ...(prior ?? {}),
    ownerGeneration: ownerGeneration(),
    ...(eventString(data, "asyncDir") ? { asyncDir: eventString(data, "asyncDir") } : {}),
    ...(eventString(data, "sessionId") ? { sessionId: eventString(data, "sessionId") } : {}),
    ...(eventString(data, "agent") ? { agentType: eventString(data, "agent") } : {}),
    ...(parentWorkflowRunId !== undefined ? { parentAgentId: parentWorkflowRunId } : {}),
    ...(eventNumber(data, "startedAt") !== undefined ? { startedAt: eventNumber(data, "startedAt") } : {}),
    ...(eventNumber(data, "lastActivityAt") !== undefined ? { lastActivityAt: eventNumber(data, "lastActivityAt") } : {}),
    ...terminalPatch,
  };
  currentSubagentObservations.set(id, next);
}

/** Observe a current pi-subagents async start event and seed the watchdog. */
export function observeCurrentSubagentStart(data: unknown): void {
  const id = eventRecordId(data);
  if (!id) return;
  observeCurrentSubagent(data, undefined);
  upsertSubagentHangProbe(id, eventString(data, "agent"), currentSummary(data), eventNumber(data, "startedAt") ?? Date.now(), eventString(data, "sessionId"));
}

/** Observe current-package progress evidence. */
export function observeCurrentSubagentProgress(data: unknown): void {
  if (!eventRecordId(data)) return;
  observeCurrentSubagent(data, undefined);
  const id = eventRecordId(data)!;
  markSubagentHangProgress(id);
}

/** Observe current-package async completion. */
export function observeCurrentSubagentComplete(data: unknown): void {
  if (!eventRecordId(data)) return;
  observeCurrentSubagent(data, "completed");
  endSubagentHangProbe(eventRecordId(data)!);
}

/** Observe current-package process termination. */
export function observeCurrentSubagentTerminal(data: unknown): void {
  const id = eventRecordId(data);
  if (!id) return;
  const failed = data && typeof data === "object" && ((data as any).hasError === true || (data as any).exitCode !== undefined && (data as any).exitCode !== 0);
  observeCurrentSubagent(data, failed ? "failed" : "stopped");
  endSubagentHangProbe(id);
}

export interface SubagentTerminalDescription {
  id: string;
  failed: boolean;
  agent?: string;
  /** Classified failure kind; "unknown" when the event carries no text. */
  kind: MainModelFailureKind;
  /** True when the parent should re-dispatch immediately, via the shared
   * eager predicate (v0.38.104 fails open: unclassified child errors nudge
   * too). Never a blind SIGTERM (it may be the user's Esc), a user abort,
   * a policy refusal, auth, or explicit quota backpressure. */
  eager: boolean;
  /** Bounded one-line excerpt for ledger/notify forensics. */
  detail: string;
}

function subagentTerminalExitCode(data: unknown): number | undefined {
  if (!data || typeof data !== "object") return undefined;
  const code = (data as Record<string, unknown>).exitCode;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  // Audit 2026-09-28: the observer's failed check is loose (`!== 0`), so a
  // numeric string must read the same here or the retry decision disagrees
  // with the recorded terminal state.
  if (typeof code === "string" && /^-?\d+$/.test(code.trim())) return parseInt(code.trim(), 10);
  return undefined;
}

function subagentTerminalErrorText(data: unknown): string | undefined {
  return eventString(data, "error")
    ?? eventString(data, "errorMessage")
    ?? eventString(data, "message")
    ?? eventString(data, "reason")
    ?? eventString(data, "detail");
}

/** v0.38.104: read a process-terminal event as a retry decision. Pure —
 * observation stays in observeCurrentSubagentTerminal; this only classifies.
 * Exit 137 (OOM-killed, the signature of a child dying under host load)
 * reads transient even without text; every other textless exit stays
 * unknown because SIGTERM routinely IS the user. */
export function describeSubagentTerminal(data: unknown): SubagentTerminalDescription | undefined {
  const id = eventRecordId(data);
  if (!id) return undefined;
  const failed = !!data && typeof data === "object"
    && ((data as Record<string, unknown>).hasError === true
      || (subagentTerminalExitCode(data) !== undefined && subagentTerminalExitCode(data) !== 0));
  const text = subagentTerminalErrorText(data);
  const exitCode = subagentTerminalExitCode(data);
  const kind: MainModelFailureKind = text
    ? classifyMainModelFailure(text).kind
    : exitCode === 137 ? "transient" : "unknown";
  // v0.38.104: the child lane shares the main lane's eager predicate, plus
  // the SIGTERM guard — a textless 143 may be the user's Esc, and a
  // re-dispatch nag after an abort would violate stand-down.
  const sigtermBlind = exitCode === 143 && !text;
  const eager = failed && !sigtermBlind && isEagerRetryFailure({ kind, raw: text ?? "" });
  const detail = (text ?? (exitCode !== undefined ? `exit code ${exitCode}` : "no detail"))
    .replace(/\s+/g, " ").trim().slice(0, 160);
  const agent = eventString(data, "agent");
  return { id, failed, ...(agent ? { agent } : {}), kind, eager, detail };
}

/** True when this run already reached a terminal observation — the process-
 * terminal event may redeliver, and the retry nudge must fire once. */
export function subagentTerminalAlreadyRecorded(data: unknown): boolean {
  const id = eventRecordId(data);
  if (!id) return true;
  return currentSubagentObservations.get(id)?.terminal === true;
}

function subagentManagerPoller(): SubagentManagerPoll {
  const legacy = (() => {
    try { return ((globalThis as any)[SUBAGENT_MANAGER_KEY] ?? {}) as SubagentManagerPoll; }
    catch { return {}; }
  })();
  const hasCurrent = currentSubagentObservations.size > 0;
  if (!hasCurrent) return legacy;
  try {
    return {
      getRecord: (id: string) => {
        const current = currentSubagentObservations.get(id);
        if (current) return readCurrentSubagentRecord(id, current);
        return legacy.getRecord?.(id);
      },
      abort: legacy.abort,
    };
  } catch {
    return legacy;
  }
}

/** Minimal pi.events surface used by the pinned pi-subagents RPC bridge. */
export interface SubagentRpcEventBus {
  on(event: string, handler: (data: unknown) => void): () => void;
  emit(event: string, data: unknown): void;
}

type SubagentStopRpcResult =
  | { kind: "requested" }
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; error: string }
  | { kind: "stale" };

type SubagentRpcBinding = {
  events: SubagentRpcEventBus;
  generation: number;
  ready: boolean;
  protocol: "legacy" | "v1";
};

const SUBAGENT_RPC_STOP_TIMEOUT_MS = 2_000;
let subagentRpcBinding: SubagentRpcBinding | null = null;
// v0.38.104: bus -> the disposers for the listeners we installed on it. The
// registry used to be a bare Set that was only ever added to, so every
// rebound session's bus (and the two closures it retained) stayed reachable
// for the life of the process. Releasing the host now unsubscribes too — and
// the entry still doubles as the "already observed" guard, so a re-observed
// bus installs exactly one pair of listeners.
const observedSubagentRpcBuses = new Map<SubagentRpcEventBus, () => void>();
const readySubagentRpcBuses = new Map<SubagentRpcEventBus, Set<"legacy" | "v1">>();

/**
 * Observe readiness at factory time. Extension factories run before lifecycle
 * events, so this catches `subagents:ready` even when pi-subagents' handler is
 * registered before GLLA's `session_start` handler. The event bus is only
 * usable for control after bindSubagentRpcHost admits the current host.
 */
export function observeSubagentRpcReadiness(events: SubagentRpcEventBus): void {
  if (observedSubagentRpcBuses.has(events)) return;
  const disposers: (() => void)[] = [];
  try {
    disposers.push(events.on("subagents:ready", () => {
      const protocols = readySubagentRpcBuses.get(events) ?? new Set<"legacy" | "v1">();
      protocols.add("legacy");
      readySubagentRpcBuses.set(events, protocols);
      if (subagentRpcBinding?.events === events) {
        subagentRpcBinding.ready = true;
        if (subagentRpcBinding.protocol !== "v1") subagentRpcBinding.protocol = "legacy";
      }
    }));
    disposers.push(events.on("subagents:rpc:v1:ready", () => {
      const protocols = readySubagentRpcBuses.get(events) ?? new Set<"legacy" | "v1">();
      protocols.add("v1");
      readySubagentRpcBuses.set(events, protocols);
      if (subagentRpcBinding?.events === events) {
        subagentRpcBinding.ready = true;
        subagentRpcBinding.protocol = "v1";
      }
    }));
  } catch {
    // A factory-time event bus can be unavailable on older hosts; control will
    // remain fail-closed and produce the durable unavailable escalation.
  }
  observedSubagentRpcBuses.set(events, () => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* the host already dropped this listener */ }
    }
  });
}

/** Test-only: the generation the RPC stop capability is currently bound to
 * (null when unbound). S6 pins this against the claimed session generation:
 * a claim-raised generation must re-bind, or stop-via-RPC reads stale. */
export function __testOnlyGetSubagentRpcGeneration(): number | null {
  return subagentRpcBinding?.generation ?? null;
}

/** Bind the RPC stop capability to an admitted MAIN host generation. */
export function bindSubagentRpcHost(events: SubagentRpcEventBus, generation: number): void {
  observeSubagentRpcReadiness(events);
  if (subagentRpcBinding?.generation !== generation) currentSubagentObservations.clear();
  const protocols = readySubagentRpcBuses.get(events);
  const retainedReady = subagentRpcBinding?.events === events && subagentRpcBinding.ready;
  subagentRpcBinding = {
    events,
    generation,
    ready: retainedReady || !!protocols?.size,
    protocol: protocols?.has("v1") ? "v1" : "legacy",
  };
}

/** Clear a host-bound RPC capability before its event bus becomes stale. */
export function releaseSubagentRpcHost(events?: SubagentRpcEventBus): void {
  if (events && subagentRpcBinding?.events !== events) return;
  const boundEvents = subagentRpcBinding?.events ?? events;
  subagentRpcBinding = null;
  if (boundEvents) {
    readySubagentRpcBuses.delete(boundEvents);
    // v0.38.104: observation had the same lifetime problem as readiness.
    // Release the listeners this module installed too, so the released bus is
    // no longer retained by our closures.
    const disposeObserved = observedSubagentRpcBuses.get(boundEvents);
    observedSubagentRpcBuses.delete(boundEvents);
    try { disposeObserved?.(); } catch { /* the host already dropped them */ }
  }
  currentSubagentObservations.clear();
}

function requestSubagentStopViaRpc(recordId: string, generation: number): Promise<SubagentStopRpcResult> | undefined {
  const binding = subagentRpcBinding;
  if (!binding) return undefined;
  if (!binding.ready) {
    return Promise.resolve({ kind: "unavailable", reason: "the subagents RPC service is not ready" });
  }
  if (binding.generation !== generation || flags.sessionGeneration !== generation) {
    return Promise.resolve({ kind: "stale" });
  }

  const requestId = randomUUID();
  const v1 = binding.protocol === "v1";
  const replyChannel = v1
    ? `subagents:rpc:v1:reply:${requestId}`
    : `subagents:rpc:stop:reply:${requestId}`;
  return new Promise<SubagentStopRpcResult>((resolve) => {
    let settled = false;
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: SubagentStopRpcResult): void => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timeout) clearTimeout(timeout);
      resolve(result);
    };
    try {
      unsubscribe = binding.events.on(replyChannel, (raw) => {
        if (subagentRpcBinding?.events !== binding.events
          || subagentRpcBinding.generation !== generation
          || flags.sessionGeneration !== generation) {
          finish({ kind: "stale" });
          return;
        }
        const reply = raw as { success?: boolean; error?: unknown } | null;
        if (reply?.success === true) finish({ kind: "requested" });
        else {
          const error = typeof reply?.error === "string"
            ? reply.error
            : reply?.error && typeof reply.error === "object" && typeof (reply.error as any).message === "string"
              ? (reply.error as any).message
              : "the RPC service rejected the request";
          finish({ kind: "failed", error });
        }
      });
      // Arm the timeout before emitting: a compatible host/test bus may reply
      // synchronously, and finish() must then be able to clear the timer.
      timeout = setTimeout(() => finish({ kind: "unavailable", reason: "the subagents stop RPC timed out" }), SUBAGENT_RPC_STOP_TIMEOUT_MS);
      timeout.unref?.();
      if (v1) {
        binding.events.emit("subagents:rpc:v1:request", {
          version: 1,
          requestId,
          method: "stop",
          params: { id: recordId },
          source: { extension: "pi-goal-list-loop-audit" },
        });
      } else {
        binding.events.emit("subagents:rpc:stop", { requestId, agentId: recordId });
      }
    } catch (error) {
      finish({ kind: "unavailable", reason: error instanceof Error ? error.message : String(error) });
    }
  });
}

let subagentHangEscalationMsOverride: number | null = null;
function subagentHangEscalationMs(cwd: string): number {
  if (subagentHangEscalationMsOverride !== null) return Math.max(0, subagentHangEscalationMsOverride);
  const minutes = loadSettings(cwd).subagentHangEscalationMinutes;
  if (minutes === 0) return 0;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 5) {
    return SUBAGENT_HANG_ESCALATION_DEFAULT_MINUTES * 60_000;
  }
  return minutes * 60_000;
}

function ownerGeneration(): number {
  try { return flags?.sessionGeneration ?? 0; } catch { return 0; }
}

/** A host rebind retires the old host's evidence, without signalling any
 * child. A fresh observed start may explicitly admit that record again. */
export function retireSupersededSubagentHangProbes(cwd: string, generation: number): void {
  for (const [id, probe] of subagentHangProbes) {
    if (probe.ownerGeneration === generation) continue;
    subagentHangProbes.delete(id);
    appendLedger(cwd, "subagent_probe_retired", {
      recordId: id, ownerGeneration: probe.ownerGeneration, generation,
      reason: "evidence belongs to an older host generation",
    });
  }
  for (const [id, observation] of currentSubagentObservations) {
    if (observation.ownerGeneration !== generation) currentSubagentObservations.delete(id);
  }
}

export function upsertSubagentHangProbe(recordId: string, agentType: string | undefined, summary: string | undefined, now = Date.now(), sessionId?: string): void {
  const existing = subagentHangProbes.get(recordId);
  if (existing) {
    // Re-observation (resume / re-run): fresh evidence + refreshed metadata.
    existing.lastProgressAt = now;
    existing.ownerGeneration = ownerGeneration();
    existing.endedAt = undefined;
    existing.hangAlertedAt = undefined;
    existing.hangAction = undefined;
    existing.hangActionAt = undefined;
    if (agentType) existing.agentType = agentType;
    if (summary) existing.summary = summary;
    if (sessionId) existing.sessionId = sessionId;
    return;
  }
  subagentHangProbes.set(recordId, {
    recordId, ...(sessionId ? { sessionId } : {}), agentType, summary,
    ownerGeneration: ownerGeneration(),
    spawnedAt: now, lastProgressAt: now, lastToolUses: 0, lastOutputTokens: 0,
  });
}

export function markSubagentHangProgress(recordId: string, now = Date.now()): void {
  const p = subagentHangProbes.get(recordId);
  if (p) {
    p.lastProgressAt = now;
    p.hangAlertedAt = undefined;
    p.hangAction = undefined;
    p.hangActionAt = undefined;
  }
}

export function endSubagentHangProbe(recordId: string, now = Date.now()): void {
  const p = subagentHangProbes.get(recordId);
  if (p) p.endedAt = now;
}

/** v0.34.85: which probes are hung right now? MUTATES the passed probes'
 * progress counters (advances lastToolUses/lastOutputTokens/lastProgressAt)
 * so a streak resets when progress resumes — the same driver semantics as
 * the auditor's heartbeat watchdog. A probe is hung when its record is
 * still running (or queued/steered) and it produced no NEW progress for ≥
 * SUBAGENT_HANG_NO_PROGRESS_MS. Records that vanished or ended are skipped
 * (the driver prunes ended probes). Exported pure for tests. */
export function classifyHungSubagents(
  probes: Array<{
    recordId: string;
    lastProgressAt: number;
    lastToolUses: number;
    lastOutputTokens: number;
    lastObservedActivityAt?: number;
    hangAlertedAt?: number;
    hangAction?: "abort-requested" | "unavailable" | "failed";
    hangActionAt?: number;
    endedAt?: number;
  }>,
  getRecord: (id: string) => SubagentRecordPoll | undefined,
  now = Date.now(),
): Array<{ recordId: string; silentMs: number }> {
  const hung: Array<{ recordId: string; silentMs: number }> = [];
  for (const p of probes) {
    if (p.endedAt !== undefined) continue;
    const rec = getRecord(p.recordId);
    if (!rec) {
      // v0.34.102 event-only fallback: the manager record is unreachable.
      // Old behavior silently skipped (field: pully 118m wedge, zero
      // `subagent_hang_detected`). The probe's event-derived lastProgressAt
      // (spawn seed + compacted/steered refreshes) is the surviving liveness
      // evidence — classify against the longer event-only window instead of
      // vanishing. A record that ended normally sets endedAt above and never
      // reaches here.
      const silentMs = now - p.lastProgressAt;
      if (silentMs >= SUBAGENT_HANG_EVENT_ONLY_MS) hung.push({ recordId: p.recordId, silentMs });
      continue;
    }
    if (rec.status !== "running" && rec.status !== "steered" && rec.status !== "queued") continue;
    const toolUses = rec.toolUses ?? 0;
    const output = rec.lifetimeUsage?.output ?? 0;
    const activity = rec.lastActivityAt;
    if (toolUses > p.lastToolUses || output > p.lastOutputTokens
        || (activity !== undefined && activity > (p.lastObservedActivityAt ?? p.lastProgressAt))) {
      p.lastToolUses = toolUses;
      p.lastOutputTokens = output;
      if (activity !== undefined) p.lastObservedActivityAt = activity;
      p.lastProgressAt = now;
      p.hangAlertedAt = undefined;
      p.hangAction = undefined;
      p.hangActionAt = undefined;
      continue;
    }
    const silentMs = now - p.lastProgressAt;
    if (silentMs >= SUBAGENT_HANG_NO_PROGRESS_MS) hung.push({ recordId: p.recordId, silentMs });
  }
  return hung;
}

function isLiveSubagentRecord(rec: SubagentRecordPoll | undefined): boolean {
  return !!rec && (rec.status === "running" || rec.status === "steered" || rec.status === "queued");
}

/** Only a child with fresh evidence keeps the generic parent zombie watchdog
 * stood down. A classified stale child must not shield an unrelated parent
 * turn forever; an event-only child gets the longer event-evidence window. */
function hasHealthySubagentHangProbe(now = Date.now()): boolean {
  const poll = subagentManagerPoller();
  for (const probe of subagentHangProbes.values()) {
    if (probe.ownerGeneration !== ownerGeneration()) continue;
    if (probe.endedAt !== undefined || probe.hangActionAt !== undefined) continue;
    const rec = poll.getRecord?.(probe.recordId);
    if (rec && isLiveSubagentRecord(rec)) {
      const toolUses = rec.toolUses ?? 0;
      const output = rec.lifetimeUsage?.output ?? 0;
      if (toolUses > probe.lastToolUses || output > probe.lastOutputTokens
          || (rec.lastActivityAt !== undefined && rec.lastActivityAt > (probe.lastObservedActivityAt ?? probe.lastProgressAt))
          || now - probe.lastProgressAt < SUBAGENT_HANG_NO_PROGRESS_MS) return true;
    } else if (!rec && now - probe.lastProgressAt < SUBAGENT_HANG_EVENT_ONLY_MS) {
      return true;
    }
  }
  return false;
}

function hasStaleSubagentHangProbe(now = Date.now()): boolean {
  const poll = subagentManagerPoller();
  for (const probe of subagentHangProbes.values()) {
    if (probe.ownerGeneration !== ownerGeneration()) continue;
    if (probe.endedAt !== undefined || probe.hangActionAt !== undefined) continue;
    const rec = poll.getRecord?.(probe.recordId);
    if (rec && isLiveSubagentRecord(rec) && now - probe.lastProgressAt >= SUBAGENT_HANG_NO_PROGRESS_MS) return true;
    if (!rec && now - probe.lastProgressAt >= SUBAGENT_HANG_EVENT_ONLY_MS) return true;
  }
  return false;
}

function requestSubagentHangAction(
  ctx: ExtensionContext,
  probe: SubagentHangProbe,
  silentMs: number,
  poll: SubagentManagerPoll,
  now: number,
  escalationMs: number,
): void {
  if (escalationMs <= 0 || silentMs < escalationMs || probe.hangActionAt !== undefined) return;
  // Claim the episode before any capability call. A rejected/throwing manager
  // must not produce a ledger/notify storm on every 15s heartbeat tick.
  probe.hangActionAt = now;
  const label = [probe.agentType, probe.summary].filter(Boolean).join(" ") || "subagent";
  const common = {
    recordId: probe.recordId,
    agentType: probe.agentType,
    summary: probe.summary,
    silentMs,
    generation: flags.sessionGeneration,
    ownerGeneration: probe.ownerGeneration,
    at: nowIso(),
  };
  const unavailable = (reason: string): void => {
    probe.hangAction = "unavailable";
    appendLedger(ctx.cwd, "subagent_hang_action_unavailable", { ...common, reason });
    const msg = `glla: ${label} stayed frozen for ${Math.max(1, Math.round(silentMs / 60_000))}m, but no safe child-abort capability is available (${reason}). The warning and partial evidence are preserved; inspect the Agents panel and decide whether to interrupt the parent.`;
    ctx.ui.notify(msg, "warning");
    notifyExternal(ctx, msg);
  };

  if (probe.ownerGeneration !== flags.sessionGeneration) {
    unavailable("the child belongs to an older host generation");
    return;
  }
  const rec = poll.getRecord?.(probe.recordId);
  if (!rec) {
    unavailable("the manager record is unavailable");
    return;
  }
  if (!isLiveSubagentRecord(rec)) {
    unavailable(`the child is no longer running (status=${rec.status ?? "unknown"})`);
    return;
  }
  // Automatic control is limited to top-level records. The capability is
  // deliberately required to expose the ownership field; guessing about a
  // nested child could kill work owned by another subagent.
  if (!("parentAgentId" in rec) || rec.parentAgentId !== undefined) {
    unavailable("the child is nested or its ownership is unknown");
    return;
  }
  const toolUses = rec.toolUses ?? 0;
  const output = rec.lifetimeUsage?.output ?? 0;
  const activity = rec.lastActivityAt;
  if (toolUses > probe.lastToolUses || output > probe.lastOutputTokens
      || (activity !== undefined && activity > (probe.lastObservedActivityAt ?? probe.lastProgressAt))) {
    // Progress arrived between classification and the capability call. Drop
    // the latch so a later genuine no-progress episode can be evaluated.
    probe.hangActionAt = undefined;
    probe.hangAction = undefined;
    probe.lastToolUses = toolUses;
    probe.lastOutputTokens = output;
    if (activity !== undefined) probe.lastObservedActivityAt = activity;
    probe.lastProgressAt = now;
    return;
  }
  const recordRequestedAbort = (): void => {
    probe.hangAction = "abort-requested";
    appendLedger(ctx.cwd, "subagent_hang_action_requested", { ...common, action: "abort", via: "subagents:rpc:stop" });
    const msg = `glla: requested a bounded abort for frozen ${label} after ${Math.max(1, Math.round(silentMs / 60_000))}m with no progress. The parent was not aborted; partial child output remains available for inspection. /goal resume or /list resume retries the owning work after it settles.`;
    ctx.ui.notify(msg, "warning");
    notifyExternal(ctx, msg);
  };
  const applyRpcResult = (result: SubagentStopRpcResult): void => {
    // A reply from a disposed host must not mutate the successor's ledger/UI.
    if (result.kind === "stale"
      || flags.sessionGeneration !== probe.ownerGeneration
      || flags.sessionGeneration !== common.generation) return;
    if (result.kind === "requested") {
      recordRequestedAbort();
      return;
    }
    if (result.kind === "unavailable") {
      unavailable(result.reason);
      return;
    }
    appendLedger(ctx.cwd, "subagent_hang_action_failed", { ...common, action: "abort", error: result.error, via: "subagents:rpc:stop" });
    probe.hangAction = "failed";
    ctx.ui.notify(`glla: the child-stop RPC failed for ${label}; the parent was not aborted. Inspect the Agents panel and use an explicit interrupt if needed.`, "warning");
    notifyExternal(ctx, `glla: the child-stop RPC failed for ${label}; the parent was not aborted. Inspect the Agents panel and use an explicit interrupt if needed.`);
  };

  // v0.35.65: the pinned pi-subagents registry intentionally exposes only
  // polling; production child control is the admitted root-session RPC.
  const rpcRequest = requestSubagentStopViaRpc(probe.recordId, common.generation);
  if (rpcRequest) {
    void rpcRequest.then(applyRpcResult);
    return;
  }

  // Keep compatibility with a future registry capability and with the focused
  // unit seam, but never infer a parent abort from a missing child capability.
  if (typeof poll.abort !== "function") {
    unavailable("the manager exposes no child-specific abort method or stop RPC");
    return;
  }
  let accepted = false;
  try {
    accepted = poll.abort(probe.recordId);
  } catch (error) {
    appendLedger(ctx.cwd, "subagent_hang_action_failed", {
      ...common,
      action: "abort",
      error: error instanceof Error ? error.message : String(error),
    });
    probe.hangAction = "failed";
    ctx.ui.notify(`glla: could not request a child-specific abort for ${label}; the parent was not aborted. Inspect the Agents panel and use an explicit interrupt if needed.`, "warning");
    return;
  }
  if (!accepted) {
    appendLedger(ctx.cwd, "subagent_hang_action_failed", { ...common, action: "abort", error: "manager rejected the running child" });
    probe.hangAction = "failed";
    ctx.ui.notify(`glla: the manager rejected the child-specific abort for ${label}; the parent was not aborted. Inspect the Agents panel and use an explicit interrupt if needed.`, "warning");
    return;
  }
  recordRequestedAbort();
}

function scheduleHeartbeatPoll(generation: number, delayMs?: number): void {
  if (flags.heartbeatTimer) return;
  const cycle = continuousSupervisor.check(state, subagentHangProbes.size);
  const delay = delayMs ?? cycle.pollMs;
  const timer = setTimeout(() => {
    // v0.38.104: release the handle BEFORE the generation check, and re-arm
    // for the current generation on a mismatch.
    //
    // The stale-terminal path deliberately PRESERVES this timer across a
    // sessionGeneration bump (goal-orchestrator.ts: `if
    // (!preserveStaleRecovery && heartbeatTimer)`), so that a same-process
    // handle which becomes healthy again can self-heal without /reload. But
    // the old order returned on the generation mismatch while still holding
    // the handle: the timer had fired and was dead, yet `flags.heartbeatTimer`
    // still pointed at it. Every re-arm site is guarded by `if
    // (flags.heartbeatTimer) return` (scheduleHeartbeatPoll here, and
    // startHeartbeat), so the heartbeat could never be re-armed again — the
    // zombie-abort, wedge, stall, pending-latch, stranded-audit and
    // subagent-hang watchdogs all went silently dead. Recovery depended on an
    // unrelated supervision event arriving, which is exactly what the stale
    // scenario (a silent host, no session_start) does not deliver.
    //
    // Releasing the handle first makes the mismatch recoverable; re-arming
    // under the CURRENT generation is what the preserve path was asking for.
    // A real session_shutdown still clears and nulls the handle, so this
    // branch is reachable only on the preserve path.
    if (flags.heartbeatTimer !== timer) return; // a newer poll owns the handle
    flags.heartbeatTimer = null;
    if (generation !== flags.sessionGeneration) {
      // A tick minted for a dead generation must not act, but the watchdog
      // must survive: re-arm for the live generation.
      scheduleHeartbeatPoll(flags.sessionGeneration);
      return;
    }
    heartbeatExecuting = true;
    try {
      heartbeatTick();
    } finally {
      heartbeatExecuting = false;
      if (generation === flags.sessionGeneration && !flags.heartbeatTimer) {
        scheduleHeartbeatPoll(generation);
      }
    }
  }, Math.max(0, delayMs ?? delay));
  flags.heartbeatTimer = timer;
  timer.unref?.();
}

/** Reset the adaptive fallback after a real lifecycle/durable signal. The
 * signal itself is handled by the owning event path; this only makes the
 * shared checker inspect state immediately instead of waiting for its prior
 * backoff slot. */
export function signalSupervisionEvent(signal: SupervisionSignal = { plane: "queue", kind: "progress", source: "event" }): void {
  if (!flags || heartbeatExecuting) return;
  continuousSupervisor.signal(signal);
  // Progress/start notifications reset the next fallback backoff but do not
  // synchronously run the watchdog against a just-started turn. The owning
  // event path already handles that transition; an immediate generic zombie
  // check would mistake the pre-stream interval for confirmed silence.
  if (heartbeatExecuting || signal.kind === "progress" || signal.kind === "start") return;
  const timer = flags.heartbeatTimer;
  if (timer) clearTimeout(timer);
  flags.heartbeatTimer = null;
  scheduleHeartbeatPoll(flags.sessionGeneration, 0);
}

function heartbeatTick(): void {
  // Recovery rearms the warning even when this tick cannot refire (busy,
  // paused, a pending dispatch, or recent activity). Otherwise a short
  // healthy window between two episodes can suppress the second warning.
  if (!isContextStarvedRefused()) starvedRefusedNotified = false;
  // The checker consumes lifecycle/durable signals before the existing
  // plane-specific safety/recovery handlers run. It never turns a live
  // progress signal into a timeout; it only selects event/immediate versus
  // adaptive fallback scheduling.
  continuousSupervisor.check(state, subagentHangProbes.size);
  if (flags.zombieStoodDown || flags.initialSessionLoadPending) return; // blank startup waits for pi to bind a real session
  // v0.35.15: a MANUAL `/glla pause` freezes the supervisor's automatic
  // machinery — re-arms, stale probes, zombie cleanup, refires, everything
  // this tick drives. The user explicitly asked for a hands-off window; no
  // heartbeat side-effect may fire inside it. `/glla resume` restores it.
  // v0.35.23 (note.md Next #2): the automatic LOAD HOLD is different — the
  // tick stays ALIVE under it because host-loss supervision is safety
  // machinery, not automation (a held plane must not become an unprobed
  // idle plane). Everything this tick could DISPATCH downstream checks the
  // same hold via supervisorPaused() and refuses; only probes/ledger run.
  if (typeof state.supervisorPausedAt === "number") return;
  // A completed/paused/held plane has no host-bound work to supervise. Do
  // not probe the retained ExtensionAPI in that idle state: pi may dispose a
  // session handle during an unrelated session transition, and reporting
  // that disposed handle as a host loss only creates the repeated
  // "session invalidated" warning after the work is already safe on disk.
  // Keep the probe for active goals/loops, detached completion audits,
  // recoverable stale debt, parked completion-audit recovery, and LIVE
  // tracked subagents, where a dead handle can strand live work. A normal
  // user pause does not count as host-bound work; stale interruption debt and
  // parked completion claims do, because same-process self-heal still needs a
  // heartbeat opportunity. Ended subagent probes remain in memory briefly for
  // HUD/final-state reads, but they no longer own the host and must not keep
  // this guard probing a disposed handle.
  const waitingTarget = (state.goal?.status === "active" && !!state.goal.backgroundWait)
    || (state.goal?.status === "paused" && state.goal.pauseKind === "standby")
    || (state.loop?.active && !!state.loop.backgroundWait);
  const terminalGoal = state.goal?.status === "complete" || state.goal?.status === "aborted";
  const staleRecoveryDebt = (!terminalGoal && state.goal?.interruptedReason?.startsWith("extension api stale"))
    || state.loop?.stopReason?.startsWith("extension api stale");
  // v0.38.99: the STORED spelling stays `recovery-pending`; only the display
  // word is "recovery needed" (extensions/audit-lifecycle.ts). Gates below
  // match the durable phase, never the display label.
  const parkedCompletionAuditRecovery = state.goal?.status === "paused"
    && state.goal.pendingCompletion?.phase === "recovery-pending";
  // v0.35.28 (issue #16): a lapsed wait-pause is host-bound work too — the
  // heartbeat owns its durable due-time backstop (see overdueWaitBackstop).
  // Evaluated ONCE per tick: the gate needs it to decide whether this tick has
  // any host-bound work at all, and the backstop below reuses the same reading
  // (a second loadSettings on every tick would be waste, not correctness).
  const autoSelectMinutes = decisionAutoSelectWaitMinutes();
  if (overdueWaitDue() || autoSelectMinutes !== undefined) {
    // fall through: the backstop below needs a heartbeat opportunity
  } else if (state.goal?.status !== "active"
    && state.goal?.status !== "auditing"
    && !isLoopActive()
    && !staleRecoveryDebt
    && !parkedCompletionAuditRecovery
    && !waitingTarget
    && !hasLiveSubagentHangProbes()) return;
  // Probe the ExtensionAPI BEFORE probing the captured context. When pi
  // invalidates both handles and emits no replacement session_start,
  // freshCtx() deliberately returns null; probing it first used to make the
  // orphan watchdog silently return forever, leaving the goal green without
  // a durable interruption marker. Keep the last context long enough for the
  // terminal path to persist the honest orphan state.
  const knownCtx = flags.lastCtx;
  // v0.34.80 (field: 2026-08-07 item-2 freeze): a latched-stale LIVE session
  // (transient heartbeat-probe failures tripping goStaleTerminal) freezes an
  // auditing goal with no in-flight audit: the completed verdict's apply path
  // silently bails on freshCtxForGeneration()=null and the full stranded-
  // recovery block below is unreachable while the latch holds — the queue sat
  // blocked ~30m+ while the worker's disapproval sat on disk. Park the stuck
  // claim via the kept last context. A heartbeat must still NEVER launch
  // another worker directly; the park is the durable recovery gate, and a
  // later healthy same-session heartbeat may hand it to the one-shot recovery
  // path. Explicit resume remains available when no healthy host returns.
  // S5: the stale latch must not mask workerless-in-flight — an in-flight
  // flag with a dead worker is orphaned too (mirror of the healthy-path
  // gate below). The cwd read is guarded: a stale ctx may throw on any
  // property access.
  let staleWorkerlessInFlight = false;
  try {
    staleWorkerlessInFlight = !!knownCtx
      && strandedQuietMs() >= 90_000
      && !!state.goal?.pendingCompletion?.attemptId
      && flags.completionAuditInFlight
      && !runningMechanicalPreAudit()
      && !auditorWorkerLiveForAttempt(knownCtx.cwd, state.goal.pendingCompletion.attemptId);
  } catch { staleWorkerlessInFlight = false; }
  if (
    flags.extensionApiStale &&
    knownCtx &&
    state.goal?.status === "auditing" &&
    (!flags.completionAuditInFlight || staleWorkerlessInFlight) &&
    state.goal.pendingCompletion &&
    strandedQuietMs() >= 90_000
  ) {
    // The retained context is probe-only after a stale terminal. Never use it
    // for state/UI mutation: a stale ctx can throw halfway through the park.
    const current = freshCtx();
    if (current) {
      if (!markCompletionAuditRecoveryPending(current, "stale-latch-recovery")) {
        try {
          current.ui.notify(`Completion audit recovery could not be persisted; the claim remains auditing. Fix .pi-glla storage and retry ${activeGoalSurfaceCommand("resume")}.`, "warning");
        } catch { /* notification is best-effort */ }
        return;
      }
      // The recovery projection landed — only now claim it in the ledger.
      appendLedger(current.cwd, "stranded_audit_recovered", { goalId: state.goal.id, via: staleWorkerlessInFlight ? "stale-latch-workerless" : "stale-latch" });
      try {
        current.ui.notify(`Completion audit blocked — no verdict (stale session). The stored claim is safe; ${activeGoalSurfaceCommand("resume")} starts exactly one fresh auditor.`, "warning");
      } catch {
        /* the ledger + park are durable; notification is best-effort */
      }
      return;
    }
    // A stale terminal intentionally makes freshCtx() return null. Recover the
    // durable claim through a context-free cwd bridge instead of passing the
    // retained stale ExtensionContext into updateGoal/persistState/UI.
    let cwd: string | null = null;
    try { cwd = knownCtx.cwd; } catch { /* no durable path available */ }
    if (!cwd) return;
    if (!parkCompletionAuditRecovery(cwd, "stale-latch-recovery")) {
      // Context-free parking owns its transaction now. A false return means
      // no durable recovery projection landed; do not claim the claim is safe.
      return;
    }
    appendLedger(cwd, "stranded_audit_recovered", { goalId: state.goal.id, via: staleWorkerlessInFlight ? "stale-latch-workerless" : "stale-latch" });
    return;
  }
  const rawApiStale = probeExtensionApiStaleRaw();
  const staleTerminalRecovered = flags.staleTerminalDone
    && !!knownCtx
    && flags.extensionApi !== null
    && !rawApiStale;
  if ((flags.extensionApiStale && !staleTerminalRecovered) || rawApiStale) {
    if (!flags.extensionApiStale) {
      // v0.34.62: debounce — ONE transient probe failure (pi mid-settle,
      // compaction settle, provider pause) must not park a live session.
      // Field: hegemon 2026-08-06T20:06Z — a single heartbeat probe failure
      // latched the terminal and held the session in "handing off to a fresh
      // pi context" for ~5h with NO session_start ever arriving (compaction
      // emits only session_compact); the only recovery was a restart.
      flags.heartbeatStaleStreak++;
      if (flags.heartbeatStaleStreak < heartbeatStaleDebounce) return;
    }
    if (knownCtx && tryAbsorbHostSuccessor(knownCtx, "heartbeat-probe")) return;
    if (knownCtx && !absorbStaleIfSuperseded(knownCtx)) goStaleTerminal(knownCtx, "heartbeat probe");
    return;
  }
  flags.heartbeatStaleStreak = 0;
  // v0.34.94 (host-session-lost self-heal): if the heartbeat's raw probe
  // says pi is fresh but the plugin is in stale-terminal (the gap between
  // goStaleTerminal and a session_start that may never arrive — the
  // silent_handle_death reason the user hit in darklord/hegemon
  // Screenshot_20260808_080109/080230/080248), the raw probe is evidence
  // pi has recovered. Clear the stale flags so a subsequent freshCtx()
  // call can return a non-null ctx; if tryAbsorbHostSuccessor lands (the
  // replacement session id matches this ctx), the goal plane re-binds.
  // If the absorb fails (still same session, no replacement), we just
  // proceed with the normal heartbeat — no sends are re-queued, so there
  // is no blind queue storm risk.
  if (flags.staleTerminalDone && knownCtx) {
    // Try the real successor and same-session recovery gates while the stale
    // flags are still set. Clearing them first bypasses selfHealStaleSameSession
    // and leaves the durable interrupted marker behind.
    if (tryAbsorbHostSuccessor(knownCtx, "heartbeat-self-heal")) return;
    rememberCtx(knownCtx);
    // Reuse the same-session recovery gate as ordinary commands. It clears
    // the durable interrupted marker and rebinds the owner only after BOTH
    // the context and the captured ExtensionAPI are healthy. If that gate
    // refuses the contact, stay parked: clearing these flags here used to
    // announce a false recovery and immediately retry against the same stale
    // API every heartbeat tick.
    if (flags.staleTerminalDone || flags.extensionApiStale) return;
    // Record recovery only after the context/API gate actually clears the
    // stale latch. A merely healthy raw API probe is not a recovery event and
    // must not append one ledger line on every adaptive fallback poll.
    appendLedger(knownCtx.cwd, "stale_terminal_recovered_via_probe", { via: "heartbeat-self-heal" });
  }
  const ctx = freshCtx();
  if (!ctx) return;
  // v0.34.105 (field: 2026-08-08 16:18 — provider failure froze subagent
  // 74305f7e while the MAIN model was also in recovery; heartbeatTick
  // returned at the `mainModelRecoveryActive()` gate BELOW, so the
  // subagent hang scan never ran and the 12m+ wedge produced ZERO
  // `subagent_hang_detected`). The scan still runs before that gate.
  // Detection remains warning/telemetry-first; only a much longer, confirmed
  // frozen top-level record may request the manager's child-specific abort.
  if (subagentHangProbes.size > 0) {
    const nowMs = Date.now();
    const poll = subagentManagerPoller();
    const escalationMs = subagentHangEscalationMs(ctx.cwd);
    const hung = classifyHungSubagents([...subagentHangProbes.values()], (id) => poll.getRecord?.(id), nowMs);
    pruneEndedSubagentHangProbes(nowMs);
    for (const h of hung) {
      const p = subagentHangProbes.get(h.recordId);
      if (!p) continue;
      const shouldAlert = p.hangAlertedAt === undefined || nowMs - p.hangAlertedAt >= SUBAGENT_HANG_ALERT_THROTTLE_MS;
      const label = [p.agentType, p.summary].filter(Boolean).join(" ");
      const mins = Math.max(1, Math.round(h.silentMs / 60_000));
      // v0.34.102: classifyHungSubagents cannot tell us the evidence class
      // (record-poll vs event-only) — recompute: if the record is still
      // pollable this is the frozen-record case (tool/output counters
      // stopped); if not, the child vanished from the manager entirely and
      // only its event trail (spawn/compacted/steered) remains. Name it so
      // the user knows whether the Agents panel can still show a live child.
      const stillTracked = poll.getRecord?.(p.recordId) !== undefined;
      if (shouldAlert) {
        p.hangAlertedAt = nowMs;
        appendLedger(ctx.cwd, "subagent_hang_detected", {
          recordId: p.recordId,
          agentType: p.agentType,
          summary: p.summary,
          silentMs: h.silentMs,
          spawnedAt: new Date(p.spawnedAt).toISOString(),
          evidence: stillTracked ? "record-frozen" : "event-only",
          at: nowIso(),
        });
        const msg = `glla: subagent${label ? ` (${label})` : ""} shows no progress for ${mins}m — ${stillTracked
          ? "still running with no new tool calls or output"
          : "its manager record is unreachable and it produced no events (spawn/compaction/steer)"}. It may be hung; a longer frozen interval will request a bounded child abort when safe.`;
        ctx.ui.notify(msg, "warning");
        notifyExternal(ctx, msg);
      }
      requestSubagentHangAction(ctx, p, h.silentMs, poll, nowMs, escalationMs);
    }
  }
  if (reconcileBackgroundWait(ctx)) return;
  if (mainModelRecoveryActive()) {
    overdueWaitBackstop(ctx);
    return;
  }
  overdueWaitBackstop(ctx);
  // The stuck-question clock (opt-in `decisionAutoSelectMinutes`), read by the
  // gate at the top of this tick. Same "is there a live host to carry the
  // resume" boundary the overdue backstop documents; the eligibility rule
  // inside the injected adoption refuses anything that is not a
  // continue-work answer.
  if (autoSelectMinutes !== undefined) decisionAutoSelectBackstop(ctx, autoSelectMinutes);
  let idle = false;
  let pending = false;
  try {
    idle = ctx.isIdle();
    pending = ctx.hasPendingMessages();
  } catch {
    return;
  }
  const sessionIdle = idle && !pending;
  // v0.28.24: post-compaction grace — the whole stall/refire/watchdog
  // machinery below stays quiet for 3 minutes while the replaced session
  // settles (latch watchdog, wedge alert, refire counting all resume after).
  if (Date.now() < flags.compactionGraceUntil) return;
  // In-flight auto-compaction is legitimate busy time (field 083546) —
  // the whole stall/refire/watchdog machinery below stays quiet while
  // the marker is armed, same as the post-compact grace above.
  if (isCompactionInFlightSince(flags.compactionInFlightSince)) return;
  // v0.34.24: an accepted dispatch with no start proof owns the watchdog
  // until its bounded timeout. Do not let the generic heartbeat create a
  // second blind send underneath it; explicit resume or a fresh session
  // releases the stand-down latch.
  if (flags.continuationDispatchStoodDown || flags.pendingContinuationDispatch) return;
  // v0.33.1: nothing supervised → the compact debt/resync belong to a dead
  // goal/loop. Discharge here so a later goal can't inherit a bogus RESYNC
  // block or a spurious forced refire (the old in-guard `else` was
  // unreachable — isSupervising() ≡ isLoopActive() || isActionableGoal()).
  if (!isSupervising() && (flags.postCompactResumeOwed || flags.postCompactResyncPending)) {
    const priorOwed = flags.postCompactResumeOwed;
    const priorPending = flags.postCompactResyncPending;
    flags.postCompactResumeOwed = false;
    flags.postCompactResyncPending = false;
    if (state.postCompactRecovery) {
      const priorDebt = state.postCompactRecovery;
      replaceState({ ...state, postCompactRecovery: undefined });
      if (!persistStateLine(ctx.cwd, state)) {
        // A failed append must not discharge RAM while disk keeps the debt —
        // a restart would resurrect resume/resync work claimed as done.
        replaceState({ ...state, postCompactRecovery: priorDebt });
        flags.postCompactResumeOwed = priorOwed;
        flags.postCompactResyncPending = priorPending;
      }
    }
  }
  // v0.32.1: post-compaction resume debt — retry on every heartbeat tick
  // past grace until a turn actually starts. Fixed-offset settles alone
  // can both lose (pi busy at 2s AND at grace+2s = a dangling chain).
  if (flags.postCompactResumeOwed && isSupervising() && !flags.abortedStandDown) {
    try {
      if (ctx.isIdle() && !ctx.hasPendingMessages() && flags.continuationTimer === null && !loopTimerPending()) {
        if (isLoopActive()) {
          appendLedger(ctx.cwd, "compaction_resume_owed_refire", { kind: "loop" });
          scheduleLoopTick(ctx);
        } else if (isActionableGoal()) {
          appendLedger(ctx.cwd, "compaction_resume_owed_refire", { kind: "goal" });
          scheduleContinuation(ctx, true);
        } else {
          // nothing to resume — discharge, but roll back when the append
          // fails so RAM and disk agree on the debt.
          const priorOwed = flags.postCompactResumeOwed;
          const priorPending = flags.postCompactResyncPending;
          flags.postCompactResumeOwed = false;
          if (state.postCompactRecovery) {
            const priorDebt = state.postCompactRecovery;
            replaceState({ ...state, postCompactRecovery: undefined });
            if (!persistStateLine(ctx.cwd, state)) {
              replaceState({ ...state, postCompactRecovery: priorDebt });
              flags.postCompactResumeOwed = priorOwed;
              flags.postCompactResyncPending = priorPending;
            }
          }
        }
      }
    } catch { /* next tick */ }
  }
  // v0.29.16/v0.35.x: zombie-run watchdog. pi reports BUSY (a run is
  // "active") but zero stream events for the warning window — the provider
  // stream has likely hung silently, and queued continuations cannot land.
  // Keep the first warning human-readable, then apply bounded automatic
  // abort/cleanup after the grace window. A notification-only Esc instruction
  // left list items ACTIVE for 85–96 minutes in the field; the bounded abort
  // now parks the item and leaves /list resume + /list cancel as explicit,
  // truthful recovery choices.
  const streamSilentMs = Date.now() - flags.lastStreamActivityAt;
  const zombieWarningMs = zombieRunSilentMs();
  const zombieAbortMs = zombieWarningMs + zombieRunAbortGraceMs();
  if (isSupervising() && !idle && streamSilentMs >= zombieWarningMs) {
    const nowMs = Date.now();
    // v0.35.4: subagent-wait carve-out (field: 2026-08-01 — a 31-minute
    // Explore "thinking" with zero parent stream events tripped the bounded
    // abort and parked a run whose child was legitimately working). A parent
    // BUSY-waiting on Agent / steer_subagent / get_subagent_result is
    // EXPECTED to be stream-silent; child liveness is the subagent-hang
    // watchdog's detection/action territory and the wedge alert names the
    // wait. Stand down only while a probe still has fresh evidence. Once a
    // child is classified stale or an action was requested, it must not shield
    // an unrelated parent turn from its own bounded cleanup.
    const inFlightSubagentTool = [...flags.inFlightToolCalls.values()].some(isSubagentWaitCall);
    const healthySubagentWait = hasHealthySubagentHangProbe();
    const staleSubagent = hasStaleSubagentHangProbe();
    // Keep the legacy tool-name path for a foreground wait whose lifecycle
    // event has not reached the probe registry yet. Once a probe is already
    // stale, however, the same ambiguous tool name must not shield cleanup.
    const subagentWaitInFlight = healthySubagentWait || (inFlightSubagentTool && !staleSubagent);
    // v0.37.0: a tool blocking on HUMAN input (decision popups, drafting
    // confirms, ask_user_question) is legitimately stream-silent for as long
    // as the user is away — never abort it (see USER_INPUT_WAIT_TOOL_NAMES).
    // This shield is independent of child-probe health: the parent turn is
    // waiting on its operator, not on a subagent.
    const userInputWaitInFlight = [...flags.inFlightToolCalls.values()].some(
      isUserInputWaitCall,
    );
    if (subagentWaitInFlight || userInputWaitInFlight) {
      const standDownKey = `${flags.sessionGeneration}:${state.goal?.id ?? "loop"}:${flags.lastStreamActivityAt}`;
      if (streamSilentMs >= zombieAbortMs && !flags.abortedStandDown && standDownKey !== lastZombieStandDownKey) {
        lastZombieStandDownKey = standDownKey;
        appendLedger(
          ctx.cwd,
          subagentWaitInFlight
            ? "zombie_run_stood_down_subagent_wait"
            : "zombie_run_stood_down_user_input",
          {
            streamSilentMs,
          },
        );
      }
      return;
    }
    const abortKey = `${flags.sessionGeneration}:${state.goal?.id ?? "loop"}:${flags.lastStreamActivityAt}`;
    if (streamSilentMs >= zombieAbortMs && !flags.abortedStandDown && abortKey !== lastZombieAbortKey) {
      // Claim the key only after the activation-owned abort succeeds. A
      // generation/stream/goal guard can legitimately reject this attempt
      // while the heartbeat is still observing the same silent run; latching
      // first strands that run in warning-only state forever.
      if (abortZombieRun(ctx, flags.sessionGeneration, state.goal?.id, flags.lastStreamActivityAt)) {
        lastZombieAbortKey = abortKey;
        return;
      }
    }
    if (nowMs - lastZombieAlertAt >= ZOMBIE_RUN_ALERT_THROTTLE_MS) {
      lastZombieAlertAt = nowMs;
      appendLedger(ctx.cwd, "zombie_run_suspected", { streamSilentMs, pending, abortDue: streamSilentMs >= zombieAbortMs });
      if (streamSilentMs >= zombieAbortMs) {
        ctx.ui.notify(`glla: the BUSY turn had zero stream activity for ${Math.round(streamSilentMs / 60000)} min and automatic cleanup was unable to claim it. Use ${activeGoalSurfaceCommand("resume")} or ${activeGoalSurfaceCommand("cancel")} after a fresh session rebind.`, "warning");
        notifyExternal(ctx, `glla: zombie cleanup needs a fresh session (${Math.round(streamSilentMs / 60000)}m busy-silent).`);
      } else {
        ctx.ui.notify(`glla: the session has been BUSY with zero stream activity for ${Math.round(streamSilentMs / 60000)} min — the provider stream is likely hung. Automatic cleanup will abort it after the bounded grace window.`, "warning");
        notifyExternal(ctx, `glla: zombie run suspected (${Math.round(streamSilentMs / 60000)} min busy-silent) — bounded cleanup is armed.`);
      }
    }
    return;
  }
  // v0.34.11: legacy unanswered-continuation diagnostics. The new
  // generation-bound dispatch watchdog returns above while a dispatch is
  // pending, so this branch is only a compatibility fallback for state that
  // predates the dispatch sidecar. It never initiates a second send.
  if (
    isSupervising() &&
    flags.lastContinuationSentAt > 0 &&
    flags.lastRealActivityAt < flags.lastContinuationSentAt &&
    Date.now() - flags.lastContinuationSentAt >= continuationUnansweredMs &&
    Date.now() - lastUnansweredAlertAt >= continuationUnansweredThrottleMs
  ) {
    lastUnansweredAlertAt = Date.now();
    appendLedger(ctx.cwd, "continuation_unanswered", { silentMs: Date.now() - flags.lastContinuationSentAt });
    const mins = Math.round((Date.now() - flags.lastContinuationSentAt) / 60_000);
    const msg = `glla: pi accepted the continuation ${mins}m ago but NO turn has started — no tool calls, no tokens, transcript frozen (the turn trigger is wedged). Re-sends do not unstick it. A fresh session_start will rebind the ${isLoopActive() ? "loop" : "goal/list item"}; if no replacement arrives, restart pi normally and restore the saved work.`;
    ctx.ui.notify(msg, "warning");
    notifyExternal(ctx, msg);
  }
  // v0.29.1: stranded-audit recovery. A goal left in "auditing" with NO
  // in-flight audit means the auditor's result may not have landed (wedged queue
  // ate the tool result; compaction/restart mid-audit). Field-observed in
  // pully: 12h+ stuck "auditing" while the model had already confabulated
  // the closure narrative. The audit silence is expected ONLY while
  // flags.completionAuditInFlight — its absence here means the run is orphaned.
  // Field 2026-10-02 (clean-web): the flag is set before spawn, so a launch
  // that hangs before creating its job dir leaves auditing + in-flight with
  // no live worker — and the flag then masks this very recovery forever.
  // Verify worker liveness for the attempt: a workerless in-flight claim is
  // orphaned too. Live workers keep their no-wall guarantee (hands off).
  // Consume a validated saved verdict first; otherwise release the stranded
  // completion claim to the MAIN as infrastructure/no-verdict. A heartbeat
  // must never silently launch another detached worker;
  // /goal resume (or the mode-correct list/loop resume route) is the explicit
  // one-fresh-dispatch gate.
  const strandedClaim = state.goal?.status === "auditing" ? state.goal.pendingCompletion : undefined;
  // Gate the filesystem liveness probe on the same grace as the recovery:
  // a healthy dispatch creates its job dir in milliseconds, so probing on
  // every 15s tick while activity is fresh would only tax healthy audits.
  //
  // v0.39.52: "activity" here is the ATTEMPT's activity, not the session's.
  // A detached completion audit produces no agent turn, so the session's
  // real-activity clock keeps running while the auditor works. Measured
  // against the session, a recovery audit dispatched after a quiet spell
  // was reclaimed by the very next tick: the heartbeat claimed the parked
  // claim, dispatched the audit, and then took it back because the worker
  // had not written its job dir yet — leaving the goal parked and waiting
  // for a MANUAL resume, which is the exact failure the automatic recovery
  // exists to prevent. The attempt's own clock is the honest one: the claim
  // is stranded only when THIS attempt has been silent for the whole
  // window. A claim with no attempt timestamp (legacy) keeps the session
  // clock.
  const attemptEvidenceAt = Date.parse(strandedClaim?.lastActivityAt ?? strandedClaim?.startedAt ?? "");
  const strandedSilentMs = state.goal?.status !== "auditing"
    ? 0
    : Number.isFinite(attemptEvidenceAt)
      ? Date.now() - attemptEvidenceAt
      : strandedQuietMs();
  const strandedWorkerlessInFlight = strandedSilentMs >= 90_000 && !!strandedClaim?.attemptId && flags.completionAuditInFlight
    && !runningMechanicalPreAudit()
    && !auditorWorkerLiveForAttempt(ctx.cwd, strandedClaim.attemptId);
  if (
    state.goal?.status === "auditing" &&
    (!flags.completionAuditInFlight || strandedWorkerlessInFlight) &&
    strandedSilentMs >= 90_000
  ) {
    // The retry-armed flag is not ownership: a dropped first attempt can
    // leave it false forever. Reconcile the exact saved verdict before
    // declaring no verdict; the ordinary validator and settlement still bind.
    if (state.goal.pendingCompletion && reconcileOrphanedCompletionAudit(ctx)) return;
    if (state.goal.pendingCompletion) {
      if (!markCompletionAuditRecoveryPending(ctx, "heartbeat-recovery")) return;
      appendLedger(ctx.cwd, "stranded_audit_recovered", { goalId: state.goal.id, via: strandedWorkerlessInFlight ? "workerless-in-flight" : "stored-claim" });
      ctx.ui.notify(`Completion audit blocked — no verdict. The stored claim is safe; ${activeGoalSurfaceCommand("resume")} starts exactly one fresh auditor.`, "warning");
    } else {
      updateGoal({
        status: "paused",
        pauseKind: "blocked",
        pauseReason: "completion audit interrupted — no verdict",
        pauseSuggestedAction: `The completion attempt was not evaluated. ${activeGoalSurfaceCommand("resume")} returns to the work so it can call complete_goal again.`,
      }, ctx);
      appendLedger(ctx.cwd, "stranded_audit_recovered", { goalId: state.goal.id, via: "resume-active" });
      ctx.ui.notify(`Completion audit interrupted — no verdict. MAIN released; ${activeGoalSurfaceCommand("resume")} to continue.`, "warning");
    }
    return;
  }
  // v0.26.5: pending-latch watchdog — a queued continuation whose turn
  // trigger was dropped (field-observed post-compaction: continuation
  // ACCEPTED at compact+0s, then 22 minutes of silence). The stuck latch
  // keeps sessionIdle false, which suppresses the refire path AND the
  // stall escalation below — without this branch the session is silent
  // forever. We never re-send here (the message is already queued
  // pi-side; hegemon proved re-sends don't unstick a dropped trigger) —
  // count, notify, escalate to a loud stop.
  const latchSilentMs = Date.now() - flags.lastActivityAt;
  if (
    shouldFirePendingLatchWatchdog({
      supervising: isSupervising(),
      idle,
      pending,
      timerPending: flags.continuationTimer !== null || loopTimerPending(),
      silentMs: latchSilentMs,
      thresholdMs: PENDING_LATCH_STUCK_MS,
    })
  ) {
    flags.consecutiveStalls++;
    appendLedger(ctx.cwd, "pending_latch_stuck", { consecutiveStalls: flags.consecutiveStalls, silentMs: latchSilentMs });
    noteActivity(); // re-arm the 3-minute cadence; never resets the stall streak
    const stallEscalation = loadSettings(ctx.cwd).stallEscalationRefires ?? DEFAULT_STALL_ESCALATION_REFIRES;
    if (escalateStallNow(ctx, stallEscalation)) return;
    const msg = `Heartbeat: a queued continuation never started its turn for ${Math.round(latchSilentMs / 60_000)}m — pi's pending-message latch appears stuck (known post-compaction failure; stall ${flags.consecutiveStalls}/${stallEscalation > 0 ? stallEscalation : "∞"}). If this repeats, restart pi.`;
    ctx.ui.notify(msg, "warning");
    notifyExternal(ctx, msg);
    return;
  }
  const fire = shouldHeartbeatRefire({
    supervising: isSupervising(),
    sessionIdle,
    timerPending: flags.continuationTimer !== null || loopTimerPending() || flags.continuationStartTimer !== null || flags.pendingContinuationDispatch !== null,
    msSinceActivity: Date.now() - flags.lastActivityAt,
    stallMs: HEARTBEAT_STALL_MS,
    consecutiveStalls: flags.consecutiveStalls,
  });
  // Wedge alert (v0.23.2): session BUSY but silent for the threshold —
  // the classic hung-command case (a test suite that never exits holds
  // the entire goal hostage; field-observed at 5,056s and 6,800s on the
  // same wedged tool call). Independent of the refire path, which only
  // watches idle sessions.
  const wedgeMinutes = resolveEffectiveAggressiveSettings(loadSettings(ctx.cwd)).wedgeAlertMinutes ?? WEDGE_ALERT_DEFAULT_MINUTES;
  if (
    shouldWedgeAlert({
      supervising: isSupervising(),
      // v0.26.5: !idle, not !sessionIdle — an idle session with a stuck
      // pending latch is the watchdog's job above, not a "hung command".
      sessionBusy: !idle,
      silentMs: Date.now() - flags.lastActivityAt,
      msSinceLastAlert: Date.now() - lastWedgeAlertAt,
      thresholdMs: wedgeMinutes * 60_000,
    })
  ) {
    lastWedgeAlertAt = Date.now();
    // v0.34.5: a wedge while blocked on a subagent wait is a DIFFERENT animal
    // from a hung bash command (junk-runner 2026-08-01: 2 Explore agents
    // "thinking…" 31 minutes — working, but indistinguishable from hung
    // without this hint). Name the wait and give the liveness check: a child
    // whose tool-use counter stops moving is hung, not thinking.
    const subWaits = new Set(
      [...flags.inFlightToolCalls.values()]
        .filter(isSubagentWaitCall)
        .map((t) => t.name),
    );
    const subHint = subWaits.size > 0
      ? ` The in-flight call is a SUBAGENT WAIT (${[...subWaits].join("/")}) — check the Agents panel: a child whose tool-use/token counters have stopped moving between checks is hung, not thinking (hard failures surface as ✗ failed + the wait returns; a HANG is silent). Esc interrupts the wait — then collect the survivors with bg_wait and absorb the dead scope inline.`
      : "";
    const msg = `${goalNoun()} appears wedged: no activity for ${Math.round((Date.now() - flags.lastActivityAt) / 60_000)}m while the session is busy — likely a hung command (test/build/dev server without a timeout).${subHint} Check the session; Esc kills a stuck tool call.`;
    appendLedger(ctx.cwd, "wedge_alert", { silentMs: Date.now() - flags.lastActivityAt, subagentWait: subWaits.size > 0 });
    ctx.ui.notify(msg, "warning");
    notifyExternal(ctx, msg);
  }
  // v0.29.5: user-abort stand-down — the chain stays DOWN until the
  // user resumes. Without this guard the 60s heartbeat re-fired the
  // continuation and defeated the 0.29.4 stand-down within a minute.
  if (flags.abortedStandDown) return;
  if (!fire) return;
  // v0.34.82: when pi auto-compaction is absent (settings `compaction.enabled:false`
  // or otherwise no session_compact event has fired in the recent window),
  // the agent_end yield path correctly refuses to send a 1-token
  // length-continue. But the heartbeat's refire would still queue a full
  // turn against the same near-full context, draining sessions to 120%+
  // before the user notices. Refuse to schedule a new continuation while
  // we are starving; surface a one-shot "compaction needed" notify so the
  // user can either flip `compaction.enabled` back on or run `/compact`.
  // A real `session_compact` clears the streak and the heartbeat resumes
  // its normal refire (goal.ts:9411).
  if (isContextStarvedRefused()) {
    if (!starvedRefusedNotified) {
      starvedRefusedNotified = true;
      appendLedger(ctx.cwd, "continuation_refused_context_starved", { streak: flags.contextStarvedStreak, sinceMs: Date.now() - flags.lastContextStarvedAt });
      ctx.ui.notify(
        "glla: auto-compaction appears to be off (or not running) — context is starving and the next turn would just truncate again. Run `/compact` once, or set `compaction.enabled:true` in ~/.pi/agent/settings.json to let pi handle this automatically.",
        "warning",
      );
    }
    return;
  }
  // v0.26.6: the 0.25.0 "recent ship (<5m)" suppression was REMOVED. It fed
  // lastShippedAtMs, which read the state-file MTIME — and the heartbeat's
  // own suppressed-tick ledger writes refreshed that mtime every 15s,
  // making the suppression self-sustaining forever (field-observed in
  // darklord: 2,184 suppressed ticks over 9.1h after a post-compaction
  // send failure; the completed list item never closed). Under an
  // auto-committing daemon the git-head term self-sustains too. The legit
  // windows are already covered precisely — busy mid-turn, pending
  // messages, scheduled timers — plus the audit-in-flight flag below.
  if (flags.completionAuditInFlight) return;
  // Increment audits intentionally leave the main session idle. Refiring
  // its continuation cannot start a turn and would eventually park healthy
  // detached work. Protect only the exact live dispatch, never an old claim.
  if (respecBuilderAuditInFlight(ctx.cwd)) return;
  // A journaled retry wait is not a live worker, but it also isn't a lost
  // main turn. The existing loop timer owns its deadline and re-arm fences.
  if (state.loop?.active && state.loop.builder?.phase === "auditing" && state.loop.builder.audit?.infrastructureRetry) {
    scheduleLoopTick(ctx);
    return;
  }
  noteActivity();
  flags.consecutiveStalls++;
  appendLedger(ctx.cwd, "heartbeat_refire", { nudgesSoFar: flags.heartbeatNudges, consecutiveStalls: flags.consecutiveStalls });
  // v0.26.1: a refire streak means the continuation is NOT landing (wedged
  // message queue, stale API handle, dead turn trigger). Nudges can't catch
  // this — they count turns, and a zombie runs none. Escalate to a loud,
  // actionable stop instead of spinning silently forever.
  const stallEscalation = loadSettings(ctx.cwd).stallEscalationRefires ?? DEFAULT_STALL_ESCALATION_REFIRES;
  if (escalateStallNow(ctx, stallEscalation)) return;
  ctx.ui.notify(`Heartbeat: supervisor active but session stalled — re-firing continuation (stall ${flags.consecutiveStalls}/${stallEscalation > 0 ? stallEscalation : "∞"}).`, "info");
  if (isLoopActive()) {
    scheduleLoopTick(ctx);
  } else {
    scheduleContinuation(ctx, true);
  }
}

export function startHeartbeat(): void {
  if (flags.heartbeatTimer) return;
  continuousSupervisor.check(state, subagentHangProbes.size);
  // A fresh session has no missing event to compensate for yet. Start at the
  // normal safety cadence; real lifecycle/durable signals can interrupt the
  // timer immediately, while an actually signal-less active run adapts on the
  // subsequent fallback polls.
  scheduleHeartbeatPoll(flags.sessionGeneration, SUPERVISION_MAX_POLL_MS);
}
// ----------------------------------------------------------------------------
// Test-only heartbeat hooks (moved from goal.ts)
// ----------------------------------------------------------------------------

/** Test-only lifecycle driver: exercise the orphan watchdog without waiting
 * for the production adaptive heartbeat fallback. This never ships as a
 * runtime command; it only lets the mock host reproduce an invalidated
 * context with no successor session_start. */
export function __testOnlyHeartbeatTick(): void {
  const prev = heartbeatStaleDebounce;
  heartbeatStaleDebounce = 1; // v0.34.62: the hook keeps its single-tick terminal contract
  heartbeatTick();
  heartbeatStaleDebounce = prev;
}

/** Test-only: drive the PRODUCTION (debounced) heartbeat path — the orphan
 * watchdog with HEARTBEAT_STALE_DEBOUNCE applied. Never called by production
 * code. */
export function __testOnlyHeartbeatTickRaw(): void {
  heartbeatTick();
}

/** Test-only: override the heartbeat stale-probe debounce (null restores the
 * production HEARTBEAT_STALE_DEBOUNCE). Never called by production code. */
export function __testOnlySetHeartbeatStaleDebounce(n: number | null): void {
  heartbeatStaleDebounce = n ?? HEARTBEAT_STALE_DEBOUNCE;
}

/** v0.35.29 (issue #15): production snapshot of the tracked-subagent table
 * for /glla agents and the widget segment. Read-only copies — never mutates
 * probe counters (unlike classifyHungSubagents, which advances them).
 * Hung classification mirrors the heartbeat scan's semantics without its
 * mutation: no new progress for >= SUBAGENT_HANG_NO_PROGRESS_MS with the
 * manager record still pollable = record-frozen; without a record, the longer
 * SUBAGENT_HANG_EVENT_ONLY_MS window applies = event-only. */
export interface SubagentAgentView {
  recordId: string;
  sessionId?: string;
  agentType?: string;
  summary?: string;
  status: AgentStatus;
  /** Coarse phase derived only from observed lifecycle/progress evidence. */
  phase: AgentPhase;
  spawnedAt: number;
  /** Actual execution start when the manager exposes it. */
  startedAt: number;
  lastProgressAt: number;
  toolUses: number;
  outputTokens: number;
  /** ms since the last NEW progress (tool use / output tokens). */
  silentMs: number;
  evidence: "record-frozen" | "event-only" | "live";
  /** Observed in-flight parent subagent wait (audit 2026-09-06 `└ blocks:`). */
  blockedBy?: string;
  hangAlertedAt?: number;
  action?: "abort-requested" | "unavailable" | "failed";
  endedAt?: number;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function getSubagentAgentsSnapshot(now = Date.now()): { agents: SubagentAgentView[]; managerAvailable: boolean } {
  // Audit 2026-09-06: the doc-promised `└ blocks:` row — label live rows
  // with the OBSERVED in-flight parent wait (tool args carry no run id, so
  // per-row correlation is impossible; the name is named, never inferred).
  let blockedBy: string | undefined;
  try {
    const waits = [...flags.inFlightToolCalls.values()].filter(isSubagentWaitCall).map((t) => t.name ?? "");
    blockedBy = blockedByLabel(waits);
  } catch { blockedBy = undefined; }
  const poll = subagentManagerPoller();
  const managerAvailable = typeof poll.getRecord === "function";
  const agents: SubagentAgentView[] = [];
  for (const probe of subagentHangProbes.values()) {
    if (probe.ownerGeneration !== ownerGeneration()) continue;
    const ended = probe.endedAt !== undefined;
    let status: AgentStatus = "running";
    let phase: AgentPhase = "active";
    let evidence: SubagentAgentView["evidence"] = "event-only";
    let record: SubagentRecordPoll | undefined;
    let lastProgressAt = probe.lastProgressAt;
    if (!ended) {
      record = poll.getRecord?.(probe.recordId);
      const stillTracked = record !== undefined;
      const toolUses = finiteNonNegative(record?.toolUses) ?? probe.lastToolUses;
      const outputTokens = finiteNonNegative(record?.lifetimeUsage?.output) ?? probe.lastOutputTokens;
      const activityAt = finiteNonNegative(record?.lastActivityAt);
      // Snapshotting must not mutate watchdog state, but a freshly observed
      // manager counter is still direct evidence for the display. Do not show
      // a stale silence age while the manager already reports new progress.
      const managerProgress = toolUses > probe.lastToolUses || outputTokens > probe.lastOutputTokens
        || (activityAt !== undefined && activityAt > (probe.lastObservedActivityAt ?? probe.lastProgressAt));
      if (managerProgress) lastProgressAt = now;
      const silentMs = Math.max(0, now - lastProgressAt);
      evidence = record ? "live" : "event-only";
      if (record && !isLiveSubagentRecord(record)) {
        status = "ended";
        phase = "ended";
      } else if (silentMs >= (stillTracked ? SUBAGENT_HANG_NO_PROGRESS_MS : SUBAGENT_HANG_EVENT_ONLY_MS)) {
        status = "hung";
        phase = "hung";
        evidence = stillTracked ? "record-frozen" : "event-only";
      } else if (record?.status === "queued") {
        status = "queued";
        phase = "queued";
      } else {
        status = "running";
        // A manager record proves a live child but not a finer thinking/tool
        // phase. Event-only evidence is honest about the coarser unknown.
        phase = record ? "active" : "unknown";
      }
      const startedAt = finiteNonNegative(record?.startedAt) ?? probe.spawnedAt;
      agents.push({
        recordId: probe.recordId,
        ...((record?.sessionId ?? probe.sessionId) ? { sessionId: record?.sessionId ?? probe.sessionId } : {}),
        ...(probe.agentType ? { agentType: probe.agentType } : {}),
        ...(probe.summary ? { summary: probe.summary } : {}),
        status,
        phase,
        spawnedAt: probe.spawnedAt,
        startedAt,
        lastProgressAt,
        toolUses,
        outputTokens,
        silentMs,
        evidence,
        ...(blockedBy && status !== "ended" ? { blockedBy } : {}),
        ...(probe.hangAlertedAt !== undefined ? { hangAlertedAt: probe.hangAlertedAt } : {}),
        ...(probe.hangAction !== undefined ? { action: probe.hangAction } : {}),
        ...(probe.endedAt !== undefined ? { endedAt: probe.endedAt } : {}),
      });
      continue;
    }
    agents.push({
      recordId: probe.recordId,
      ...(probe.sessionId ? { sessionId: probe.sessionId } : {}),
      ...(probe.agentType ? { agentType: probe.agentType } : {}),
      ...(probe.summary ? { summary: probe.summary } : {}),
      status: "ended",
      phase: "ended",
      spawnedAt: probe.spawnedAt,
      startedAt: probe.spawnedAt,
      lastProgressAt,
      toolUses: probe.lastToolUses,
      outputTokens: probe.lastOutputTokens,
      silentMs: Math.max(0, now - lastProgressAt),
      evidence: "event-only",
      ...(probe.hangAlertedAt !== undefined ? { hangAlertedAt: probe.hangAlertedAt } : {}),
      ...(probe.hangAction !== undefined ? { action: probe.hangAction } : {}),
      ...(probe.endedAt !== undefined ? { endedAt: probe.endedAt } : {}),
    });
  }
  return { agents, managerAvailable };
}

/** Test-only: snapshot of the live subagent-hang probe registry. Returns
 * the LIVE probe objects (tests backdate lastProgressAt / read hangAlertedAt)
 * — read-only misuse is on the test author. Never called by production
 * code. */
export function __testOnlySubagentHangProbes(): SubagentHangProbe[] {
  return [...subagentHangProbes.values()];
}

/** Test-only: override the long frozen-child action threshold. `0` keeps
 * detection warning-only; null restores the settings-backed default. */
export function __testOnlySetSubagentHangEscalationMs(ms: number | null): void {
  subagentHangEscalationMsOverride = ms;
}

/** Test-only: clear the subagent-hang probe registry (between tests). Never
 * called by production code. */
export function __testOnlyClearSubagentHangProbes(): void {
  subagentHangProbes.clear();
  currentSubagentObservations.clear();
  subagentHangEscalationMsOverride = null;
}

/** Test-only observation reader. Never called by production code. */
export function __testOnlySubagentObservation(id: string): CurrentSubagentObservation | undefined {
  return currentSubagentObservations.get(id);
}

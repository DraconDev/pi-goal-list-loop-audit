/**
 * pi-goal-list-loop-audit — v0.1.0
 * extensions/loops/goal-orchestrator.ts — goal lifecycle + settlement.
 *
 * The goal loop. The agent continues working, and on complete_goal,
 * an isolated auditor verifies the work.
 *
 * Design: see docs/DESIGN.md.
 *
 * Command surface (v0.39.x — five top-level slash commands, registered
 * in goal-activation.ts with bodies in goal-commands.ts; completion claims
 * are verified by the DETACHED auditor via goal-loop-auditor-process.ts):
 *   /goal start|plan|audit|verify|status|timeline|recover|pause|resume|cancel|decide|tweak|archive (+ draft)
 *   /list add|show|start|resume|pause|tweak|next|remove|rm|clear|depth|cancel|plan|audit|import
 *   /loop start|respec|plan|audit|status|blockers|recheck|resume|refine|polish|stop|cancel|pause|finish (+ draft)
 *   /glla <settings table> | version|status|fleet|progress|log|resume|pause|cancel|wipe|stats|audits|agents|switchlog|tooloverride|fallbacks|owner|takeover|postaudit|bug
 *   /review <goal-id> [off|on|auto|aggressive]
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { persistApprovalRender } from "../approval-render-store.js";
import { collectOpenTasks, formatOpenTaskRefusal } from "../task-batch.js";
import * as os from "node:os";
import * as path from "node:path";

import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// v0.34.109 (decomposition step 1): the state singleton and the persistence
// core moved to goal-state.ts — the SINGLE owner of the mutable state object
// (positioning doc invariant #2). Property reads on the imported binding are
// fine; wholesale replacement goes through replaceState().
import { state, replaceState, persistStateLine } from "../goal-state.js";
import { workingTreeFingerprint, type MechanicalGateReceipt } from "../gate-receipts.js";

import {
  type FindingGroup,
  type GateRow,
  type Goal,
  type Policy,
  type State,
  type MainModelRecovery,
  type Status,
  type ModeCommand,
  modeCommand,
  workCommand,
  workCommandRoot,
  appendLedger,
  archiveDir,
  archivedGoalPath,
  buildTaskList,
  buildTaskSummary,
  auditFeedbackExcerpt,
  auditVerdictLabel,
  DEFAULT_AUDIT_FEEDBACK_CHARS,
  DEFAULT_STALL_ESCALATION_REFIRES,
  DEFAULT_TOKEN_LIMIT,
  classifyImpossibleReason,
  extractPendingTasks,
  isFullAuditObjective,
  resolveEffectiveAggressiveSettings,
  appendAuditLog,
  formatAuditLog,
  formatGoalAuditHistory,
  runWithInfraRetry,
  isRetriableInfraError,
  readAuditLog,
  bumpGoalRevision,
  stripThinkBlocks,
  type AuditLogEntry,
  crossRecommendMode,
  formatListDepth,
  extractAgentRole,
  parseListItemDeclaration,
  shouldEscalateStall,
  isStaleApiError,
  parseListImport,

  routeGoalArgs,
  routeListText,
  listMutationBlocked,
  LIST_DRAFTING_BLOCK_MESSAGE,
  LIST_MUTATING_SUBCOMMANDS,
  SETTINGS_MUTATING_ACTIONS,
  sumNewAssistantTokens,
  takeAt,
  countTrailingDisapprovals,
  goalArgsNeedDrafting,
  buildSeedGrillMessage,
  askUserQuestionAnswered,
  draftProposalBlock,
  type TaskProposal,
  validateTaskProposal,
  ensureDirs,
  findNextPendingTask,
  goalMdPath,
  newGoalId,
  nowIso,
  compactDisplayText,
  normalizeProviderErrorText,
  providerErrorPresentation,
  sanitizeDisplayText,
  piGlaDir,
  supervisorPaused,
  normalizeDraftContract,
  draftContractItemCount,
  extractVerificationContract,
  classifySessionCtx,
  readState,
  healCorruptedGoalPolicy,
  renderGoalMarkdown,
  shouldAutoResumeOnSessionStart,
  statusLabel,
  writeGoalMd,
  writeGoalStateTransaction,
  clearGoalStateTransaction,
  writeArchiveIntent,
  updateArchiveIntentPhase,
  finalizeArchiveIntent,
  clearArchiveIntent,
  writeQueueItemFile,
  readQueueFromDisk,
  deleteQueueItemFileResult,
  missingGllaTools,
  runPersistStep,
  isSafePersistedId,
  stateRootPending,
  isPersistenceDegraded,
  lastPersistenceFailure,
  noteGoalUpdateFailure,
  clearGoalUpdateFailure,
  persistErrorCode,
  type GoalUpdateFailureStage,
  modelSwitch,
  isForbiddenModel,
isGoalRevisionCurrent,
  nextHourlyPromptMs,
  nextHourlyProbeMs,
  releaseLoadHoldDurably,
  type ModelSwitchRecord,
  type ListItem,
} from "../goal-loop-core.js";
import {
  createContinuationDispatch,
  dispatchMatchesOwner,
  dispatchPromptMatches,
  dispatchTimedOut,
  dispatchRecordPath,
  clearDispatchRecord,
  persistDispatchRecord,
  readDispatchRecord,
  transitionDispatch,
  type ContinuationDispatch,
} from "../goal-loop-dispatch.js";
import {
  createGoalContinuation,
  scheduleContinuation,
  sendContinuation,
  sendStallEscalation,
  sendLengthContinue,
  dispatchStartAcknowledged,
  dispatchAccepted,
  dispatchFailed,
  dispatchPrepare,
  releaseContinuationDispatchStandDown,
  clearContinuationTimer,
  clearContinuationStartWatchdog,
  clearQueueStuckProbe,
  accountSendRearm,
  sendRearmDelayMs,
  armQueueStuckProbe,
  buildPostCompactResync,
  continuationTimerPending,
  continuationTimerRef,
  continuationStartTimerRef,
  pendingContinuationDispatchRef,
  setPendingContinuationDispatchRef,
  continuationDispatchStoodDownRef,
  setContinuationDispatchStoodDownRef,
  lastContinuationSentAtRef,
  setLastContinuationSentAtRef,
  lastContinuationSentPayloadRef,
  setLastContinuationSentPayloadRef,
  setContinuationRearmStreak,
  setContinuationRearmSince,
  resetContinuationDispatchState,
  type ContinuationFlags,
  type ContinuationDeps,
} from "../goal-continuation.js";
export { __testOnlySetContinuationStartTimeout, __testOnlySetContinuationRetryBackoff } from "../goal-continuation.js";
import {
  LENGTH_CONTINUE_MAX,
  LENGTH_CONTINUE_TEXT,
  isContextStarvedLengthStop,
  resetLengthContinue,
  tickLengthContinue,
} from "../length-continue.js";
import { scheduleProviderRetry, cancelProviderRetry, type ProviderRetryScheduleOptions } from "../quota-retry.js";
import {
  classifyMainModelFailure,
  isMainModelFallbackFailure,
  requiresMainModelRecovery,
  mainModelAutoRetryUntil,
  mainModelFailureDelayMs,
  mainModelRetryDelayMs,
  MAIN_MODEL_AUTO_RETRY_HORIZON_MS,
  modelRef,
  nextUntriedModelRef,
  normalizeMainModelSameModelRetries,
  normalizeModelRefs,
  sameModelRetriesRemain,
  sendStormEscalateMs,
  splitModelRef,
  type MainModelFailure,
} from "../main-model-recovery.js";
import {
  globalSettingsPath,
  loadGlobalSettings,
  loadSettings,
  projectSettingsPath,
  saveSettings,
  settingsProvenance,
  type Settings,
} from "../goal-settings.js";
import {
  curateAuditReviewSources,
  normalizeObjective,
  resolveReviewerConfig,
  reviewerMenuOptions,
  runReviewer,
  type ReviewerConfig,
} from "../reviewer.js";
import {
  discoverGllaProjects,
  filterPremature,
  formatRollupJson,
  formatRollupTable,
  rollupProject,
  type ProjectRollup,
} from "../goal-loop-stats.js";
import {
  cancelDetachedGoalCompletionAuditor,
  newDetachedAuditJobAttemptId,
  recordGllaInitiatedAuditorAbort,
  runDetachedGoalCompletionAuditor,
  type AuditorProgress,
} from "../goal-loop-auditor-process.js";
import {
  REPETITION,
  isActuallyStuck,
  loopInterventionDirective,
  continueVariant,
  textFingerprint,
  pushCapped as pushRepetitionCapped,
} from "../goal-loop-repetition.js";
import { buildStatusText, buildWidgetLines, truncateCells, type AuditDisplayProgress } from "../goal-loop-display.js";
import {
  buildLoopCompletionSummary,
  buildRichArchiveSection,
  compactLoopCompletionSummary,
  compactTerminalCompletionSummary,
  isTerminalLoopStopReason,
  resolveCompletionSummary,
} from "../completion-summary.js";
import {
  defaultAgentDir,
  resolveEffectiveSubagentModel,
  syncSubagentModelOverrides,
  type SubagentModelStrategy,
} from "../goal-loop-subagents.js";
import {
  buildSettingsRows,
  SettingsMenuComponent,
  type SettingsRow,
  type SettingsSectionId,
} from "../settings-menu.js";
import {
  VISION_ASSIST_GUIDANCE,
  routeVisionCheck,
  visionAssistLedger,
} from "../vision-assist.js";
import {
  buildModelPickItems,
  ModelPickerComponent,
  type ModelPickItem,
} from "../model-picker.js";
import { shouldCompactBetweenTasks } from '../goal-compactor.js';
import { shouldRecoverContextPressure, isExplicitPromptOverflow, compactFirstEligible } from '../context-pressure-recovery.js';
import { claimPressureAttempt, clearPressureAttempt, resetPressureBudget, setPressureExclusion } from '../context-pressure-attempt.js';
import { consumeRecoveryResume, sameModelRef } from "../goal-recovery.js"; // decomposition step 3 (v0.34.111)
import {
  createGoalHeartbeat,
  endSubagentHangProbe,
  markSubagentHangProgress,
  startHeartbeat,
  signalSupervisionEvent,
  upsertSubagentHangProbe,
  type HeartbeatDeps,
  type HeartbeatFlags,
} from "../goal-heartbeat.js"; // decomposition step 4 (v0.34.112)
import {
  clearMainModelRecoveryTimer,
  createGoalRecovery,
  isCompletionAuditRecoveryPending,
  mainModelRecoveryActive,
  mainModelRecoveryKind,
  mainModelRecoveryReason,
  mainModelRecoverySucceeded,
  mainModelFallbackRefs,
  mainModelSameModelRetryActive,
  manuallyResumeMainModelRecovery,
  markCompletionAuditRecoveryPending,
  parkMainModelAfterFailure,
  probeMainModelRecovery,
  recoverMainModelFromSendStorm,
  resolveMainModel,
  scheduleHourlyProbe,
  scheduleMainModelRecoveryTimer,
  setMainModelRecoveryPause,
  tryMainModelFallback,
  withMainModelRecoveryWindow,
  type RecoveryDeps,
  type RecoveryFlags,
} from "../goal-recovery.js"; // decomposition step 3 (v0.34.111) — clusters B (main-model recovery) + C (completion-audit recovery)
import {
  ConfirmDraftComponent,
} from "../confirm-draft.js";
import {
  applyMeasurement,
  applyMetriclessTick,
  applyRefinement,
  loopBranchName,
  parseLoopStartArgs,
  loopFinishStopReason,
  isLoopWriteTool,
  parseMetric,
  LOOP_DEFAULTS,
  resolveSpecFiles,
  respecTarget,
  topOpenAuditFinding,
  specFileHash,
  countCheckedSpecItems,
  auditMeasureCmd,
  auditTarget,
  AUDIT_PLATEAU_MAX_REPRIEVES,
  countOpenAuditFindings,
  AUDIT_FINDINGS_REL,
  projectAuditTarget,
  LIST_AUDIT_COLLECT_MARKER,
  GOAL_AUDIT_ONESHOT_MARKER,
  LOOP_AUDIT_MARKER,
  listAuditCollectTarget,
  parseAuditFindingsForFanout,
  listAuditFanoutItemText,
  type AuditFindingLine,
  type LoopTickOutcome,
  HELD_ON_RESTORE,
  type LoopState,
} from "../goal-loop-forever.js";
import {
  accountTurnForNudgesRich,
  BACKOFF_IDLE_RETRY_MS,
  DEFAULT_STALL_SIM_THRESHOLD,
  DEFAULT_STALL_SHORT_WORDS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MAX_NUDGES,
  HEARTBEAT_STALL_MS,
  shouldHeartbeatRefire,
  MEASURE_TIMEOUT_MS,
  WEDGE_ALERT_DEFAULT_MINUTES,
  shouldWedgeAlert,
  PENDING_LATCH_STUCK_MS,
  shouldFirePendingLatchWatchdog,
} from "../goal-loop-backoff.js";

import {
  addSingleItem,
  autoNotifyCmd,
  cmdGoal,
  cmdList,
  cmdReview,
  cmdReviewerSettings,
  cmdSettings,
  createGoalCommands,
  enqueueItems,
  maybeDecisionPopup,
  probeAutoNotify,
  recentlyCompletedObjectives,
  warnIfAuditorProviderRisky,
  warnOnCommandCollision,
  type CommandDeps,
  type CommandFlags,
} from "../goal-commands.js";
import {
  STALE_TOOL_CONTEXT_MESSAGE,
  clearLoopTimer,
  cmdLoop,
  createGoalLoop,
  isLoopActive,
  loopTimerPending,
  runLoopTick,
  scheduleLoopTick,
  startLoopFromConfig,
  type LoopDeps,
  type LoopFlags,
} from "../goal-loop.js";
import { defineGoalRuntimeGlobal } from "./goal-runtime-globals.js";

function escalateStallNow(ctx: ExtensionContext, threshold: number): boolean {
  if (!shouldEscalateStall(consecutiveStalls, threshold)) return false;
  consecutiveStalls = 0;
  appendLedger(ctx.cwd, "stall_escalated", { threshold, kind: isLoopActive() ? "loop" : "goal" });
  if (isLoopActive()) {
    clearLoopTimer();
    state.loop = { ...state.loop!, active: false, stopReason: `stalled: ${threshold} continuation refires landed no turn — the session is not continuing (wedged message queue or stale API). Press Escape to cancel any stuck run, then /loop resume — the loop holds on restore. A fresh session_start rebinds the loop or goal; restart pi normally only if no replacement arrives.` };
    // v0.39.x audit: the stop must prove it landed — degraded storage gets
    // the caveat, not an unconditional safety claim.
    const loopStopLanded = persistState(ctx);
    ctx.ui.notify(`Loop stopped: ${threshold} refires produced no turn — the continuation is not landing. Escape cancels a stuck run, then /loop resume${loopStopLanded ? " (the loop holds on restore)" : " (the stop could not persist — repair .pi-glla storage before resuming)"}. A fresh session_start rebinds it; restart pi normally only if no replacement arrives.`, "warning");
    notifyExternal(ctx, "Loop stopped: stalled (continuation not landing).");
    return true;
  }
  if (state.goal && state.goal.status === "active") {
    const stallParkLanded = updateGoal({
      status: "paused",
      pauseKind: "error",
      pauseReason: `stalled: ${threshold} continuation refires landed no turn`,
      pauseSuggestedAction: `The continuation chain is broken in this process (wedged message queue or stale API). Press Escape to cancel any stuck run, then ${activeGoalSurfaceCommand("resume")}. A fresh session_start rebinds the goal; restart pi normally only if no replacement arrives.`,
    }, ctx);
    ctx.ui.notify(`${goalNoun()} paused: ${threshold} refires produced no turn. Escape cancels a stuck run, then ${activeGoalSurfaceCommand("resume")}${stallParkLanded ? "" : " (the pause could not persist — repair .pi-glla storage before resuming)"}. A fresh session_start rebinds it; restart pi normally only if no replacement arrives.`, "warning");
    notifyExternal(ctx, `${goalNoun()} paused: stalled (continuation not landing).`);
    return true;
  }
  return true;
}

let heartbeatStaleStreak = 0;

let iterationCounter = 0;
let toolCallsThisTurn = 0;
let consecutiveErrorIterations = 0;
// v0.28.5 (E8): user aborts are NOT provider errors — separate counter,
// separate brake message, and no auto-resume (aborting is user intent).
let consecutiveAbortIterations = 0;
// v0.29.5: set when a user abort stands the chain down (0.29.4) — the
// heartbeat refire + post-compaction refire must NOT resurrect it; only
// an explicit schedule (resume/activate/next turn) clears it.
let abortedStandDown = false;

function scheduleSessionTimeout(callback: () => void, delayMs: number): NodeJS.Timeout {
  const generation = sessionGeneration;
  let timer: NodeJS.Timeout;
  timer = setTimeout(() => {
    sessionTimeouts.delete(timer);
    // clearTimeout is not enough when the callback is already queued. Do not
    // let an old session's callback re-arm work after stale/shutdown/reload.
    if (
      generation !== sessionGeneration ||
      sessionHandoffPending ||
      extensionApiStale ||
      staleTerminalDone ||
      zombieStoodDown
    ) return;
    callback();
  }, delayMs);
  sessionTimeouts.add(timer);
  timer.unref?.();
  return timer;
}

function clearSessionOwnedTimers(preserveStaleRecovery = false): void {
  // Tool starts/results are display-only session evidence. Clear them with
  // the timers so a lost result cannot make the successor look WORKING.
  clearToolActivityState();
  sessionHandoffPending = true;
  sessionGeneration++;
  initialSessionLoadPending = false;
  clearContinuationTimer();
  clearContinuationStartWatchdog();
  clearLoopTimer();
  clearQueueStuckProbe();
  // A stale terminal keeps a minimal probe alive so a same-process handle
  // that becomes healthy again can self-heal without waiting for /reload.
  // Normal shutdown/rebind still clears both tickers completely.
  if (!preserveStaleRecovery && heartbeatTimer) { clearTimeout(heartbeatTimer); heartbeatTimer = null; }
  if (!preserveStaleRecovery && uiTicker) { clearInterval(uiTicker); uiTicker = null; }
  clearMainModelRecoveryTimer();
  mainModelAbortForRecovery = false;
  lastMainModelFailure = null;
  for (const timer of sessionTimeouts) clearTimeout(timer);
  sessionTimeouts.clear();
  cancelProviderRetry();
  if (ownerSession) {
    deadOwnerSession = ownerSession; // v0.34.25: keep the dead identity for successor absorption
    deadOwnerCwd = ownerCwd ?? lastCtx?.cwd ?? null;
  }
  // Keep the last context only for the stale-recovery probe. freshCtx() still
  // refuses it while sessionHandoffPending is set, so no stale send can leak
  // through; self-heal verifies the API before reopening the generation.
  if (!preserveStaleRecovery) lastCtx = null;
  ownerSession = null;
  ownerCwd = null;
}

function isActionableGoal(): boolean {
  return !!state.goal && state.goal.status === "active" && state.goal.autoContinue;
}

function freshCtx(): ExtensionContext | null {
  if (sessionHandoffPending || initialSessionLoadPending) return null;
  // A captured ctx throws "stale" after session replacement. Probe cheaply;
  // on stale, drop it and wait for the next event to hand us a fresh one.
  // S4: only a STALE-class throw drops the context — a transient probe
  // glitch must fail closed for this caller without nuking lastCtx for
  // every one-shot timer behind it (the v0.34.62 heartbeat precedent).
  if (!lastCtx) return null;
  try {
    lastCtx.isIdle();
    return lastCtx;
  } catch (err) {
    if (isStaleApiError(err)) lastCtx = null;
    return null;
  }
}

/**
 * v0.34.20: a timer can already be queued when clearSessionOwnedTimers()
 * runs, and an async audit can finish after a replacement without a queued
 * timer at all. Delayed work must prove both facts before touching pi:
 * generation identity is unchanged and the context probe succeeds. A null
 * result is a normal fail-closed handoff, not a reason to use the caller's
 * captured context as a fallback.
 */
function freshCtxForGeneration(generation: number): ExtensionContext | null {
  if (
    generation !== sessionGeneration ||
    sessionHandoffPending ||
    initialSessionLoadPending ||
    extensionApiStale ||
    staleTerminalDone ||
    zombieStoodDown
  ) return null;
  return freshCtx();
}

/**
 * v0.34.20: the generic provider-retry helper owns only the wall-clock timer and the
 * immediate notification. This adapter owns the session boundary: callbacks
 * receive a context proven fresh at fire time and may not close over the
 * scheduling event's ctx.
 */
function scheduleProviderRetryForSession(
  ctx: ExtensionContext,
  retryAfterSec: number,
  reason: string,
  fire: (ctx: ExtensionContext) => void | Promise<void>,
  label?: string,
  options?: ProviderRetryScheduleOptions,
): void {
  const generation = sessionGeneration;
  scheduleProviderRetry(ctx, retryAfterSec, reason, () => {
    const current = freshCtxForGeneration(generation);
    if (!current) return;
    try {
      void Promise.resolve(fire(current)).catch((err) => {
        if (isStaleApiError(err)) extensionApiStale = true;
      });
    } catch (err) {
      if (isStaleApiError(err)) extensionApiStale = true;
    }
  }, label, options);
}

// clearMainModelRecoveryTimer / mainModelRecoveryActive / mainModelRecoveryKind /
// mainModelRecoveryReason / withMainModelRecoveryWindow moved to goal-recovery.ts
// (decomposition step 3, v0.34.111) and imported above.

// ============================================================================
// Main-model recovery machinery (holdMainModelRecovery, tryMainModelFallback,
// probeMainModelRecovery, scheduleMainModelRecoveryTimer, scheduleHourlyProbe,
// manuallyResumeMainModelRecovery, recoverMainModelFromSendStorm,
// mainModelRecoverySucceeded, parkMainModelAfterFailure, mainModelFallbackRefs,
// resolveMainModel, setMainModelRecoveryPause, fireHourlyProbe, cancelHourlyProbe,
// and the hourly lets) moved to goal-recovery.ts (decomposition step 3,
// v0.34.111) and imported at the top of this file. The RecoveryFlags/RecoveryDeps
// wiring lives at createGoalRecovery(...) below.
// ============================================================================

/** Settle an explicit provider prompt-policy refusal before loop/goal
 * bookkeeping can mistake it for an ordinary unproductive turn. The
 * provider marker is intentionally narrow; the lifecycle side effects below
 * are shared with the existing zero-stream safety boundary but keep the
 * objective and loop history durable for an explicit, changed-prompt retry. */
function settlePromptPolicyRejection(ctx: ExtensionContext, failure: MainModelFailure): boolean {
  const activeLoop = state.loop?.active === true ? state.loop : null;
  const activeGoal = state.goal?.status === "active" && state.goal.autoContinue !== false ? state.goal : null;
  // Plain pi sessions and already-paused/auditing state are not owned by this
  // recovery path. Leave their provider error to pi/core rather than aborting
  // an unrelated user turn.
  if (!activeLoop && !activeGoal) return false;

  const diagnostic = providerErrorPresentation(failure.raw, "main").diagnostic;
  const reason = "provider rejected the prompt as a policy violation — automatic retry cannot succeed";
  const resume = activeLoop ? recoverySurfaceCommand("loop", "resume") : activeGoalSurfaceCommand("resume");
  const cancel = activeLoop ? recoverySurfaceCommand("loop", "stop") : activeGoalSurfaceCommand("cancel");
  const action = `The work is saved. Change the ${activeLoop ? "loop target or prompt" : "objective or prompt"}, then ${resume}; ${cancel} discards it.`;

  clearMainModelRecoveryTimer();
  state.mainModelRecovery = undefined;
  // Retain the classified failure until the matching abort event so the
  // existing main-model abort settlement can distinguish this deliberate
  // park from a normal provider-recovery abort.
  lastMainModelFailure = failure;
  cancelProviderRetry();
  const dispatchReset = resetContinuationDispatchState(ctx.cwd);
  setContinuationDispatchStoodDownRef(true);
  abortedStandDown = true;
  clearLoopTimer();

  if (activeLoop) {
    activeLoop.active = false;
    activeLoop.stopReason = reason;
  }
  let persisted = true;
  if (activeGoal) {
    persisted = updateGoal({
      status: "paused",
      pauseKind: "error",
      pauseResumeAt: undefined,
      pauseReason: reason,
      pauseSuggestedAction: action,
      providerErrorDiagnostic: diagnostic,
    }, ctx) !== false;
  } else if (activeLoop) {
    persisted = persistState(ctx);
  }

  let abortError: string | undefined;
  if (!mainModelAbortForRecovery) {
    mainModelAbortForRecovery = true;
    // v0.39.50 (issue #61): GLLA's own recovery stop, never a user decision.
    recordGllaInitiatedAuditorAbort(activeGoal?.pendingCompletion?.attemptId ?? "");
    try { ctx.abort(); } catch (err) { abortError = err instanceof Error ? err.message : String(err); }
  }
  appendLedger(ctx.cwd, "main_model_prompt_policy_terminal", {
    model: modelRef(ctx.model),
    goalId: activeGoal?.id,
    loop: Boolean(activeLoop),
    dispatchReset,
    persisted,
    ...(abortError ? { abortError: abortError.slice(0, 240) } : {}),
  });
  const loopRecap = activeLoop
    ? compactLoopCompletionSummary({ ...activeLoop, historyLength: activeLoop.history?.length ?? 0 })
    : undefined;
  const message = `${activeLoop ? "Loop stopped" : activeGoal?.policy === "list" ? "List item paused" : "Goal paused"}: ${reason}. ${action}${loopRecap ? `\nRecap: ${loopRecap}` : ""}`;
  ctx.ui.notify(message, "warning");
  notifyExternal(ctx, message);
  if (!persisted || !dispatchReset) {
    ctx.ui.notify("glla: prompt-policy settlement could not fully persist its stop boundary. Automatic work is held in this process; fix .pi-glla storage and verify the durable state before resuming.", "warning");
  }
  return true;
}

/** Handle a provider error before loop/goal bookkeeping can mistake it for
 * an unproductive turn. Returns true when recovery owns this agent_end. */
async function handleMainModelAgentEnd(ctx: ExtensionContext, rawLastA: any, lastA: any): Promise<boolean> {
  if (lastA?.stopReason === "aborted" && mainModelAbortForRecovery) {
    const promptPolicy = lastMainModelFailure?.nonRecoverableReason === "prompt-policy";
    mainModelAbortForRecovery = false;
    lastMainModelFailure = null;
    appendLedger(ctx.cwd, promptPolicy ? "main_model_prompt_policy_abort_settled" : "main_model_recovery_abort_settled", { model: modelRef(ctx.model) });
    return true;
  }
  if (lastA?.stopReason === "error") {
    const rawError = normalizeProviderErrorText(rawLastA, lastA.text);
    const failure = classifyMainModelFailure(rawError);
    if (failure.nonRecoverableReason === "prompt-policy" && settlePromptPolicyRejection(ctx, failure)) return true;
    lastMainModelFailure = failure;
    setPressureExclusion(ctx, !compactFirstEligible(failure));
    let usage;
    try { usage = ctx.getContextUsage?.(); } catch { /* Unknown usage preserves ordinary recovery. */ }
    // An error is also a safe opportunity to discharge the preventive token
    // target. Otherwise immediate fallback makes the settled threshold check
    // unreachable (the 232819/272000 incident), even below emergency pressure.
    const preventiveDue = compactFirstEligible(failure) && (failure.kind === 'unknown' || failure.kind === 'transient')
      && shouldCompactBetweenTasks({ tokens: usage?.tokens, threshold: loadGlobalSettings().compactionTokenThreshold }).compact;
    if (isSupervising() && !supervisorPaused(state) && !abortedStandDown && (preventiveDue || shouldRecoverContextPressure(failure, usage))) {
      const generation = sessionGeneration;
      const target = state.loop?.active ? `loop:${state.loop.startedAt}` : `goal:${state.goal?.id}`;
      const budget = { file: path.join(piGlaDir(ctx.cwd), 'context-pressure-budget.json'), key: target };
      const valid = () => generation === sessionGeneration && !!freshCtxForGeneration(generation)
        && !supervisorPaused(state) && !abortedStandDown && isSupervising()
        && target === (state.loop?.active ? `loop:${state.loop.startedAt}` : `goal:${state.goal?.id}`);
      const recoveryFailure = isExplicitPromptOverflow(failure.raw) ? classifyMainModelFailure(failure.raw, { isContextOverflow: true }) : failure;
      const claimed = claimPressureAttempt(ctx, {
        failure: recoveryFailure, valid, budget,
        record: phase => appendLedger(ctx.cwd, 'context_pressure_recovery', { phase, target, generation }),
        fallback: original => {
          void (async () => {
            const current = freshCtxForGeneration(generation);
            if (!current || !valid()) return;
            try {
              if (!await tryMainModelFallback(current, original)) parkMainModelAfterFailure(current, original);
              const fresh = freshCtxForGeneration(generation);
              if (!fresh || !valid()) return;
              if (isLoopActive()) scheduleLoopTick(fresh);
              else if (isActionableGoal()) scheduleContinuation(fresh, true, 1_000);
            } catch (error) {
              if (valid()) parkMainModelAfterFailure(current, classifyMainModelFailure(String(error)));
            }
          })();
        },
        timeout: () => {
          if (!valid()) return true;
          clearContinuationTimer(); clearLoopTimer();
          // The compaction budget bounds this attempt, not the objective.
          // Keep its one-shot budget spent and hand the ORIGINAL diagnostic
          // to the paced provider owner; late compactor callbacks cannot
          // reopen this attempt or duplicate the recovery continuation.
          parkMainModelAfterFailure(ctx, recoveryFailure);
          const landed = !isPersistenceDegraded() && !!state.mainModelRecovery?.retryAt;
          if (!landed) {
            setContinuationDispatchStoodDownRef(true);
            ctx.ui.notify('glla: compact-first timeout recovery handoff could not persist. Automatic dispatch remains held; repair .pi-glla storage before resuming.', 'warning');
          } else {
            appendLedger(ctx.cwd, 'context_pressure_timeout_handoff', { target, generation, retryAt: state.mainModelRecovery?.retryAt });
            ctx.ui.notify('Compaction timed out; saved work is entering paced automatic model recovery. No manual resume is required.', 'warning');
          }
          return landed;
        },
      });
      if (claimed) {
        clearContinuationTimer(); clearLoopTimer(); cancelProviderRetry();
        // Abort only the already-failed request, preventing Pi's core retry
        // from racing the idle compact-first admission. No healthy tool is cut.
        if (!mainModelAbortForRecovery) {
          mainModelAbortForRecovery = true;
          // v0.39.50 (issue #61): GLLA-initiated, so it is never a user stop.
          recordGllaInitiatedAuditorAbort(state.goal?.pendingCompletion?.attemptId ?? "");
          try { ctx.abort(); } catch { /* safe boundary will retry admission */ }
        }
        return true;
      }
      // The one-shot budget survived compaction or reload. Explicit input
      // overflow now reaches fallback without re-entering compact-first.
      if (isExplicitPromptOverflow(failure.raw)) {
        if (await tryMainModelFallback(ctx, recoveryFailure)) return true;
        parkMainModelAfterFailure(ctx, recoveryFailure);
        return true;
      }
    }
    if (failure.kind !== "non-recoverable") {
      // v0.38.105: same-model retry budget (operator direction 2026-10-08).
      // Most provider failures are transient, so the CURRENT model keeps the
      // episode until its budget is spent. 0 = legacy immediate rotation. The
      // budget is shared between the agent_end and the probe path so rotation
      // cannot be triggered twice from different code paths.
      const sameModelBudget = normalizeMainModelSameModelRetries(loadSettings(ctx.cwd).mainModelSameModelRetries);
      const recoveryActive = state.mainModelRecovery;
      const current = ctx.model ? modelRef(ctx.model) : undefined;
      const rotationsAllowed = !mainModelSameModelRetryActive(ctx, recoveryActive, sameModelBudget, failure)
        || (!!recoveryActive && !!current && !sameModelRef(recoveryActive.active, current));
      const switched = rotationsAllowed ? await tryMainModelFallback(ctx, failure) : false;
      if (switched) return true; // pi's core retry now uses the selected backup
      const backupRefs = mainModelFallbackRefs(ctx);
      // Every recoverable provider failure uses the same ordered backup and
      // bounded retry envelope. If the chain is empty or every candidate is
      // rejected, the durable envelope owns retry on the current model.
      if ((isSupervising() && requiresMainModelRecovery(failure)) || (backupRefs.length > 0 && isMainModelFallbackFailure(failure))) {
        parkMainModelAfterFailure(ctx, failure);
        if (mainModelRecoveryActive() || (isSupervising() && state.mainModelRecovery)) return true;
      }
    }
  } else if (lastA) {
    // `agent_end` with stopReason=aborted is a user cancellation, not proof
    // that the provider recovered. Clearing the durable fallback episode here
    // made Escape silently discard the only retry plan. Only a non-aborted,
    // non-error assistant end can settle main-model recovery.
    if (lastA.stopReason === "aborted" || lastA.stopReason === "cancelled" || lastA.stopReason === "canceled") { clearPressureAttempt(ctx); return false; }
    clearPressureAttempt(ctx, true);
    resetPressureBudget(path.join(piGlaDir(ctx.cwd), 'context-pressure-budget.json'), state.loop?.active ? `loop:${state.loop.startedAt}` : `goal:${state.goal?.id}`);
    if (state.mainModelRecovery) mainModelRecoverySucceeded(ctx);
    else lastMainModelFailure = null;
  }
  // A passive episode is history of a selected model, not proof that a
  // supervised recovery timer owns an ordinary error. Let the ordinary
  // retry policy own exhaustion; settlement must not claim a fresh switch.
  if (lastA?.stopReason === "error" && !isSupervising()) lastMainModelFailure = null;
  return false;
}



// =================================================================
// Goal lifecycle
// =================================================================

function createGoal(objective: string, ctx: ExtensionContext, policy: "goal" | "list" = "goal"): Goal {
  ensureDirs(ctx.cwd);
  // v0.35.23 (note.md Next #2): creating a goal — via /goal start, a list
  // item activation, or an accepted draft — IS the explicit decision a
  // load hold waits for. Release before the new work's first continuation
  // would otherwise be frozen.
  // v0.39.45 (audit 2026-10-22): this release used to be a RAM-only delete
  // that was journaled as if it had landed — the same drift the 2026-10-19
  // repair fixed for the other release sites. releaseLoadHoldDurably
  // restores the gate when the snapshot cannot be written and claims
  // nothing.
  releaseLoadHoldDurably(state, ctx, `goal-created:${policy}`);
  // Extract verification contract if present in objective.
  const { objective: roleCleaned, agentRole } = extractAgentRole(objective);
  const { objective: cleanObj, verificationContract } = extractVerificationContract(roleCleaned);
  const id = newGoalId();
  const goal: Goal = {
    id,
    objective: cleanObj,
    status: "active",
    policy,
    ...(agentRole ? { agentRole } : {}),
    autoContinue: true,
    verificationContract: verificationContract || "",
    objectiveProvenance: {
      originalObjective: cleanObj,
      ...(verificationContract ? { originalContract: verificationContract } : {}),
      userSeeds: [objective],
    },
    usage: { tokensUsed: 0, tokensLimit: loadSettings(ctx.cwd).tokenLimit ?? DEFAULT_TOKEN_LIMIT },
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  // v0.39.70 (#9): snapshot the tree the work starts from (best effort).
  const startTree = workingTreeFingerprint(ctx.cwd);
  if (startTree) goal.startTree = startTree;
  return goal;
}

function persistState(ctx: ExtensionContext): boolean {
  // v0.36.0: loop stops are a second terminal surface (they do not pass
  // through archiveCurrentGoal). Materialize the same six-label recap here
  // after a real terminal stop, while leaving lifecycle/recovery holds alone.
  // A resumed loop clears the old recap at its explicit resume boundary.
  let loopSummaryGenerated = false;
  const loop = state.loop;
  if (loop?.active && loop.completionSummary) {
    // Mutate the existing loop object rather than replacing it: callers may
    // still hold the same object while resolving a plateau/hold decision in
    // the current turn.
    loop.completionSummary = undefined;
  } else if (loop && !loop.active && isTerminalLoopStopReason(loop.stopReason)
    && !(loop.builder?.phase === "complete" && loop.completionSummary)) {
    // Rebuild when the final stop reason changes after an intermediate
    // measurement (the audit-loop reprieve path does exactly that). A stale
    // recap would make the terminal notification describe the provisional
    // plateau rather than the honest final stop.
    const nextSummary = buildLoopCompletionSummary({
      target: loop.target,
      stopReason: loop.stopReason!,
      iteration: loop.iteration,
      bestValue: loop.bestValue,
      historyLength: loop.history?.length ?? 0,
    });
    if (loop.completionSummary !== nextSummary) {
      loop.completionSummary = nextSummary;
      loopSummaryGenerated = true;
    }
  }
  // v0.34.61 (steal #3, auditor round 2): the revision counter is
  // CONTRACT-scoped. v0.34.59 bumped on EVERY commit — audit settles
  // bumped too, so a settled verdict always left the goal one revision
  // past the recorded one and every later complete_goal was falsely
  // rejected ("pass when matching" was unreachable; /goal verify's
  // escape dead-ended too). Bumps now happen ONLY at the two contract
  // change sites (cmdTweak, complete_goal newObjective) — a settled
  // audit leaves lastAudited.revision === state.goal.revision.
  // The durable write itself lives in goal-state.ts (persistStateLine);
  // this wrapper adds the UI side effects on top.
  const landed = persistStateLine(ctx.cwd, state);
  signalSupervisionEvent({ plane: state.mainModelRecovery ? "provider-recovery" : state.loop?.active ? "loop" : state.goal?.policy === "list" ? "list" : state.goal ? "goal" : "queue", kind: "progress", source: "durable-state" });
  if (landed && loopSummaryGenerated && state.loop) {
    appendLedger(ctx.cwd, "loop_completion_summary", {
      iteration: state.loop.iteration,
      best: state.loop.bestValue,
      reason: state.loop.stopReason,
      source: "durable-loop-terminal-state",
    });
  }
  notifyPersistenceState(ctx); // v0.28.6 (E1): loud on the first failure, all-clear on recovery
  refreshUI(ctx, true); // every durable state transition flows through here → the TUI is always current
  // The synchronous repaint can be overwritten by pi's transcript/editor
  // render that completes after this persistence callback. Re-apply the
  // durable projection after the current event yields so status transitions
  // such as active → auditing cannot remain stale until worker progress.
  scheduleUIRefresh();
  return landed;
}

// v0.28.6 (E1): persistence-degradation notify — once per failure streak,
// once per recovery. The TUI flag (buildWidgetLines) carries the standing
// state; these notifies are the LOUD part.
let persistenceDegradedNotified = false;

/** v0.28.11 (U9): objective-first notifies — truncate long objectives.
 * v0.34.24: this is a display projection; persisted objective text stays raw.
 */
const shortObj = (s: string): string => truncateCells(compactDisplayText(s), 90);
const displaySlice = (s: string, max: number): string => truncateCells(compactDisplayText(s), max);
/** v0.28.30: terminology — a list item is not a goal (user note: "we seem
 * to call everything goal"). User-facing pause/abort notifies name the policy. */
const goalNoun = (): string => (state.goal?.policy === "list" ? "List item" : "Goal");
const activeGoalCommand = (command: ModeCommand): string => modeCommand(state.goal?.policy, command);
const activeGoalRoot = (): "/goal" | "/list" => workCommandRoot(state.goal?.policy) as "/goal" | "/list";
const activeGoalSurfaceCommand = (command: string): string => workCommand(state.goal?.policy, command);
const activeGoalStatusCommand = (): string => state.goal?.policy === "list" ? `${activeGoalRoot()} show` : `${activeGoalRoot()} status`;
// v0.34.108: the main-model recovery paths park a METRIC LOOP too — a
// loop resumed through "/goal resume" would be wrong. activeGoalSurfaceCommand
// keys off the goal policy only; this helper adds the loop surface.
const recoverySurfaceCommand = (kind: "goal" | "loop", command: string): string =>
  workCommand(kind === "loop" ? "loop" : state.goal?.policy, command);
function notifyPersistenceState(ctx: ExtensionContext): void {
  if (isPersistenceDegraded() && !persistenceDegradedNotified) {
    persistenceDegradedNotified = true;
    const err = lastPersistenceFailure();
    ctx.ui.notify(
      `⚠ Persistence degraded: ${err?.what ?? "disk write"} failed (${(err?.error ?? "unknown").slice(0, 80)}). State lives in RAM and re-syncs on the next successful write — .pi-glla may be missing recent entries. Fix the disk (space/permissions) and it self-heals.`,
      "warning",
    );
    notifyExternal(ctx, "pi-goal-list-loop-audit: persistence degraded — .pi-glla writes failing.");
  } else if (!isPersistenceDegraded() && persistenceDegradedNotified) {
    persistenceDegradedNotified = false;
    ctx.ui.notify("Persistence recovered — .pi-glla writes are landing again.", "info");
  }
}

function goalMarkdownLanded(cwd: string, goal: Goal): boolean {
  return goalMarkdownLandedCheck(cwd, goal) === null;
}

/** Readback with a reason (issue #63): null when the markdown on disk is
 * exactly the rendered goal, otherwise which part of the check failed. */
function goalMarkdownLandedCheck(cwd: string, goal: Goal): { stage: GoalUpdateFailureStage; error?: string; code?: string } | null {
  if (stateRootPending()) return { stage: "state-root-pending" };
  let onDisk: string;
  try {
    onDisk = fs.readFileSync(goalMdPath(cwd, goal.id)).toString("utf8");
  } catch (err) {
    return { stage: "markdown-read", error: err instanceof Error ? err.message : String(err), code: persistErrorCode(err) };
  }
  const expected = renderGoalMarkdown(goal);
  if (onDisk === expected) return null;
  return { stage: "markdown-readback-mismatch", error: `read ${Buffer.byteLength(onDisk)} bytes, expected ${Buffer.byteLength(expected)}` };
}

function setGoal(goal: Goal, ctx: ExtensionContext, via = "user"): boolean {
  goal.createdVia = via;
  const successorFile = goalMdPath(ctx.cwd, goal.id);
  const successor: Goal = { ...goal, activePath: path.relative(ctx.cwd, successorFile) || successorFile };
  // Prove the successor can be journaled BEFORE any predecessor archive is
  // published. This is the replacement transaction's commit point: after it
  // lands, archiveCurrentGoal may clear the old live slot, and setGoal below
  // can still finish from the durable successor snapshot after a crash.
  const predecessor = state.goal;
  const replacesGoalId = predecessor && predecessor.id !== goal.id && ["active", "paused", "auditing"].includes(predecessor.status) ? predecessor.id : undefined;
  if (!writeGoalStateTransaction(ctx.cwd, { ...state, goal: successor }, replacesGoalId)) {
    ctx.ui.notify("New objective not started — the durable goal transaction could not be written. Fix .pi-glla storage and retry.", "warning");
    return false;
  }
  // v0.28.14: never silently orphan a live goal — a paused/active goal
  // being replaced is archived honestly first (the old behavior left it in
  // goals/ but untracked: "older goals lying around leading to confusion").
  // v0.34.103 (GitHub #6, Defect A): a REPLACED WAIT goal's scheduled
  // auto-resume (pauseResumeAt) was silently dropped with it — the user's
  // reasonable "it will come back" expectation broke with no notice. If the
  // superseded goal had a pending scheduled resume, say so explicitly and
  // ledger the cancellation so forensics can trace the dropped intent.
  if (state.goal && state.goal.id !== goal.id && ["active", "paused", "auditing"].includes(state.goal.status)) {
    const replaced = state.goal;
    const hadScheduledResume = !!replaced.pauseResumeAt;
    const replacementReason = `replaced by goal ${goal.id}`;
    const replacementRecap = compactTerminalCompletionSummary({
      goal: replaced,
      status: "aborted",
      stopReason: replacementReason,
      archivePath: path.relative(ctx.cwd, archivedGoalPath(ctx.cwd, replaced.id)) || archivedGoalPath(ctx.cwd, replaced.id),
    });
    // v0.38.12 (last-wins objectives): the new objective is the real one
    // and is NEVER refused because the old one could not archive. The old
    // behavior returned false here, stranding the user's new objective
    // behind a disk/archive failure they did not cause. Preserve the old
    // objective in the ledger (nothing is silently lost — the contract,
    // status, and audit tail needed to recreate it are all inline) and
    // proceed with the replacement.
    if (!archiveCurrentGoal(ctx, "aborted", replacementReason, {}, { replacementGoalId: successor.id })) {
      appendLedger(ctx.cwd, "goal_superseded_unarchived", {
        oldGoalId: replaced.id,
        objective: replaced.objective,
        verificationContract: (replaced as { verificationContract?: unknown }).verificationContract ?? null,
        status: replaced.status,
        policy: replaced.policy,
        pauseResumeAt: replaced.pauseResumeAt ?? null,
        pendingCompletion: (replaced as { pendingCompletion?: unknown }).pendingCompletion ?? null,
        replacedBy: goal.id,
        archiveError: "archiveCurrentGoal refused (fence or intent/persist failure)",
      });
      ctx.ui.notify(`Previous ${replaced.policy === "list" ? "list item" : "goal"} could not be archived safely — its objective is preserved in the ledger, and the new objective starts anyway.`, "warning");
    }
    if (hadScheduledResume) {
      appendLedger(ctx.cwd, "replaced_resume_cancelled", {
        goalId: replaced.id,
        policy: replaced.policy,
        scheduledAt: replaced.pauseResumeAt,
        replacedBy: goal.id,
      });
      const verb = replaced.policy === "list" ? "/list add" : "/goal";
      ctx.ui.notify(
        `Goal [${replaced.id}]: ${displaySlice(replaced.objective, 60)} was superseded and archived — its scheduled auto-resume (${new Date(Date.parse(replaced.pauseResumeAt!)).toLocaleTimeString()}) was cancelled. ${verb} <objective> to recreate it.\nRecap: ${replacementRecap}`,
        "warning",
      );
      notifyExternal(ctx, `pi-goal-list-loop-audit: a paused goal with a scheduled auto-resume was replaced; the resume was cancelled. ${replacementRecap}`);
    } else {
      ctx.ui.notify(`Previous ${replaced.policy === "list" ? "list item" : "goal"} was superseded by the new objective.\nRecap: ${replacementRecap}`, "info");
      notifyExternal(ctx, `${replaced.policy === "list" ? "List item" : "Goal"} superseded by a new objective: ${replacementRecap}`);
    }
  }
  // v0.33.1: reset per-goal runtime state once any superseded goal has
  // been handled. v0.38.12: archival failure no longer blocks the reset —
  // the old objective is preserved in the ledger (goal_superseded_unarchived)
  // and the new objective owns the runtime from here on.
  postCompactResumeOwed = false;
  postCompactResyncPending = false;
  if (state.postCompactRecovery) replaceState({ ...state, postCompactRecovery: undefined });
  clearMainModelRecoveryTimer();
  state.mainModelRecovery = undefined;
  mainModelAbortForRecovery = false;
  lastMainModelFailure = null;
  releaseContinuationDispatchStandDown();
  countedTokenMessages.clear();
  clearToolActivityState();
  // v0.35.72: the successor transaction was committed before archival above;
  // finish its markdown/state projections now. A crash at either boundary is
  // recovered from that transaction on the next readState.
  const file = goalMdPath(ctx.cwd, successor.id);
  const nextGoal: Goal = { ...successor, activePath: path.relative(ctx.cwd, file) || file };
  writeGoalMd(ctx.cwd, nextGoal);
  replaceState({ ...state, goal: nextGoal }); // preserve list AND loop (v0.28.14: the bare reconstruction used to nuke a held/active loop whenever a goal was set)
  const stateLanded = persistState(ctx);
  const mdLanded = goalMarkdownLanded(ctx.cwd, nextGoal);
  if (stateLanded && mdLanded) clearGoalStateTransaction(ctx.cwd);
  else ctx.ui.notify("Goal created but its durable projection is incomplete — fix .pi-glla storage and resume to reconcile.", "warning");
  appendLedger(ctx.cwd, "goal_created", { goalId: goal.id, objective: goal.objective, policy: goal.policy, via, persisted: stateLanded });
  // v0.39.45 (audit 2026-10-22): the row above carries `persisted: false`
  // when the state line did not land — the goal is then held by the goal
  // transaction, not by the durable projection, and the row must not claim
  // otherwise.
  // v0.39.x audit: durability is the return contract — callers (notably the
  // complete_goal newObjective gate) must be able to detect ledger failure.
  return stateLanded && mdLanded;
}

function updateGoal(patch: Partial<Goal>, ctx: ExtensionContext): boolean {
  clearGoalUpdateFailure();
  if (!state.goal) {
    noteGoalUpdateFailure("no-goal");
    return false;
  }
  const statusChanged = patch.status !== undefined && patch.status !== state.goal.status;
  const next: Goal = { ...state.goal, ...patch, updatedAt: nowIso() };
  // Attribution belongs to this episode, not a previous stop. Runtime
  // holds default to system; agent/user entrypoints explicitly name theirs.
  if (next.status !== "paused") next.pauseSource = undefined;
  else if (patch.status === "paused" || patch.pauseReason !== undefined) {
    next.pauseSource = patch.pauseSource ?? "system";
  }
  // The pause-episode stamp every auto-select clock measures from. Only the
  // ENTRY into a pause (or an explicit caller stamp) starts a new episode: a
  // later touch-up of the same pause (a counter bump, a suggested-action
  // refresh, a history append) must NOT restart the clock, or an active goal
  // could push its own question out forever.
  if (next.status !== "paused") next.pauseDecidedAt = undefined;
  else if (patch.status === "paused") next.pauseDecidedAt = patch.pauseDecidedAt ?? nowIso();
  const file = goalMdPath(ctx.cwd, next.id);
  const nextGoal: Goal = { ...next, activePath: path.relative(ctx.cwd, file) || file };
  // v0.35.72: the transaction snapshot closes the crash window between the
  // markdown projection and the append-only state ledger. A later restart
  // adopts it only when it is newer than the last committed state line.
  // Issue #63: each stage that can refuse records WHY, so a fail-closed
  // caller (the auditor cursor) can report the stage and errno instead of a
  // bare "could not be saved". A wrapped step that threw is identified by
  // the persistence-failure record changing across the call.
  const thrownSince = (before: ReturnType<typeof lastPersistenceFailure>) => {
    const after = lastPersistenceFailure();
    return after && after !== before ? { what: after.what, error: after.error, code: after.code } : {};
  };
  const beforeTransaction = lastPersistenceFailure();
  const transactionLanded = writeGoalStateTransaction(ctx.cwd, { ...state, goal: nextGoal });
  if (!transactionLanded) {
    noteGoalUpdateFailure(stateRootPending() ? "state-root-pending" : "transaction", thrownSince(beforeTransaction));
    ctx.ui.notify("Goal update was not persisted — the durable goal transaction could not be written. Fix .pi-glla storage and retry.", "warning");
    return false;
  }
  const beforeMarkdown = lastPersistenceFailure();
  writeGoalMd(ctx.cwd, nextGoal);
  const markdownWriteFailure = thrownSince(beforeMarkdown);
  state.goal = nextGoal;
  if (statusChanged) clearToolActivityState();
  const beforeJournal = lastPersistenceFailure();
  const stateLanded = persistState(ctx);
  const journalFailure = thrownSince(beforeJournal);
  const mdCheck = goalMarkdownLandedCheck(ctx.cwd, nextGoal);
  const mdLanded = mdCheck === null;
  if (!stateLanded) noteGoalUpdateFailure("journal", journalFailure);
  else if (mdCheck) noteGoalUpdateFailure(markdownWriteFailure.what ? "markdown-write" : mdCheck.stage, markdownWriteFailure.what ? markdownWriteFailure : mdCheck);
  if (stateLanded && mdLanded) {
    clearGoalStateTransaction(ctx.cwd);
    // v0.39.x audit: durability is the return contract — a ledger failure
    // must not report success to gates that depend on it.
    return true;
  }
  // If control reaches here the transaction DID land (line above returns when
  // it did not), so the update is durably committed even though the JSONL or
  // markdown projection is incomplete. The transaction is the projection a
  // restart adopts, so it stays; RAM keeps the new goal for the same reason.
  ctx.ui.notify("Goal update committed to the durable recovery snapshot, but the journal/markdown projection is incomplete. The restart projection carries the update; repair .pi-glla storage before resuming.", "warning");
  return false;
}

// v0.29.6: stacked-state auto-arbitration (user directive: "auto archive /
// wipe extra goals/loops/lists … make sure that we only have one"). Dirty
// pre-guard states can persist a live loop AND a live goal; the 0.28.21
// decision picker asked the user to arbitrate artifacts they didn't
// remember at every pi start. Now deterministic: MOST RECENT ACTIVITY
// keeps the slot; the loser is ARCHIVED (recoverable), never wiped. The
// queued list is a backlog, not a live artifact — untouched.
function autoArbitrateStackedState(ctx: ExtensionContext): void {
  const loop = state.loop?.active ? state.loop : undefined;
  const goal = state.goal && state.goal.status !== "complete" && state.goal.status !== "aborted" ? state.goal : undefined;
  if (!loop || !goal) return; // at most one live artifact — the invariant holds
  const lastMeasure = loop.history.length > 0 ? loop.history[loop.history.length - 1] : undefined;
  const loopMs = Date.parse(lastMeasure?.at ?? loop.startedAt ?? "") || 0;
  const goalMs = Date.parse(goal.updatedAt ?? goal.createdAt ?? "") || 0;
  const keepGoal = goalMs > loopMs; // tie → the loop keeps the slot (0.28.21 default)
  appendLedger(ctx.cwd, "stacked_state_auto_arbitrated", {
    kept: keepGoal ? "goal" : "loop",
    goalId: goal.id,
    goalMs,
    loopMs,
    loopIteration: loop.iteration,
    loopTarget: loop.target.slice(0, 120),
  });
  if (keepGoal) {
    // Same shape as /loop stop: the loop record stays in state (inactive)
    // with an honest reason — /loop status still shows it.
    replaceState({ ...state, loop: { ...loop, active: false, stopReason: "auto-arbitrated on session load: the goal was more recent (one active thing)" } });
    persistState(ctx);
  } else {
    const stopReason = "auto-arbitrated on session load: the loop was more recent (one active thing)";
    const goalRecap = compactTerminalCompletionSummary({
      goal,
      status: "aborted",
      stopReason,
      archivePath: path.relative(ctx.cwd, archivedGoalPath(ctx.cwd, goal.id)) || archivedGoalPath(ctx.cwd, goal.id),
    });
    if (!archiveCurrentGoal(ctx, "aborted", stopReason)) {
      ctx.ui.notify("Stacked state could not be auto-arbitrated safely because the older goal archive failed; both live records were preserved.", "warning");
      return;
    }
    const loopRecap = keepGoal && state.loop
      ? compactLoopCompletionSummary({ ...state.loop, historyLength: state.loop.history.length })
      : undefined;
    ctx.ui.notify(
      `Stacked state auto-arbitrated (one active thing): kept the loop — more recent activity — and archived the goal (${goal.id}).\nGoal recap: ${goalRecap}${loopRecap ? `\nLoop recap: ${loopRecap}` : ""} Recoverable: /loop status · .pi-glla/archive/ · /glla wipe for a clean slate.`,
      "info",
    );
    return;
  }
  const loopRecap = keepGoal && state.loop
    ? compactLoopCompletionSummary({ ...state.loop, historyLength: state.loop.history.length })
    : undefined;
  ctx.ui.notify(
    `Stacked state auto-arbitrated (one active thing): kept the goal — more recent activity — and archived the loop (iter ${loop.iteration}, best ${loop.bestValue ?? "n/a"}).${loopRecap ? `\nLoop recap: ${loopRecap}` : ""} Recoverable: /loop status · .pi-glla/archive/ · /glla wipe for a clean slate.`,
    "info",
  );
}

/** v0.31.0: /list audit completion fan-out — read the audit findings file,
 * queue every OPEN finding as its own list item (severity-sorted, deduped
 * against the live queue), present DECIDE findings without queueing them.
 * Confirm-gated like every bulk import (v0.23.7: the user reads what lands
 * in the queue) unless autoAcceptDrafts is enabled; a decline leaves the
 * findings open for a later re-run.
 * v0.34.20: this detached operation retains only cwd + generation. Every
 * context use after the confirmation await must come from the fresh session.
 */
async function fanOutListAuditFindings(cwd: string, generation: number): Promise<void> {
  let md = "";
  try {
    md = fs.readFileSync(path.join(piGlaDir(cwd), "audit-loop", "findings.md")).toString("utf8");
  } catch {
    /* no findings file — the audit was clean or never wrote */
  }
  const { open, decisions } = parseAuditFindingsForFanout(md);
  // v0.34.129: dedupe against each live queue item by the canonical finding
  // text, not by searching one joined blob for the finding's first 60
  // chars. A distinct finding can legitimately have that prefix inside a
  // longer objective; the old substring check silently dropped it.
  // The comparison runs against the STORED form: enqueueItems parses the
  // fan-out text through parseListItemDeclaration, which splits the
  // "— Done when:" tail into the verification contract. Comparing the
  // unparsed text (with the tail) can never match a stored objective.
  // Exact equality (not startsWith) keeps prefix-collisions out: finding
  // A ("fix X") must not shadow finding B ("fix X thoroughly").
  const queuedObjectives = listQueue()
    .map((i: any) => typeof i?.objective === "string" ? i.objective : "")
    .filter(Boolean);
  const isQueuedFinding = (finding: AuditFindingLine): boolean => {
    const storedForm = parseListItemDeclaration(listAuditFanoutItemText(finding.text)).objective;
    return queuedObjectives.some((objective: string) => objective === storedForm);
  };
  const alreadyQueued = open.filter(isQueuedFinding).length;
  const eligible = open.filter((f) => !isQueuedFinding(f));
  // v0.32.0: cap one fan-out — a runaway findings file must not enqueue
  // hundreds of items on a single Confirm. Keep cap-deferred findings
  // separate from true queue dedupes so the ledger and UI stay truthful.
  const fresh = eligible.slice(0, 50);
  const deferredByCap = eligible.length - fresh.length;
  const current = freshCtxForGeneration(generation);
  if (!current) return;
  // v0.33.3: DECIDE findings are RAISED TO THE USER as real questions
  // (hegemon 2026-07-31: a truncated notify left the user typing "decide
  // what" into the void). The orchestrator can't call ask_user_question —
  // the agent can — so the full untruncated findings go to the agent as a
  // steer with the raise + record protocol. Fires BEFORE the queueing
  // early-returns below: decisions need answers even when nothing new
  // queued or the fan-out was declined.
  if (decisions.length > 0) {
    const decList = decisions.slice(0, 8).map((d, i) => `${i + 1}. ${d.slice(0, 500)}`).join("\n");
    if (safeSteerUser(current,
      `[DECIDE FINDINGS — user decisions needed] The audit surfaced ${decisions.length} DECIDE finding(s) — direction calls only the user can make (a decision is not a task, so they were NOT queued):\n${decList}\nRaise them to the user NOW with ask_user_question — one question per finding, options from the finding's own two sides plus "Defer" (prose numbered list if ask_user_question is unavailable; Esc = Defer). Then record every answer in ${AUDIT_FINDINGS_REL}: replace the "- [?]" line with "- [x] DECIDED: <what was chosen> (<date>)" (or "- [x] DEFERRED") so it stops re-surfacing, and queue any chosen work with list_add — do NOT start the work inline.`))
      appendLedger(cwd, "list_audit_decisions_raised", { decisions: decisions.length });
  }
  const decideNote =
    decisions.length > 0
      ? ` ${decisions.length} DECIDE finding(s) need YOU — raising them as questions now (not queued — a decision is not a task).`
      : "";
  if (fresh.length === 0) {
    const afterDecision = freshCtxForGeneration(generation);
    if (!afterDecision) return;
    afterDecision.ui.notify(
      open.length > 0
        ? `Audit collected ${open.length} open finding(s) — all already queued.${decideNote}`
        : `Audit complete — no open findings; the project is clean, nothing to queue.${decideNote}`,
      "info",
    );
    appendLedger(cwd, "list_audit_fanout_empty", { open: open.length, decisions: decisions.length });
    return;
  }
  const preview = fresh.map((f, i) => `  ${i + 1}. ${f.text.slice(0, 110)}`).join("\n");
  const beforeConfirm = freshCtxForGeneration(generation);
  if (!beforeConfirm) return;
  // v0.34.29: autoAcceptDrafts is explicit pre-consent for generated list
  // batches too. Keep the normal confirmation for users who have not opted
  // in; the project override wins through loadSettings(cwd).
  const autoAccepted = beforeConfirm.hasUI && loadSettings(cwd).autoAcceptDrafts === true;
  let confirmed = true;
  if (beforeConfirm.hasUI && !autoAccepted) {
    try {
      confirmed = await beforeConfirm.ui.confirm(`Queue ${fresh.length} audit finding(s) as list items?`, preview);
    } catch {
      confirmed = false;
    }
  }
  // A confirm result from an old session is not consent for the replacement.
  const afterConfirm = freshCtxForGeneration(generation);
  if (!afterConfirm) return;
  if (!confirmed) {
    appendLedger(cwd, "list_audit_fanout_declined", { findings: fresh.length });
    afterConfirm.ui.notify(`Fan-out declined — the findings stay open in ${AUDIT_FINDINGS_REL}; /list audit re-queues them any time.`, "info");
    return;
  }
  const n = enqueueItems(afterConfirm, fresh.map((f) => listAuditFanoutItemText(f.text)), "list audit fan-out");
  appendLedger(cwd, "list_audit_fanout", {
    queued: n,
    alreadyQueued,
    deferredByCap,
    decisions: decisions.length,
    autoAccepted,
  });
  afterConfirm.ui.notify(
    `Queued ${n} finding(s) — the list drains them fix by fix, each with its own audited commit.${alreadyQueued > 0 ? ` (${alreadyQueued} already queued.)` : ""}${deferredByCap > 0 ? ` ${deferredByCap} more held by the 50-item cap; rerun /list audit to queue them.` : ""}${autoAccepted ? " Auto-accepted by autoAcceptDrafts." : ""}${decideNote}`,
    "info",
  );
}

/** Durable settlement operations are injectable without copying the state owner. */
export interface SettlementPersistence {
  writeArchiveIntent: typeof writeArchiveIntent;
  clearArchiveIntent: typeof clearArchiveIntent;
  updateArchiveIntentPhase: typeof updateArchiveIntentPhase;
  finalizeArchiveIntent: typeof finalizeArchiveIntent;
  persistApprovalRender: typeof persistApprovalRender;
  persistState: (ctx: ExtensionContext) => boolean;
}

const settlementPersistence: SettlementPersistence = {
  writeArchiveIntent, clearArchiveIntent, updateArchiveIntentPhase,
  finalizeArchiveIntent, persistApprovalRender, persistState,
};

export interface GoalSettlementBoundary {
  archiveCurrentGoal: typeof archiveCurrentGoal;
}

export function createGoalSettlementBoundary(overrides: Partial<SettlementPersistence> = {}): GoalSettlementBoundary {
  const persistence = { ...settlementPersistence, ...overrides };
  return {
    archiveCurrentGoal: (ctx, status, reason, patch, opts) =>
      archiveCurrentGoal(ctx, status, reason, patch, opts, persistence),
  };
}

/** A stored approval cannot waive unfinished work. Clear its settlement claim
 * and return to rework, rather than misreporting this as an archive I/O error.
 * Preserve an explicit paused hold; all state changes use the normal transaction. */
export function refuseUnfinishedCompletion(ctx: ExtensionContext): boolean {
  const goal = state.goal;
  const open = goal?.taskList ? collectOpenTasks(goal.taskList) : [];
  if (!goal || !open.length) return false;
  const held = goal.status === "paused";
  const persisted = updateGoal({
    status: held ? "paused" : "active",
    pendingCompletion: undefined,
    pendingTasks: open.slice(0, 5).map(task => `${task.id}: ${task.title} remains unfinished; a deferral does not waive it.`),
  }, ctx);
  appendLedger(ctx.cwd, "settlement_unfinished_work_refused", { goalId: goal.id, open, persisted });
  ctx.ui.notify(formatOpenTaskRefusal(open), "warning");
  if (persisted && !held) scheduleLoopTick(ctx);
  return true;
}

export function archiveCurrentGoal(
  ctx: ExtensionContext,
  status: Status,
  stopReason?: string,
  patch: Partial<Pick<Goal, "auditHistory" | "completionSummary" | "pendingTasks">> = {},
  // v0.38.50: agent-structured finding groups ride the audited claim into
  // the archive rich section only — abort/wip paths omit it (flat fallback).
  // v0.38.52: same for the gate inventory.
  opts?: { findingGroups?: FindingGroup[]; gateRows?: GateRow[]; gateReceipts?: MechanicalGateReceipt[]; priorCompletionSummary?: string; replacementGoalId?: string; terminalRender?: { goalId: string; objective: string; chatLines: string[] } },
  persistence: SettlementPersistence = settlementPersistence,
): boolean {
  const { writeArchiveIntent, clearArchiveIntent, updateArchiveIntentPhase,
    finalizeArchiveIntent, persistApprovalRender, persistState } = persistence;
  if (!state.goal) return false;
  if (status !== "complete" && status !== "aborted") return false;
  if (stateRootPending()) {
    ctx.ui.notify("Could not archive the goal — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
    return false;
  }
  const goal = state.goal;
  if (!isSafePersistedId(goal.id)) {
    ctx.ui.notify("Could not archive the goal — its persisted id is invalid, so no filesystem path was used. Repair the state before retrying.", "warning");
    return false;
  }
  // Final common fence, including manual and recovered approved settlements:
  // old deferral stamps and a previously written verdict cannot waive work.
  if (status === "complete" && refuseUnfinishedCompletion(ctx)) return false;
  const pendingAttemptId = goal.pendingCompletion?.attemptId;
  const target = archivedGoalPath(ctx.cwd, goal.id);
  const archivePath = path.relative(ctx.cwd, target) || target;
  const terminalBase: Goal = {
    ...goal,
    ...patch,
    status,
    archivedPath: archivePath,
    stopReason,
    // A cancelled/archived goal cannot accept a late detached worker result.
    pendingCompletion: undefined,
    // A successful terminal approval resolves any prior aggressive TODOs;
    // retaining them in the archive would make a closed objective look
    // unfinished. Aborted records may retain their last TODO projection.
    pendingTasks: status === "complete" ? undefined : (patch.pendingTasks ?? goal.pendingTasks),
  };
  // v0.36.0: every terminal archive gets a useful six-label recap. Valid
  // caller-authored recaps remain verbatim; missing/generic/incomplete claims
  // are replaced with facts already captured in durable GLLA state. This is
  // deliberately centralized here because complete, abort, cancel, impossible,
  // auto-drop, and already-shipped paths all pass through the archive fence.
  const summaryResolution = resolveCompletionSummary({
    goal: terminalBase,
    status,
    stopReason,
    archivePath,
    cwd: ctx.cwd,
  }, terminalBase.completionSummary);
  const terminalGoal: Goal = {
    ...terminalBase,
    completionSummary: summaryResolution.summary,
  };
  const md = renderGoalMarkdown(terminalGoal);
  // Field 20260911_* (rich terminal voice): the archive is for humans —
  // it carries the same rich markdown as chat over the verbatim
  // six-label machine record. Built from the terminal goal AFTER the
  // summary fence resolves, so chat and archive cannot disagree.
  const richSection = buildRichArchiveSection(terminalGoal, status, archivePath, opts?.findingGroups, opts?.gateRows, opts?.priorCompletionSummary ?? goal.pendingCompletion?.priorCompletionSummary, opts?.gateReceipts ?? goal.pendingCompletion?.gateReceipts);
  const richMd = `${md}\n## Terminal summary\n\n${richSection.join("\n")}\n`;
  // An existing same-id archive is an immutable fence. Check it before
  // publishing an intent so an unrelated/sentinel winner can never make the
  // startup reconciler terminalize this live goal.
  let archiveFence = false;
  // v0.39.54 (field eve 2026-10-25): distinguish "another writer's archive"
  // from "THIS goal's own terminal record left behind by a crash between
  // archive publication and the state append". The name alone cannot tell them
  // apart (the path is derived from the goal id), so inspect the CONTENT: only
  // a record that names this goal as its File AND carries a terminal status is
  // this goal's own finished archive. A sentinel or foreign file still fences.
  //
  // Without this the goal becomes permanently un-closable: /glla wipe re-fences
  // on every attempt, the archive already claims `complete`, and the live item
  // stays paused forever with no route out.
  let archiveIsOurs = false;
  if (fs.existsSync(target)) {
    try {
      const existing = fs.readFileSync(target).toString("utf8");
      const namesThisGoal = existing.includes(`**File**: \`${goal.id}.md\``);
      const terminalRecord = /^\*\*Status\*\*: (complete|aborted)\s*$/m.test(existing);
      archiveIsOurs = namesThisGoal && terminalRecord;
    } catch { archiveIsOurs = false; }
  }
  if (fs.existsSync(target) && !archiveIsOurs) {
    archiveFence = true;
    appendLedger(ctx.cwd, "faulty_objective_archive_fence", {
      goalId: goal.id,
      where: "archiveCurrentGoal",
      archive: target,
    });
    ctx.ui.notify(`Could not archive ${goal.policy === "list" ? "the list item" : "the goal"} — an existing archive was preserved and the live objective was kept open; no terminal state was recorded. Fix the project disk and retry.`, "warning");
    return false;
  }
  // v0.36.1: journal the terminal projection BEFORE either file can be
  // published. A fresh lifecycle boundary can now finish the operation after
  // a kill at archive publication, state persistence, or active-md cleanup.
  if (!writeArchiveIntent(ctx.cwd, {
    goalId: goal.id,
    status,
    stopReason,
    terminalGoal,
    phase: "prepared",
    ...(opts?.terminalRender ? { terminalRender: opts.terminalRender } : {}),
  })) {
    ctx.ui.notify(`Could not archive ${goal.policy === "list" ? "the list item" : "the goal"} — the durable archive intent could not be written, so the live objective was kept open.`, "warning");
    return false;
  }
  // Create the destination without replacing an archive that may win a race.
  // A temp file plus a hard link gives us an exclusive final name without
  // renameSync's replacement semantics.
  const archived = runPersistStep("archiveCurrentGoal", () => {
    ensureDirs(ctx.cwd);
    // Audit 2026-09-06: randomUUID instead of Math.random — temp names
    // must not be guessable by a sibling writer (the wx flag already
    // mitigates, this removes the predictability too).
    // v0.39.54: this goal's own archive is already durable (the crash left the
    // state append undone, not the file). Republishing it would either fail
    // EEXIST or overwrite a finished record, so treat the existing file as the
    // published half and continue to the state append below — that append is
    // the only step the interrupted terminalization still owes.
    if (archiveIsOurs) return true;
    const temp = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, richMd, { encoding: "utf-8", flag: "wx" });
      fs.linkSync(temp, target);
      return true;
    } catch (err) {
      // Another writer can create the final archive after the existsSync
      // check. Treat that EEXIST as the same archive fence, never as a cue
      // to overwrite the winner.
      if ((err as NodeJS.ErrnoException).code === "EEXIST" && fs.existsSync(target)) {
        archiveFence = true;
        return false;
      }
      throw err;
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  }) === true;
  if (!archived) {
    // If a race created a winner after the preflight check, discard only this
    // operation's intent. The winner remains byte-for-byte untouched and the
    // live goal remains retryable.
    clearArchiveIntent(ctx.cwd);
    if (archiveFence) {
      appendLedger(ctx.cwd, "faulty_objective_archive_fence", {
        goalId: goal.id,
        where: "archiveCurrentGoal",
        archive: target,
      });
    }
    ctx.ui.notify(`Could not archive ${goal.policy === "list" ? "the list item" : "the goal"} — ${archiveFence ? "an existing archive was preserved and" : "the"} live objective was kept open; no terminal state was recorded. Fix the project disk and retry.`, "warning");
    return false;
  }
  updateArchiveIntentPhase(ctx.cwd, "published");
  // Destructive lifecycle cleanup belongs after the archive is durable AND
  // the terminal state snapshot below lands. A failed state append leaves the
  // intent + archive as the recoverable pair and keeps the active projection.
  const stateBeforeArchive: State = { ...state, goal };
  replaceState({
    ...state,
    goal: terminalGoal,
  });
  if (pendingAttemptId) {
    // Drop the ephemeral widget projection immediately; the detached worker
    // may still emit a final callback while its SIGTERM is settling.
    latestAuditProgress = null;
    if (ownsDetachedAudit(sessionGeneration, goal.id, pendingAttemptId)) {
      completionAuditInFlight = false;
      completionAuditGeneration = null;
    }
    cancelDetachedGoalCompletionAuditor(ctx.cwd, pendingAttemptId);
  }
  if (state.mainModelRecovery?.kind === "goal" && state.mainModelRecovery.owner?.kind !== 'chat') {
    clearMainModelRecoveryTimer();
    state.mainModelRecovery = undefined;
    mainModelAbortForRecovery = false;
  }
  if (summaryResolution.usedFallback) {
    appendLedger(ctx.cwd, "completion_summary_fallback", {
      goalId: goal.id,
      status,
      reason: summaryResolution.reason,
      rawExcerpt: summaryResolution.raw?.slice(0, 500),
      source: "durable-terminal-state",
    });
  }
  appendLedger(ctx.cwd, "goal_archived", { goalId: goal.id, status, stopReason, objective: goal.objective.slice(0, 300) });
  // v0.38.63 (field 032245): verified-done work needs no repair. Void
  // queued repair items targeting this goal (disk + memory) before the
  // terminal state lands, or the completion cascade wakes a bogus
  // "Repair the blocked goal..." item right after the close. Centralized
  // here because every completion path (detached audit, inline/provider-
  // retry, manual verify) funnels through this archive fence. Aborts keep
  // their queue — only a completion verdict moots a repair.
  if (status === "complete") {
    const mootRepairs = (state.list ?? []).filter((item) => item.repairTarget?.id === goal.id);
    if (mootRepairs.length > 0) {
      const voided: string[] = [];
      const voidFailed: string[] = [];
      for (const item of mootRepairs) {
        const deleted = deleteQueueItemFileResult(ctx.cwd, item.id);
        if (!deleted.failed) voided.push(item.id);
        else voidFailed.push(item.id);
      }
      if (voided.length > 0) {
        replaceState({ ...state, list: (state.list ?? []).filter((item) => !voided.includes(item.id)) });
      }
      appendLedger(ctx.cwd, "faulty_objective_repair_voided_on_approval", {
        goalId: goal.id,
        voided,
        ...(voidFailed.length > 0 ? { voidFailed } : {}),
      });
    }
  }
  const terminalStateLanded = persistState(ctx);
  if (!terminalStateLanded) {
    replaceState(stateBeforeArchive);
    ctx.ui.notify(`Archive published for ${goal.policy === "list" ? "the list item" : "the goal"}, but the terminal state could not be persisted. The live objective remains open and startup recovery will retry safely.`, "warning");
    return false;
  }
  // The terminal archive is a lifecycle boundary even when the next item is
  // not activated. Drop a lost tool call before any successor can inherit it.
  clearToolActivityState();
  updateArchiveIntentPhase(ctx.cwd, "state-persisted");
  if (!finalizeArchiveIntent(ctx.cwd, goal.id, render => persistApprovalRender(ctx.cwd, render))) {
    ctx.ui.notify(`Archive committed for ${goal.policy === "list" ? "the list item" : "the goal"}, but active-file cleanup is pending. The durable intent remains for the next recovery boundary.`, "warning");
  }
  releaseContinuationDispatchStandDown();
  clearDispatchRecord(ctx.cwd);
  clearContinuationTimer();
  clearContinuationStartWatchdog();
  clearQueueStuckProbe();
  postCompactResumeOwed = false; // v0.33.1: the dead goal's compact debt/resync dies with it
  postCompactResyncPending = false;
  if (state.postCompactRecovery) replaceState({ ...state, postCompactRecovery: undefined });
  // v0.34.120: archive is the durable history; a terminal goal must not
  // remain in the live slot and make the user cancel a finished card. Keep
  // the archive markdown (including completionSummary) as the final record,
  // and clear the slot only after any list cascade/reviewer work below has
  // had a chance to choose a successor.
  const closeArchivedSlot = () => {
    // A replacement's transaction can recover over this exact archive row.
    // Do not erase the witness with an intermediate unbound null snapshot.
    if (state.goal?.id !== goal.id || opts?.replacementGoalId) return;
    // v0.35.72: the completion notification is the single live-session
    // outcome surface. Clear the legacy lastOutcome field so an upgrade or a
    // stale state line cannot repaint a second "done" row after archival;
    // the archive and ledger retain the full durable history.
    replaceState({
      ...state,
      goal: null,
      lastOutcome: undefined,
    });
    persistState(ctx);
  };
  // Loop 2: a list-sourced goal COMPLETED → auto-activate the next item.
  // Aborts are user actions (/list next, /goal cancel, list_activate) which
  // pick their own next step — auto-advancing on abort double-activates
  // (v0.2.0 bug: bare /list next silently consumed TWO items, found by the
  // pick-any-item verification in v0.10.0).
  if (goal.policy === "list" && status === "complete") {
    // v0.34.81 (LIGHT parent/child): if the completed child was the last
    // open subtask of a parent group, CASCADE CLOSE the parent. Runs BEFORE
    // the advance so the scan-skip in activateNextListItem sees the updated
    // queue (otherwise a parent whose last child just closed could be
    // re-scanned as a group with children still queued — it would not, but
    // the ordering is the right discipline: every list-complete consequence
    // of THIS goal settles before the next goal is chosen). The parent is
    // a queue item (never a Goal), so closing it means removing it from
    // the queue + deleting its disk sidecar + ledger entry. The reviewer
    // fires on the CHILD's completion (its archive md is the audit unit);
    // no synthetic goal archive is written for the group — the ledger
    // record is the durable trace.
    let groupCloseBlocked = false;
    if (goal.parentId) {
      const pid = goal.parentId;
      if (groupOpenChildren(pid) === 0) {
        const queue = listQueue();
        const parent = queue.find((c: any) => c.id === pid);
        if (parent) {
          const sidecar = deleteQueueItemFileResult(ctx.cwd, pid);
          if (sidecar.failed) {
            groupCloseBlocked = true;
            appendLedger(ctx.cwd, "list_group_close_sidecar_delete_failed", { parentId: pid, path: sidecar.path });
            ctx.ui.notify(`Group remains queued — its durable sidecar could not be removed. Fix disk access and retry the group close.`, "warning");
          } else {
          appendLedger(ctx.cwd, "list_group_closed", {
            parentId: pid,
            parentObjective: parent.objective,
            closedVia: goal.objective,
          });
          replaceState({ ...state, list: queue.filter((c: any) => c.id !== pid) });
          ctx.ui.notify(`Group closed: "${displaySlice(parent.objective, 80)}" — all subtasks complete.`, "info");
          }
        }
      }
    }
    // v0.31.0: a /list audit collection item completed → fan the open
    // findings out into the queue (async — Confirm-gated). When the queue
    // was empty, enqueueItems activates the first fix itself, so the
    // list-complete / reviewer noise below must NOT fire for this item.
    // A parent whose sidecar deletion failed is still durable work. Do not
    // auto-advance and reinterpret that parent as an ordinary runnable item;
    // explicit cleanup/activation can retry after storage recovers.
    if (groupCloseBlocked) {
      postCompletionSettleUntil = 0;
      closeArchivedSlot();
      return true;
    }
    const isListAuditCollect = goal.objective.includes(LIST_AUDIT_COLLECT_MARKER);
    // v0.34.7: the float gets a catch — ANY rejection here used to become
    // an uncaughtException and kill pi (darklord 2026-08-01).
    if (isListAuditCollect) {
      const fanoutCwd = ctx.cwd;
      const fanoutGeneration = sessionGeneration;
      void fanOutListAuditFindings(fanoutCwd, fanoutGeneration).catch((err) => {
        appendLedger(fanoutCwd, "list_audit_fanout_error", { error: String(err).slice(0, 200) });
      });
    }
    // v0.34.104 ([Image-#1]): arm the settle window BEFORE activation. The
    // successor schedules its first continuation inside activateNextListItem;
    // arming afterward created a same-timestamp dispatch race that defeated
    // the intended completion-acknowledgement delay.
    postCompletionSettleUntil = Date.now() + LIST_COMPLETION_SETTLE_MS;
    const advanced = activateNextListItem(ctx);
    if (advanced) {
      appendLedger(ctx.cwd, "list_completion_settle_armed", {
        goalId: goal.id,
        settleMs: LIST_COMPLETION_SETTLE_MS,
        nextObjective: state.goal?.objective?.slice(0, 120),
      });
    } else {
      postCompletionSettleUntil = 0;
    }
    // v0.26.0: the queue just EMPTIED on a completion → list-complete.
    // v0.38.105 (field 2026-09-29, dracon-system): a REFUSED activation is
    // not an empty queue — without the length check a blocked head (repair
    // promoted, retry exhausted) cried "List complete" with items waiting.
    if (!advanced && !isListAuditCollect && listQueue().length === 0) {
      fireReviewer(ctx, { kind: "list", goalId: goal.id, objective: goal.objective, terminal: "goal-complete" });
      // v0.29.0: the well ran dry — point at the project-audit loop. A
      // suggestion, not an action: consent, never auto-start (v0.28.28).
      ctx.ui.notify("List complete. /loop audit to sweep the project for the next batch of work.", "info");
    }
    closeArchivedSlot();
    return true;
  }
  // v0.26.0: a /goal (non-list) reached a terminal state → maybe fire.
  if (goal.policy !== "list") {
    // A queue that was already waiting belongs to the user's work plan. A
    // successful standalone completion therefore hands off automatically;
    // only reviewer items created by this completion remain subject to their
    // existing autoResume gate. Do this before fireReviewer so a reviewer
    // cannot double-activate the same queue head.
    const waitingBeforeHandoff = state.list?.length ?? 0;
    if (status === "complete") handoffCompletedGoalToWaitingList(ctx, goal, waitingBeforeHandoff);
    fireReviewer(ctx, { kind: "goal", goalId: goal.id, objective: goal.objective, terminal: status === "complete" ? "goal-complete" : status === "aborted" ? "goal-aborted" : "goal-paused" });
  }
  closeArchivedSlot();
  return true;
}

/**
 * A completed standalone goal may have a list waiting behind it. The list is
 * a work plan, not a prompt for the user to advance one item at a time: once
 * the prior goal has reached its terminal archive, hand the live surface to
 * the queued head and apply the same bounded completion-settle window used by
 * list-to-list completion. Aborts deliberately do not enter this path.
 */
function handoffCompletedGoalToWaitingList(ctx: ExtensionContext, completedGoal: Goal, waitingCount: number): boolean {
  if (waitingCount <= 0 || completedGoal.policy === "list" || state.goal?.id !== completedGoal.id) return false;
  postCompletionSettleUntil = Date.now() + LIST_COMPLETION_SETTLE_MS;
  const advanced = activateNextListItem(ctx);
  if (!advanced) {
    postCompletionSettleUntil = 0;
    return false;
  }
  appendLedger(ctx.cwd, "goal_completion_list_handoff", {
    goalId: completedGoal.id,
    nextGoalId: state.goal?.id,
    nextObjective: state.goal?.objective?.slice(0, 120),
    waitingBefore: waitingCount,
  });
  appendLedger(ctx.cwd, "list_completion_settle_armed", {
    goalId: completedGoal.id,
    settleMs: LIST_COMPLETION_SETTLE_MS,
    nextObjective: state.goal?.objective?.slice(0, 120),
    sourcePolicy: completedGoal.policy,
  });
  return true;
}

/**
 * Route an auditor IMPOSSIBLE verdict or a list auto-drop through the one
 * terminal archive fence. Callers capture the returned recap for their final
 * notification, while the archive itself keeps the complete multi-line text
 * and the independent auditor history.
 */
function terminalizeImpossibleGoal(
  ctx: ExtensionContext,
  stopReason: string,
  auditHistory?: Goal["auditHistory"],
): { archived: boolean; summary: string } {
  const goal = state.goal;
  if (!goal) return { archived: false, summary: "not recorded" };
  const factsGoal = auditHistory ? { ...goal, auditHistory } : goal;
  const archiveTarget = archivedGoalPath(ctx.cwd, goal.id);
  const archivePath = path.relative(ctx.cwd, archiveTarget) || archiveTarget;
  const summary = resolveCompletionSummary({
    goal: { ...factsGoal, status: "aborted", stopReason },
    status: "aborted",
    stopReason,
    archivePath,
    cwd: ctx.cwd,
  }, factsGoal.completionSummary).summary;
  const archived = archiveCurrentGoal(ctx, "aborted", stopReason, auditHistory ? { auditHistory } : {});
  return { archived, summary };
}

/** v0.34.21: durable completion-audit lifecycle helpers. A claim without
 * an explicit phase is legacy state and is treated as recovery-pending after
 * a fresh lifecycle event; it is never silently presented as an active run. */


/* Runtime globals: preserve the old monolith lexical links across extracted modules. */
defineGoalRuntimeGlobal("escalateStallNow", { get: () => escalateStallNow });
defineGoalRuntimeGlobal("heartbeatStaleStreak", { get: () => heartbeatStaleStreak, set: (v) => { heartbeatStaleStreak = v as any; } });
defineGoalRuntimeGlobal("iterationCounter", { get: () => iterationCounter, set: (v) => { iterationCounter = v as any; } });
defineGoalRuntimeGlobal("toolCallsThisTurn", { get: () => toolCallsThisTurn, set: (v) => { toolCallsThisTurn = v as any; } });
defineGoalRuntimeGlobal("consecutiveErrorIterations", { get: () => consecutiveErrorIterations, set: (v) => { consecutiveErrorIterations = v as any; } });
defineGoalRuntimeGlobal("consecutiveAbortIterations", { get: () => consecutiveAbortIterations, set: (v) => { consecutiveAbortIterations = v as any; } });
defineGoalRuntimeGlobal("abortedStandDown", { get: () => abortedStandDown, set: (v) => { abortedStandDown = v as any; } });
defineGoalRuntimeGlobal("scheduleSessionTimeout", { get: () => scheduleSessionTimeout });
defineGoalRuntimeGlobal("clearSessionOwnedTimers", { get: () => clearSessionOwnedTimers });
defineGoalRuntimeGlobal("isActionableGoal", { get: () => isActionableGoal });
defineGoalRuntimeGlobal("freshCtx", { get: () => freshCtx });
defineGoalRuntimeGlobal("freshCtxForGeneration", { get: () => freshCtxForGeneration });
defineGoalRuntimeGlobal("scheduleProviderRetryForSession", { get: () => scheduleProviderRetryForSession });
defineGoalRuntimeGlobal("handleMainModelAgentEnd", { get: () => handleMainModelAgentEnd });
defineGoalRuntimeGlobal("createGoal", { get: () => createGoal });
defineGoalRuntimeGlobal("persistState", { get: () => persistState });
defineGoalRuntimeGlobal("shortObj", { get: () => shortObj });
defineGoalRuntimeGlobal("displaySlice", { get: () => displaySlice });
defineGoalRuntimeGlobal("goalNoun", { get: () => goalNoun });
defineGoalRuntimeGlobal("activeGoalCommand", { get: () => activeGoalCommand });
defineGoalRuntimeGlobal("activeGoalRoot", { get: () => activeGoalRoot });
defineGoalRuntimeGlobal("activeGoalSurfaceCommand", { get: () => activeGoalSurfaceCommand });
defineGoalRuntimeGlobal("activeGoalStatusCommand", { get: () => activeGoalStatusCommand });
defineGoalRuntimeGlobal("recoverySurfaceCommand", { get: () => recoverySurfaceCommand });
defineGoalRuntimeGlobal("notifyPersistenceState", { get: () => notifyPersistenceState });
defineGoalRuntimeGlobal("setGoal", { get: () => setGoal });
defineGoalRuntimeGlobal("updateGoal", { get: () => updateGoal });
defineGoalRuntimeGlobal("autoArbitrateStackedState", { get: () => autoArbitrateStackedState });
defineGoalRuntimeGlobal("fanOutListAuditFindings", { get: () => fanOutListAuditFindings });
defineGoalRuntimeGlobal("terminalizeImpossibleGoal", { get: () => terminalizeImpossibleGoal });

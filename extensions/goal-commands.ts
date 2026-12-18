/**
 * goal-commands.ts — command surface extracted from extensions/loops/goal.ts
 * (decomposition step 2, v0.34.110). Zero behavior change: moved bodies
 * byte-identical except `flags.<name>` accessors. One-way imports; deps
 * arrive via createGoalCommands.
 */

import { clearStaleMainModelRecovery, mainModelRecoveryActive } from "./goal-recovery.js";
import {
  TWEAK_CONFIRM_ACTION,
  TweakConfirmComponent,
  buildTweakConfirmBody,
  buildTweakRationaleBody,
  plainCardBody,
  type TweakConfirmInput,
} from "./confirm-draft.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderAgentsPanel, tailChildTranscript, TRANSCRIPT_HEADER_SCAN_MAX_BYTES } from "./goal-agents-panel.js";

import { state, replaceState } from "./goal-state.js";
import {
  decisionAutoSelectCandidate,
  decisionAutoSelectAdoptable,
  decisionAutoSelectCountdownMs,
  decisionOptionText,
  resolveDecisionAutoSelectMinutes,
} from "./decision-auto-select.js";
import {
  DEFAULT_TOKEN_LIMIT, DEFAULT_COMPACTION_TOKEN_THRESHOLD, Goal, ListItem, Status, appendLedger, archiveDir, archivedGoalPath, auditVerdictLabel, sanitizeProviderDisplayText,
  computeListDepthFromLedger, clearQueueItemFiles, deleteQueueItemFile, deleteQueueItemFileResult, extractVerificationContract, stripTweakProceduralTail, formatAuditLog, formatGoalAuditHistory, formatMainModelRecoveryStatus, queueItemSidecarCount, countTrailingDisapprovals,
  piGlaDir, queueItemPath, formatListDepth, goalArgsNeedDrafting, ledgerPath, newGoalId, nowIso, parseListImport, parseListItemDeclaration, readLedgerTail, countLiveDisapprovals,
  assignQueueOrder, compareQueueItems, readAuditLog, readQueueFromDisk, routeGoalArgs, routeListText, sanitizeDisplayText, sanitizeProviderAuditReport, statusLabel, waitingStatusLabel,
  visibleListPosition, visibleListPositions,
  writeQueueItemFile, type ModeCommand, type State, type AuditVerdict, type LedgerRecord, LIST_MUTATING_SUBCOMMANDS, SETTINGS_MUTATING_ACTIONS,
  releaseLoadHoldDurably, stateRootPending, readGoalStateTransaction, isPersistenceDegraded, isForbiddenModel, recheckPersistenceAfterRepair,
  isStaleApiError, supervisorPaused,
} from "./goal-loop-core.js";
// v0.38.99: the status surfaces name the durable audit lifecycle from the one
// projection the widget uses.
import { auditLifecycleProjection, fmtAge, isSettlingClaim } from "./audit-lifecycle.js";
import { clearDispatchRecord, dispatchRecordExists } from "./goal-loop-dispatch.js";
// unreleased (GitHub #62): /goal recover — read-only reconciliation of the live
// state against the saved markdown projections, with a round-trip-checked
// restore-as-new recipe. Pure renderer in its own module so tests drive it
// without a host session.
import {
  buildRestoreRecipe,
  classifySavedRecord,
  collectSavedGoalRecords,
  formatRecoveryInventory,
  savedRecordsOneLiner,
} from "./goal-recovery-inventory.js";
import type { AuditDisplayProgress } from "./goal-loop-display.js";
import { buildUiStatusCard } from './goal-loop-display.js';
import { recoveryLines } from './submission-recovery.js';
import { projectUiStatus } from './ui-status.js';
import { sanitizePauseProse } from './quota-retry.js';
import { currentUiStatusContext } from './loops/goal-ui.js';
import { auditorVerdictTally, fmtElapsed, formatVerdictTallySegment, buildWorkLifecycleSummary } from "./goal-loop-display.js";
import { goalWorkView, loopWorkView } from "./work-lifecycle.js";
import { reconcileBackgroundWait } from "./background-wait-runtime.js";
import { AUDIT_FINDINGS_REL, LOOP_AUDIT_MARKER, listAuditCollectTarget, projectAuditTarget } from "./goal-loop-forever.js";
import { buildLoopCompletionSummary, compactCompletionSummary, compactTerminalCompletionSummary } from "./completion-summary.js";
import { ProjectRollup, discoverGllaProjects, filterPremature, formatChallengesJson, formatChallengesTable, formatReliabilityJson, formatReliabilityTable, formatOutcomesJson, formatOutcomesTable, formatRollupJson, formatRollupTable, rollupProject } from "./goal-loop-stats.js";
import { OVERRIDABLE_AGENT_TYPES, resolveEffectiveSubagentModel } from "./goal-loop-subagents.js";
import { Settings, globalSettingsPath, loadSettings, projectSettingsPath, saveSettings, settingsProvenance, subagentFallbackRoleSources } from "./goal-settings.js";
import { resolveGllaStateDir } from "./glla-state-root.js";
import { resolveAuditorThinkingLevel } from "./auditor-thinking.js";
import { modelRef } from "./main-model-recovery.js";

// v0.39.30 (note.md # later Screenshot_20261011_192005): a manual resume
// adopts the model the user is retrying with. A persisted recovery cursor
// names the episode-creation model as `primary`; without a re-anchor the
// status card keeps reporting that obsolete ref
// (`model: primary <stale> · inherited from session`) while the resumed
// turn runs on the user's selection — and a committed-but-unreconciled
// `pendingModelSwitch` can re-drive setModel at the next probe, silently
// overriding the fresh selection. The explicit current selection wins:
// re-anchor primary/active to it, drop the obsolete switch intent, keep
// attempted/skipped (known-dead rungs stay visited), and give the new
// anchor a fresh same-model budget. A forbidden current selection is never
// adopted. Armed schedules (retryAt, failback probes) are left in place so
// the existing probe-then-release path still validates the resumed attempt.
function reanchorRecoveryToCurrentModel(ctx: ExtensionContext, via: string): false | void {
  const recovery = state.mainModelRecovery;
  if (!recovery) return;
  const current = modelRef(ctx.model);
  if (!current) return;
  if (isForbiddenModel(current, loadSettings(ctx.cwd).forbiddenModels)) {
    appendLedger(ctx.cwd, "manual_resume_model_kept", { reason: "current selection is forbidden", current, primary: recovery.primary, via });
    return;
  }
  const staleSwitch = recovery.pendingModelSwitch && !sameModelRef(recovery.pendingModelSwitch, current)
    ? recovery.pendingModelSwitch : undefined;
  if (sameModelRef(current, recovery.primary) && !staleSwitch) return;
  const previous = recovery.primary;
  state.mainModelRecovery = {
    ...recovery,
    primary: current,
    active: current,
    // The resumed supervised turn on the new anchor IS its health check
    // (same convention as the probe's same-model branch): record it
    // visited while keeping every known-dead predecessor.
    attempted: recovery.attempted.some((ref) => sameModelRef(ref, current))
      ? recovery.attempted
      : [...recovery.attempted, current],
    sameModelRetries: 0,
    sameModelPhaseStartedAt: nowIso(),
    modelFailureSteps: 0,
    primaryThinkingLevel: undefined,
    pendingModelSwitch: undefined,
  };
  if (!saveCommand(ctx, { ...state, mainModelRecovery: recovery }, via)) return false;
  appendLedger(ctx.cwd, "manual_resume_model_reanchored", {
    from: previous, to: current, clearedSwitch: staleSwitch ?? null, via,
  });
  ctx.ui.notify(
    staleSwitch
      ? `Manual resume adopts your current model (${current}) — the interrupted switch to ${staleSwitch} is dropped.`
      : `Manual resume adopts your current model (${current}) for recovery tracking.`,
    "info",
  );
}
import { mainModelRecoveryProbeSettled, mainModelRecoveryRuntimeStatus, sameModelRef } from './goal-recovery.js';
import { formatMainModelFallbacks, normalizeMainModelFallbackRefs } from "./main-model-recovery.js";
import { ReviewerConfig, normalizeObjective, resolveReviewerConfig, reviewerMenuOptions } from "./reviewer.js";
import type { SettingsSectionId } from "./settings-menu.js";
import { cmdLoop, clearLoopTimer, finishLoopGit, isLoopActive, isHeldLoopResumable, scheduleLoopTick } from "./goal-loop.js";
import { chooseObjectiveConflict, liveObjectives, type LiveObjective } from "./goal-objective-conflict.js";
import { formatGllaVersion } from "./glla-version.js";
import { readProgressReport } from "./progress-reader.mjs";
import { formatProgressReport } from "./progress-report.mjs";
import { cmdGllaOwner, cmdGllaTakeover } from "./state-root-owner.js";
import { inspectFleetHealth, formatFleetHealth } from './fleet-health.js';
import { AUDIT_JOB_CLEANUP_MIN_AGE_MS, cancelDetachedGoalCompletionAuditor, cleanupDeadAuditJobs, inspectAuditJobHealth, DEFAULT_AUDITOR_STALL_MS, DEFAULT_AUDITOR_TOOL_TIMEOUT_MS } from "./goal-loop-auditor-process.js";
import { releaseAuditorSurfaceForGoal } from "./loops/goal-auditor-surface.js";
import { inferStartFromSession, resolveTweakReplacement, seedPlusContextSufficient, type StartContextInference } from "./start-context.js";

/** Child pi sessions live under the shared session store, munged by cwd
 * (verified layout: ~/.pi/agent/sessions/--home-user-proj--/*.jsonl). */
function childSessionsDir(cwd: string): string {
  const munged = "--" + cwd.replaceAll("/", "-") + "--";
  return path.join(os.homedir(), ".pi", "agent", "sessions", munged);
}

/** Read the bounded JSONL header where pi stores session_info.name. The tail
 * reader below remains separate so transcript scans do not regress to full
 * synchronous reads. */
function readSessionHeader(file: string, maxBytes?: number): Buffer {
  if (maxBytes === undefined) return fs.readFileSync(file);
  try {
    const size = fs.statSync(file).size;
    const limit = Math.max(1, Math.min(maxBytes, TRANSCRIPT_HEADER_SCAN_MAX_BYTES));
    if (size <= limit) return fs.readFileSync(file);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(limit);
      const bytesRead = fs.readSync(fd, buf, 0, limit, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return fs.readFileSync(file);
  }
}

export interface CommandFlags {
  get draftingTarget(): "goal" | "list" | "loop" | null; set draftingTarget(v: "goal" | "list" | "loop" | null);
  get completionAuditInFlight(): boolean; set completionAuditInFlight(v: boolean);
  get completionAuditRecoveryArmed(): boolean; set completionAuditRecoveryArmed(v: boolean);
  get consecutiveAbortIterations(): number; set consecutiveAbortIterations(v: number);
  get consecutiveErrorIterations(): number; set consecutiveErrorIterations(v: number);
  get continuationDispatchStoodDown(): boolean; set continuationDispatchStoodDown(v: boolean);
  get extensionApi(): ExtensionAPI | null; set extensionApi(v: ExtensionAPI | null);
  get iterationCounter(): number; set iterationCounter(v: number);
  get latestAuditProgress(): AuditDisplayProgress | null; set latestAuditProgress(v: AuditDisplayProgress | null);
  get mainModelAbortForRecovery(): boolean; set mainModelAbortForRecovery(v: boolean);
  get mainModelSwitchInFlight(): boolean; set mainModelSwitchInFlight(v: boolean);
  get sessionGeneration(): number; set sessionGeneration(v: number);
}

export interface CommandDeps {
  flags: CommandFlags;
  listQueue: () => NonNullable<State["list"]>;
  notifyExternal: (ctx: ExtensionContext, message: string) => void;
  persistState: (ctx: ExtensionContext) => boolean | void;
  updateGoal: (patch: Partial<Goal>, ctx: ExtensionContext) => boolean;
  setGoal: (goal: Goal, ctx: ExtensionContext, via?: string) => boolean;
  archiveCurrentGoal: (ctx: ExtensionContext, status: Status, stopReason?: string) => boolean;
  healGoalPolicy: (ctx: ExtensionContext) => boolean;
  startDrafting: (ctx: ExtensionContext, target: "goal" | "list" | "loop", seed?: string, depth?: "normal" | "plan") => Promise<boolean>;
  warnIfStaleAtEntry: (ctx: ExtensionContext, what: string) => boolean;
  queuePendingListOperation: (ctx: ExtensionContext, args: string) => boolean;
  freshCtx: () => ExtensionContext | null;
  freshCtxForGeneration: (generation: number) => ExtensionContext | null;
  goStaleTerminal: (ctx: ExtensionContext, where: string) => void;
  groupOpenChildren: (groupId: string) => number;
  activateNextListItem: (ctx: ExtensionContext, n?: number, opts?: { explicit?: boolean; displayLabel?: string; decisionEntry?: AutomaticDecisionEntry }) => boolean;
  clearMainModelRecoveryTimer: () => void;
  mainModelRecoveryTimerActive: () => boolean;
  continuationDispatchPending: () => boolean;
  resetContinuationDispatchState: (cwd: string) => boolean;
  isCompletionAuditRecoveryPending: (goal: Goal | null | undefined) => boolean;
  markCompletionAuditRecoveryPending: (ctx: ExtensionContext, reason: string) => boolean;
  retryStoredCompletionAudit: (origin?: "complete-goal" | "provider-retry" | "manual" | "session-recovery" | "agent") => Promise<void>;
  /** v0.38.99: the ONE branch every "resume the stored claim" caller takes.
   * An approved-but-unarchived claim is a blocked SETTLEMENT, not an
   * unfinished audit: this finishes it instead of launching a second auditor
   * over work the first one already approved. */
  resumeStoredCompletionOrSettlement: (
    ctx: ExtensionContext,
    origin: "complete-goal" | "provider-retry" | "manual" | "session-recovery" | "agent",
  ) => "settled" | "parked" | "retried" | "recovered" | "not-applicable";
  probeMainModelRecovery: (ctx: ExtensionContext) => Promise<void>;
  releaseContinuationDispatchStandDown: () => void;
  releaseInitialSessionLoadBarrier: () => void;
  resolveCarryover: (ctx: ExtensionContext, trigger: "goal" | "loop" | "list") => boolean;
  resetLengthExhaustionEpisodes: () => void;  resetZombieRetryStreak: (cwd: string, key?: string) => void;  safeSteerUser: (ctx: ExtensionContext, text: string) => boolean;
  scheduleContinuation: (ctx: ExtensionContext, force?: boolean, delayMs?: number) => void;
  scheduleSessionTimeout: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  createGoal: (objective: string, ctx: ExtensionContext, policy?: "goal" | "list") => Goal;
  fireReviewer: (ctx: ExtensionContext, source: { kind: "goal" | "list"; goalId: string; objective: string; terminal: string }, opts?: { manual?: boolean; mode?: "off" | "on" | "auto" | "aggressive" }) => void;
  openSettingsUI: (ctx: ExtensionContext, initialSection?: SettingsSectionId) => Promise<void>;
  manuallyResumeMainModelRecovery: (ctx: ExtensionContext) => boolean;
  activeGoalCommand: (command: ModeCommand) => string;
  activeGoalStatusCommand: () => string;
  activeGoalSurfaceCommand: (command: string) => string;
  goalNoun: () => string;
  displaySlice: (s: string, max: number) => string;
  shortObj: (s: string) => string;
  /** v0.35.29 (issue #15): read-only tracked-subagent snapshot for /glla agents.
   * Injected because goal-heartbeat must not be imported from here (cycle). */
  agentsSnapshot: () => { agents: import("./goal-agents-panel.js").AgentsPanelRow[]; managerAvailable: boolean };
}

let deps: CommandDeps;
let agentsSnapshot: CommandDeps["agentsSnapshot"];
let flags: CommandFlags;
let listQueue: CommandDeps["listQueue"], notifyExternal: CommandDeps["notifyExternal"], persistState: CommandDeps["persistState"], updateGoal: CommandDeps["updateGoal"], setGoal: CommandDeps["setGoal"],
    archiveCurrentGoal: CommandDeps["archiveCurrentGoal"], healGoalPolicy: CommandDeps["healGoalPolicy"], startDrafting: CommandDeps["startDrafting"], warnIfStaleAtEntry: CommandDeps["warnIfStaleAtEntry"], queuePendingListOperation: CommandDeps["queuePendingListOperation"], freshCtx: CommandDeps["freshCtx"],
    freshCtxForGeneration: CommandDeps["freshCtxForGeneration"], goStaleTerminal: CommandDeps["goStaleTerminal"], groupOpenChildren: CommandDeps["groupOpenChildren"], activateNextListItem: CommandDeps["activateNextListItem"], clearMainModelRecoveryTimer: CommandDeps["clearMainModelRecoveryTimer"], mainModelRecoveryTimerActive: CommandDeps["mainModelRecoveryTimerActive"], continuationDispatchPending: CommandDeps["continuationDispatchPending"], resetContinuationDispatchState: CommandDeps["resetContinuationDispatchState"],
    isCompletionAuditRecoveryPending: CommandDeps["isCompletionAuditRecoveryPending"], markCompletionAuditRecoveryPending: CommandDeps["markCompletionAuditRecoveryPending"], retryStoredCompletionAudit: CommandDeps["retryStoredCompletionAudit"], resumeStoredCompletionOrSettlement: CommandDeps["resumeStoredCompletionOrSettlement"], probeMainModelRecovery: CommandDeps["probeMainModelRecovery"], releaseContinuationDispatchStandDown: CommandDeps["releaseContinuationDispatchStandDown"],
    releaseInitialSessionLoadBarrier: CommandDeps["releaseInitialSessionLoadBarrier"], resolveCarryover: CommandDeps["resolveCarryover"], resetLengthExhaustionEpisodes: CommandDeps["resetLengthExhaustionEpisodes"], resetZombieRetryStreak: CommandDeps["resetZombieRetryStreak"], safeSteerUser: CommandDeps["safeSteerUser"], scheduleContinuation: CommandDeps["scheduleContinuation"], scheduleSessionTimeout: CommandDeps["scheduleSessionTimeout"],
    createGoal: CommandDeps["createGoal"], fireReviewer: CommandDeps["fireReviewer"], openSettingsUI: CommandDeps["openSettingsUI"], manuallyResumeMainModelRecovery: CommandDeps["manuallyResumeMainModelRecovery"], activeGoalCommand: CommandDeps["activeGoalCommand"],
    activeGoalStatusCommand: CommandDeps["activeGoalStatusCommand"], activeGoalSurfaceCommand: CommandDeps["activeGoalSurfaceCommand"], goalNoun: CommandDeps["goalNoun"], displaySlice: CommandDeps["displaySlice"], shortObj: CommandDeps["shortObj"];

export function createGoalCommands(d: CommandDeps): void {
  deps = d; flags = d.flags;
  listQueue = d.listQueue; notifyExternal = d.notifyExternal; persistState = d.persistState; updateGoal = d.updateGoal; setGoal = d.setGoal;
  archiveCurrentGoal = d.archiveCurrentGoal; healGoalPolicy = d.healGoalPolicy; startDrafting = d.startDrafting; warnIfStaleAtEntry = d.warnIfStaleAtEntry; queuePendingListOperation = d.queuePendingListOperation; freshCtx = d.freshCtx;
  freshCtxForGeneration = d.freshCtxForGeneration; goStaleTerminal = d.goStaleTerminal; groupOpenChildren = d.groupOpenChildren; activateNextListItem = d.activateNextListItem; clearMainModelRecoveryTimer = d.clearMainModelRecoveryTimer; mainModelRecoveryTimerActive = d.mainModelRecoveryTimerActive; continuationDispatchPending = d.continuationDispatchPending; resetContinuationDispatchState = d.resetContinuationDispatchState;
  isCompletionAuditRecoveryPending = d.isCompletionAuditRecoveryPending; markCompletionAuditRecoveryPending = d.markCompletionAuditRecoveryPending; retryStoredCompletionAudit = d.retryStoredCompletionAudit; resumeStoredCompletionOrSettlement = d.resumeStoredCompletionOrSettlement; probeMainModelRecovery = d.probeMainModelRecovery; releaseContinuationDispatchStandDown = d.releaseContinuationDispatchStandDown;
  releaseInitialSessionLoadBarrier = d.releaseInitialSessionLoadBarrier; resolveCarryover = d.resolveCarryover; resetLengthExhaustionEpisodes = d.resetLengthExhaustionEpisodes; resetZombieRetryStreak = d.resetZombieRetryStreak; safeSteerUser = d.safeSteerUser; scheduleContinuation = d.scheduleContinuation; scheduleSessionTimeout = d.scheduleSessionTimeout;
  createGoal = d.createGoal; fireReviewer = d.fireReviewer; openSettingsUI = d.openSettingsUI; manuallyResumeMainModelRecovery = d.manuallyResumeMainModelRecovery; activeGoalCommand = d.activeGoalCommand;
  activeGoalStatusCommand = d.activeGoalStatusCommand; activeGoalSurfaceCommand = d.activeGoalSurfaceCommand; goalNoun = d.goalNoun; displaySlice = d.displaySlice; shortObj = d.shortObj;
  agentsSnapshot = d.agentsSnapshot;
}

function startInferenceSeed(inference: StartContextInference): string | undefined {
  return inference.kind === "ambiguous" ? inference.seed : undefined;
}

function explainStartInference(inference: StartContextInference): string {
  if (inference.kind === "clear") {
    const source = inference.source === "current-prompt" ? "the current prompt" : "the bounded recent conversation";
    return `Inferred from ${source}: "${sanitizeDisplayText(displaySlice(inference.objective, 180))}".`;
  }
  if (inference.kind === "ambiguous") {
    return "The bounded recent conversation contains more than one or an underspecified objective.";
  }
  return inference.reason === "no-context"
    ? "There is no usable recent conversation to inherit."
    : "The bounded recent conversation has no single actionable objective.";
}

function notifyStartInferenceFallback(ctx: ExtensionContext, surface: "goal" | "loop" | "list", inference: StartContextInference): void {
  ctx.ui.notify(
    `/${surface} start could not safely choose an objective: ${explainStartInference(inference)} Falling back to the normal ${surface} drafting flow; nothing is activated before its existing gates.`,
    "warning",
  );
}

/* Moved bodies (bands b1 + b3 from goal.ts).                          */

async function cmdGoal(args: string, ctx: ExtensionContext): Promise<void> {
  // v0.34.68 (bug 1.7): heal a corrupted mode flag BEFORE any gate branches
  // on state.goal.policy — a silent "disallows until restart" must not
  // refuse /goal drafting or actions.
  healGoalPolicy(ctx);
  const route = routeGoalArgs(args);
  if (route.kind === "sub") {
    if (route.name === "status") return cmdStatus(ctx);
    if (route.name === "timeline") return cmdTimeline(route.rest, ctx);
    if (route.name === "recover") return cmdRecover(route.rest, ctx);
    if (route.name === "pause") return cmdPause(ctx);
    if (route.name === "resume") { await cmdResume(ctx); return; }
    if (route.name === "cancel") return cmdCancel(ctx);
    // v0.28.23: re-open the decision picker for a decision pause (the
    // popup auto-opens when the pause lands; this is the on-demand path).
    if (route.name === "decide") {
      const shown = await showDecisionPrompt(ctx);
      if (!shown) ctx.ui.notify("No pending decision — the goal isn't paused on a choice (or no UI).", "info");
      return;
    }
    // v0.29.8: /goal audit [focus] — the ONE-SHOT project audit (user:
    // "/goal audit IS the audit goal — we are not auditing the current
    // goal, that happens automatically"). Fire-and-address: one audit
    // pass, FIX findings fixed autonomously (a bug is not a decision),
    // DECIDE findings presented, untouched. Runs as a normal goal through
    // cmdSet — the isolated auditor verifies the finish line.
    if (route.name === "audit") {
      // v0.31.1: an active audit loop already owns auditing here — the
      // one-shot duplicates it (same stacking confusion as junk-runner).
      if (state.loop?.active && state.loop.target.includes(LOOP_AUDIT_MARKER)) {
        appendLedger(ctx.cwd, "audit_stack_warn", { have: "loop", starting: "goal" });
        ctx.ui.notify(
          "An audit loop is already running here — a one-shot /goal audit duplicates its work. /loop status to see it; /loop stop first if you want the one-shot instead.",
          "warning",
        );
      }
      return cmdSet(projectAuditTarget(route.rest || undefined), ctx, true);
    }
    // v0.28.27 (renamed /goal audit → /goal verify in v0.29.8): run the
    // isolated auditor on the current goal
    // RIGHT NOW, without engaging the agent. The user's "the work looks
    // done — just verify it" handle (and the manual counterpart of the
    // v0.28.26 stored-claim provider retry). Seeds a synthesized claim so an
    // infrastructure failure falls into the same pendingCompletion machinery.
    if (route.name === "verify") {
      if (warnIfStaleAtEntry(ctx, "/goal verify")) return;
      if (refuseTerminalGoalAction(ctx, "verify")) return;
      if (!state.goal) {
        ctx.ui.notify("No active goal — /goal verify needs a goal to verify.", "warning");
        return;
      }
      if (flags.completionAuditInFlight) {
        ctx.ui.notify("An audit is already running…", "info");
        return;
      }
      // Pending-claim lifecycle: a stored claim awaiting its verdict owns
      // the goal surface. Verify reports the awaiting state instead of
      // destroying the healthy claim and relaunching blindly — the
      // in-process flag above only covers audits owned by this process.
      if (state.goal.status === "auditing" && state.goal.pendingCompletion) {
        ctx.ui.notify(`A completion audit is already awaiting its verdict — wait for it or ${activeGoalSurfaceCommand("cancel")} to discard the pending claim and start over.`, "info");
        return;
      }
      // v0.38.104: settlement-first, and the check MUST run before the
      // manual claim is written. resumeStoredCompletionOrSettlement reads
      // the claim's durable phase, and a fresh manual claim drops
      // phase / verdictAt / attemptId — so an approved-but-unarchived goal
      // (the archive-failed park leaves status paused + a claim still
      // `settling`) lost its durable approval and was re-audited from
      // scratch: the exact dishonesty v0.38.99 added this helper to
      // prevent, and the exact out-of-order shape the other three call
      // sites (resume, list resume, /glla resume) avoid.
      if (isSettlingClaim(state.goal.pendingCompletion)) {
        appendLedger(ctx.cwd, "manual_audit_requested", { goalId: state.goal.id, settlement: "approved-claim-owed-archive" });
        if (resumeStoredCompletionOrSettlement(ctx, "manual") === "not-applicable") {
          void retryStoredCompletionAudit("manual");
        }
        return;
      }
      // A parked recovery-pending claim owns a bounded retry cursor. A
      // fresh manual claim would drop phase / attemptId / retry state, so
      // verify resumes the parked claim instead of overwriting it.
      if (state.goal.pendingCompletion && isCompletionAuditRecoveryPending(state.goal)) {
        appendLedger(ctx.cwd, "manual_audit_requested", { goalId: state.goal.id, settlement: "recovery-pending-resume" });
        if (resumeStoredCompletionOrSettlement(ctx, "manual") === "not-applicable") {
          void retryStoredCompletionAudit("manual");
        }
        return;
      }
      if (!updateGoal({
        pendingCompletion: {
          completionSummary: "Manual audit requested by the user via /goal verify (no agent completion claim). Verify the objective against the repo directly.",
          at: nowIso(),
        },
      }, ctx)) return;
      appendLedger(ctx.cwd, "manual_audit_requested", { goalId: state.goal.id });
      void retryStoredCompletionAudit("manual");
      return;
    }
    if (route.name === "tweak") {
      await cmdTweak(route.rest, ctx);
      return;
    }
    if (route.name === "archive") return cmdGoals(ctx);
    // v0.16.0: /goal start <objective> — explicit skip-draft. Activates
    // immediately, no interview, no "Done when:" heuristic. Symmetric
    // with /loop start. The auditor infers the contract from the objective.
    // A bare start is a bounded convenience only: it may inherit one clear
    // user request from the active conversation, but ambiguity returns to
    // the ordinary Confirm-gated drafting flow.
    if (route.name === "start") {
      if (!route.rest) {
        const inference = inferStartFromSession(ctx.sessionManager);
        if (inference.kind === "clear") {
          ctx.ui.notify(`${explainStartInference(inference)} /goal start is explicit consent, so the drafting interview is skipped.`, "info");
          return cmdSet(inference.objective, ctx, true);
        }
        notifyStartInferenceFallback(ctx, "goal", inference);
        await startDrafting(ctx, "goal", startInferenceSeed(inference));
        return;
      }
      // v0.38.12 (last-wins): /goal start with an explicit objective is
      // consent to replace — the conflict dialog is skipped, the old
      // objective retires in setGoal. The bare-start inference path below
      // keeps the dialog (inferred intent is not explicit consent).
      return cmdSet(route.rest, ctx, true, true);
    }
    // v0.35.33: /goal plan [seed] — the EXTENDED DRAFT. Same trust machinery
    // as a regular draft (Confirm card gates activation), deeper process:
    // research-first, multi-round interview, structured expanded objective.
    // For greenfield/megaplan work where the standard 5–7-question interview
    // is too shallow. Regular /goal stays the fast path.
    if (route.name === "plan") {
      // Same entry gate as cmdSet: a stale MAIN cannot deliver the seed; do
      // not leave an orphaned drafting gate behind a doomed process.
      if (warnIfStaleAtEntry(ctx, "/goal")) return;
      await startDrafting(ctx, "goal", route.rest || undefined, "plan");
      return;
    }
  }
  return cmdSet(route.kind === "set" ? route.text : "", ctx);
}

async function resolveGoalStartConflict(ctx: ExtensionContext, objective: string, explicitReplace = false): Promise<boolean> {
  const current = liveObjectives(state);
  if (current.length === 0) return true;
  // v0.38.12 (last-wins): /goal start <objective> is explicit consent —
  // the new objective is the real one, the old one retires, no dialog.
  // The choice is still ledgered so forensics can trace the handoff.
  if (explicitReplace) {
    appendLedger(ctx.cwd, "objective_conflict_resolved", { incoming: "goal", choice: "replace", via: "start-explicit", current: current.map((item) => item.id) });
    return stopConflictingLoops(ctx, current);
  }
  const choice = await chooseObjectiveConflict(ctx, "goal", objective, current);
  if (choice === "cancel") {
    ctx.ui.notify("New goal cancelled; the current objective is unchanged.", "info");
    return false;
  }
  if (choice === "update") {
    const one = current[0];
    if (one?.kind === "goal" && one.status === "active") {
      await updateWholeObjectiveFromConflict(ctx, objective, "goal");
    } else if (one?.kind === "loop") {
      await cmdLoop(`refine ${objective}`, ctx);
    } else {
      ctx.ui.notify("Update selected, but the current list item has no safe cross-mode in-place edit. No new goal was started.", "info");
    }
    return false;
  }
  // Replacement is explicit. Stop a loop first; setGoal archives a live
  // goal/list item before installing the new one.
  return stopConflictingLoops(ctx, current);
}

async function stopConflictingLoops(ctx: ExtensionContext, current: LiveObjective[]): Promise<boolean> {
  for (const item of current) {
    if (item.kind === "loop" && isLoopActive()) {
      await cmdLoop("stop", ctx);
      if (isLoopActive()) return false;
    }
  }
  return true;
}

// =================================================================
// /goal: bypass drafting, start now (the only entry in v0.1.0)
// =================================================================

async function cmdSet(args: string, ctx: ExtensionContext, skipDraft = false, explicitReplace = false): Promise<void> {
  releaseInitialSessionLoadBarrier();
  // v0.28.1 (S3): probe at the creation entry — no "created — starting now"
  // lie in a doomed process. (The draft path's seed send has its own loud
  // stale handling — E6.)
  const staleEntry = warnIfStaleAtEntry(ctx, "/goal");
  let raw = args.trim();
  // Users naturally quote the objective ("/goal \"do X\""); strip one layer of
  // surrounding matching quotes so they don't leak into the goal text.
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw) {
    // A stale MAIN cannot deliver the interview seed. Do not create an
    // orphaned drafting gate after the entry warning has fired.
    if (staleEntry) return;
    await startDrafting(ctx, "goal");
    return;
  }
  // v0.11.0: a contract-less objective gets drafted, not activated raw —
  // the pi-goal-x lesson: arg + Enter is worse than a 5-minute draft.
  // Include an explicit "Done when: …" clause to activate instantly.
  // v0.16.0: /goal start bypasses this by explicit user command.
  if (!skipDraft && goalArgsNeedDrafting(raw)) {
    if (staleEntry) return;
    // Dynamic basic draft: a seed that already carries enough detail —
    // alone or with the bounded recent conversation — activates directly.
    // /goal plan always drafts; thin seeds interview at dynamic length.
    if (seedPlusContextSufficient(raw, ctx.sessionManager)) {
      ctx.ui.notify("Seed + recent context carry enough detail — activating directly (no interview). /goal plan forces the full draft.", "info");
    } else {
      await startDrafting(ctx, "goal", raw);
      return;
    }
  }
  if (!(await resolveGoalStartConflict(ctx, raw, explicitReplace))) return;
  flags.draftingTarget = null; // explicit objective cancels any drafting session
  await ((globalThis as any).restoreDrafterModel?.() ?? Promise.resolve());
  if (!resolveCarryover(ctx, "goal")) return; // v0.28.14: surface/clear stale leftovers
  const goal = createGoal(raw, ctx);
  if (!setGoal(goal, ctx)) return;
  // Reset counters
  flags.iterationCounter = 0;
  flags.consecutiveErrorIterations = 0;
  flags.consecutiveAbortIterations = 0;
  if (staleEntry) {
    // v0.28.1 (S3): the goal is persisted — mark the interrupt so the next
    // fresh session LOADS it (held by default since v0.28.21), and tell the truth instead of "starting now".
    updateGoal({ interruptedAt: nowIso(), interruptedReason: "created in a stale session" }, ctx);
    ctx.ui.notify(`Goal saved: ${shortObj(goal.objective)} — safe in .pi-glla/, but this stale process can't send continuations. Use /new to create a fresh context; its session_start will resume it. If /new does not create one, restart pi normally, then ${activeGoalSurfaceCommand("resume")} if autoresume is off.`, "warning");
    return;
  }
  ctx.ui.notify(`Goal started: ${shortObj(goal.objective)} — the auditor will verify on completion.`, "info");
  scheduleContinuation(ctx, true);
}

async function cmdStatus(ctx: ExtensionContext): Promise<void> {
  if (!state.goal) {
    // unreleased (GitHub #62): "No active goal" must not read as "nothing is
    // saved". A leftover projection (goals/<id>.md still saying Status: active
    // after the ledger cleared the slot) is the exact case where the operator
    // read the markdown as live work. Name what is on disk and that it is not
    // resumable, rather than leaving recovery to manual ledger inspection.
    const saved = savedRecordsNote(ctx.cwd);
    const recoveryLines = formatMainModelRecoveryStatus(state.mainModelRecovery, normalizeMainModelFallbackRefs(loadSettings(ctx.cwd).mainModelFallbacks), Date.now(), currentUiStatusContext(ctx).evidence?.recovery);
    if (recoveryLines.length > 0) {
      ctx.ui.notify(["No active goal.", ...(saved ? [saved] : []), ...recoveryLines, "Use /goal <objective>, /list show, or /loop status for the owning surface."].join("\n"), "info");
      return;
    }
    ctx.ui.notify(["No active goal. Use /goal <objective>.", ...(saved ? [saved] : [])].join("\n"), "info");
    return;
  }
  const g = state.goal;
  const uiContext = currentUiStatusContext(ctx);
  const statusState = { ...state, loop: undefined };
  const uiStatus = projectUiStatus(statusState, uiContext);
  const view = goalWorkView(g, state);
  const lines = [
    ...buildUiStatusCard(statusState, uiStatus, uiContext.now, undefined, process.stdout.columns || 80, false),
    ...recoveryLines(g),
    '', 'Saved workflow and diagnostics:',
    `${view.lifecycle === "waiting" ? waitingStatusLabel(isPersistenceDegraded()) : statusLabel(g.status)}: ${sanitizeDisplayText(g.objective)}`,
    buildWorkLifecycleSummary({ ...state, loop: undefined }),
    ...(g.agentRole ? [`Agent role: ${g.agentRole} subagent checkpoint requested`] : []),
    // v0.24.7: name WHERE the work came from — a queue item is not a goal.
    ...(g.policy === "list" ? [`Source: /list queue (${listQueue().length} waiting) — /list to manage`] : []),
    `Auto-continue: ${g.autoContinue ? "on" : "off"}`,
    `Iteration: ${flags.iterationCounter}`,
    `Tokens: ${(g.usage?.tokensUsed ?? 0).toLocaleString()}${(g.usage?.tokensLimit ?? 0) > 0 ? ` / ${(g.usage!.tokensLimit).toLocaleString()}` : " (no cap — set Token limit in /glla settings)"}`, 
    ...formatMainModelRecoveryStatus(state.mainModelRecovery, normalizeMainModelFallbackRefs(loadSettings(ctx.cwd).mainModelFallbacks), Date.now(), uiContext.evidence?.recovery),
  ];
  // v0.38.7: /goal status names disapprovals + last-verdict age, not just
  // the approval count — a capped/queued session must show what unblocks.
  const statusTally = auditorVerdictTally(g.auditHistory);
  if (statusTally.total > 0) {
    const tallyText = formatVerdictTallySegment(statusTally);
    lines.push(`Audits: ${tallyText} (${statusTally.approvals} approved)`);
  }
  if (g.pendingCompletion && (g.status === "auditing" || g.status === "paused")) {
    // v0.38.99: /goal status reads the SAME durable lifecycle projection the
    // widget does. The old phrasing called every non-`running` phase
    // "recovery pending", so a `starting` claim and a `settling` approval both
    // read as a parked audit — and a `running` claim with no worker read as
    // "awaiting lifecycle recovery". The durable phase now names itself and
    // names the action that actually unblocks it.
    // v0.38.99 (closure): a PAUSED goal can still own the claim — a parked
    // review, or an approved settlement whose terminal archive never landed.
    // This line used to require `auditing`, so `/goal status` said nothing at
    // all about either while `/glla status` named both: the same obligation
    // had two answers. The condition is now the one `/glla status` uses.
    lines.push(`Completion audit: ${formatStoredAuditLifecycle(g, { inFlight: flags.completionAuditInFlight, queued: flags.latestAuditProgress?.label === "queued" })}`);
  }
  if (g.pauseReason) lines.push(`${view.lifecycle === "waiting" ? "Wait checkpoint" : "Paused"}: ${sanitizePauseProse(g.pauseReason)}`);
  if (g.backgroundWait) {
    lines.push(`Background checkpoint: ${sanitizeDisplayText(g.backgroundWait.reason)}`);
    for (const dependency of g.backgroundWait.dependencies) lines.push(`Dependency ${sanitizeDisplayText(dependency.runId)}: ${dependency.outcome}${dependency.asyncDir ? ` · artifact ${sanitizeDisplayText(dependency.asyncDir)}` : ""}`);
  }
  if (g.status === "paused" && !g.pendingCompletion && !uiStatus.prerequisite) {
    if (g.pauseSuggestedAction) lines.push(`Next: ${sanitizePauseProse(g.pauseSuggestedAction)}`);
    else if (g.pauseKind === "decision" && g.pauseOptions?.length) lines.push(`Choose: ${activeGoalSurfaceCommand("decide")}`);
    else lines.push(`Resume: ${activeGoalSurfaceCommand("resume")}`);
  }
  // v0.38.89: the timeline is the status card's slow twin — one pointer.
  lines.push("Trail: /goal timeline");
  ctx.ui.notify(lines.join("\n"), "info");
}

function refuseTerminalGoalAction(ctx: ExtensionContext, action: string): boolean {
  const goal = state.goal;
  if (!goal || (goal.status !== "complete" && goal.status !== "aborted")) return false;
  ctx.ui.notify(`The ${goal.policy === "list" ? "list item" : "goal"} is ${goal.status} — can't ${action} terminal work. /goal archive shows past work; /goal or /list add <objective> starts fresh work.`, "info");
  return true;
}

async function cmdPause(ctx: ExtensionContext): Promise<void> {
  if (warnIfStaleAtEntry(ctx, "/goal pause")) return;
  if (refuseTerminalGoalAction(ctx, "pause")) return;
  if (!state.goal) {
    ctx.ui.notify(`No active goal to pause.${state.loop?.active ? " /loop pause holds the active loop." : " /goal starts a new goal."}`, "info");
    return;
  }
  if (state.mainModelRecovery?.kind === "goal") {
    clearMainModelRecoveryTimer();
    state.mainModelRecovery = undefined;
    flags.mainModelAbortForRecovery = false;
  }
  releaseContinuationDispatchStandDown();
  clearDispatchRecord(ctx.cwd);
  const resumeCommand = activeGoalCommand("resume");
  if (!updateGoal({
    status: "paused",
    pauseKind: "blocked",
    pauseReason: "paused by user",
    pauseSource: "user",
    pauseSuggestedAction: `${resumeCommand} to continue`,
    pauseResumeAt: undefined,
  }, ctx)) return;
  // v0.22.7: name WHAT was paused — a list item resumes through /list.
  if (state.goal.policy === "list") {
    const queued = listQueue().length;
    ctx.ui.notify(`List item "${shortObj(state.goal.objective)}" paused${queued > 0 ? ` (${queued} waiting in the list)` : ""}. ${resumeCommand} to continue.`, "info");
    return;
  }
  ctx.ui.notify(`Goal "${shortObj(state.goal.objective)}" paused. ${resumeCommand} to continue.`, "info");
}

type AutomaticDecisionEntry = NonNullable<Goal["autoDefaultLog"]>[number];

async function cmdResume(ctx: ExtensionContext, decision?: { goal: Goal; entry: AutomaticDecisionEntry; steer?: string }): Promise<true | void> {
  if (decision && pendingDecision() !== decision.goal) return;
  releaseInitialSessionLoadBarrier();
  // v0.35.23 (note.md Next #2): an explicit resume is exactly the decision
  // the load hold waits for — release it before re-arming automation, or
  // the scheduleContinuation below would be a frozen no-op.
  releaseLoadHoldDurably(state, ctx, "goal-resume");
  const resumeCommand = activeGoalCommand("resume");
  // Main-model recovery returns before the normal paused-goal admission path.
  // Probe the same stale/foreign boundary first so an admitted recovery resume
  // can release the auditor surface, while a rejected one falls through to the
  // existing stale-resume recovery marker without exposing old context.
  const recoveryStaleEntry = state.mainModelRecovery
    ? warnIfStaleAtEntry(ctx, resumeCommand)
    : false;
  // Adopt the user's current model before any recovery branch runs, so an
  // obsolete cursor can neither mislabel the status nor re-drive a stale
  // switch over the fresh selection. Skipped in a stale session — that
  // session's model reading is foreign, not the user's selection.
  if (state.mainModelRecovery && !recoveryStaleEntry && reanchorRecoveryToCurrentModel(ctx, resumeCommand) === false) return;
  const requestedGoal = state.goal?.status === "paused" ? state.goal : undefined;
  const resumeGeneration = flags.sessionGeneration;
  if (!recoveryStaleEntry && manuallyResumeMainModelRecovery(ctx)) {
    releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
    if (state.goal?.status === "paused") {
      // v0.39.25: the same "resume stops at the probe" gap as the armed
      // recovery below — release the parked goal once THIS probe settles.
      void mainModelRecoveryProbeSettled()?.then(() => releasePausedGoalAfterRecoveryProbe(ctx, resumeCommand, requestedGoal, resumeGeneration));
    }
    return;
  }
  // v0.39.25 (field 2026-10-10): /goal resume while a saved main-model
  // recovery is armed used to stop at the probe — the goal stayed paused even
  // after a probe selected a working model, so the user had to type "continue"
  // to get the resumed work running. Remember the resume request and release
  // the parked goal once the probe actually wins; a failed probe re-arms the
  // envelope and leaves the park in place.
  if (!recoveryStaleEntry && (state.mainModelRecovery?.retryAt || state.mainModelRecovery?.pendingModelSwitch)) {
    releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
    clearMainModelRecoveryTimer();
    flags.continuationDispatchStoodDown = false;
    ctx.ui.notify("Retrying the saved main-model recovery now — one provider probe, then the configured fallback models if needed.", "info");
    void probeMainModelRecovery(ctx).then(() => releasePausedGoalAfterRecoveryProbe(ctx, resumeCommand, requestedGoal, resumeGeneration));
    return;
  }
  // Optional failback must never consume a paused-work resume. Its probe
  // schedules only ACTIVE work, so it must not preempt goal reactivation or
  // a selected decision's delivery. Actual provider-recovery holds above
  // retain their existing bounded recovery path.
  const activeProbeTarget = state.mainModelRecovery?.kind === "loop" ? state.loop?.active === true : state.goal?.status === "active";
  if (!recoveryStaleEntry && activeProbeTarget && (state.mainModelRecovery?.primaryProbeAt || state.mainModelRecovery?.primaryProbeInFlight)) {
    releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
    clearMainModelRecoveryTimer();
    flags.continuationDispatchStoodDown = false;
    ctx.ui.notify("Probing the preferred primary now — the current fallback remains available if the primary is still unhealthy.", "info");
    void probeMainModelRecovery(ctx);
    return;
  }
  // v0.34.3: /goal resume on an ACTIVE-but-idle goal re-kicks its
  // continuation (was: silent return — the user got NOTHING while the
  // widget said "active"). One-active-thing still holds: an active loop
  // wins over the re-kick.
  if (state.goal && state.goal.status === "active") {
    if (isLoopActive()) {
      ctx.ui.notify("A loop is active — one active thing at a time. /loop stop it first, then resume the goal.", "warning");
      return;
    }
    // An ACTIVE-but-idle goal still needs the entry admission probe: a stale
    // command must not release the auditor surface before its schedule is
    // rejected by the stale/foreign session boundary.
    const staleEntry = warnIfStaleAtEntry(ctx, resumeCommand);
    if (staleEntry) return;
    releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
    if (state.goal.backgroundWait) {
      reconcileBackgroundWait(ctx);
      ctx.ui.notify(state.goal?.backgroundWait
        ? `${buildWorkLifecycleSummary({ ...state, loop: undefined })} — saved dependencies remain authoritative; matching results are assessed without a blind re-send.`
        : "Background dependencies reconciled — their assessment and the work checkpoint are retained.", "info");
      return;
    }
    if (state.goal.repairTarget?.replanPromptedAt) {
      const target = state.goal.repairTarget;
      updateGoal({ repairTarget: { ...target, replanPromptedAt: undefined } }, ctx);
      appendLedger(ctx.cwd, "faulty_objective_replan_turn_reset", {
        goalId: state.goal.id,
        targetId: target.id,
        via: "manual-resume",
      });
    }
    appendLedger(ctx.cwd, "resume_rekick", { goalId: state.goal.id, policy: state.goal.policy, via: resumeCommand });
    if (state.goal.interruptedAt) updateGoal({ interruptedAt: undefined, interruptedReason: undefined }, ctx); // v0.34.7: same marker law here
    ctx.ui.notify(
      `The ${state.goal.policy === "list" ? "list item" : "goal"} is ACTIVE but idle — re-firing its continuation: ${displaySlice(state.goal.objective, 70)}`,
      "info",
    );
    scheduleContinuation(ctx, true);
    return;
  }
  if (state.goal?.status === "auditing") {
    if (!state.goal.pendingCompletion) {
      ctx.ui.notify(`A detached completion auditor is in flight — wait for its verdict (the status line shows auditor running). ${activeGoalSurfaceCommand("cancel")} discards the pending claim.`, "info");
      return;
    }
    if (flags.completionAuditInFlight) {
      ctx.ui.notify(`The detached completion auditor is already running — wait for its verdict or ${activeGoalSurfaceCommand("cancel")} to discard the pending claim.`, "info");
      return;
    }
    if (isLoopActive()) {
      ctx.ui.notify("A loop is active — one active thing at a time. /loop stop it first, then resume the completion audit.", "warning");
      return;
    }
    const staleEntry = warnIfStaleAtEntry(ctx, resumeCommand);
    if (staleEntry) return;
    releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
    // v0.38.99: an approved-but-unarchived claim is a blocked SETTLEMENT, not
    // an unfinished audit (/goal resume and the resume re-kick). Promising "no
    // new audit is needed" and then launching a second auditor was exactly the
    // dishonesty the pause text was written to avoid.
    if (resumeStoredCompletionOrSettlement(ctx, "manual") !== "not-applicable") {
      flags.completionAuditRecoveryArmed = true;
      return;
    }
    markCompletionAuditRecoveryPending(ctx, "manual-resume");
    flags.completionAuditRecoveryArmed = true;
    ctx.ui.notify("Resuming the stored completion claim — starting a detached auditor (no agent turn needed).", "info");
    void retryStoredCompletionAudit("manual");
    return;
  }
  if (!state.goal || state.goal.status !== "paused") {
    // v0.34.103 (GitHub #6, Defect B): /goal resume on an archived,
    // complete, or aborted goal produced NO feedback at all — an
    // ineffective command must answer. Name the actual state and the
    // real recovery path instead of swallowing the verb silently.
    if (!state.goal) {
      const saved = savedRecordsNote(ctx.cwd);
      const loopHint = isLoopActive() ? " A loop is active: /loop resume (or /loop status)." : " /goal <objective> starts one (or /list show for the queue).";
      ctx.ui.notify([`Nothing to resume — no goal is active or paused.${loopHint}`, ...(saved ? [saved] : [])].join("\n"), "info");
      return;
    }
    const label = state.goal.policy === "list" ? "list item" : "goal";
    const terminal = state.goal.status === "complete" || state.goal.status === "aborted";
    if (terminal) {
      ctx.ui.notify(
        `The ${label} is ${state.goal.status} (archived) — it can't be resumed. ${state.goal.policy === "list" ? "/list add <objective> re-queues it; /list show lists waiting items." : "/goal <objective> starts a fresh one; /goal archive lists archived goals."} A saved record can be recreated as a NEW goal (new identity, plan starting pending) — /goal recover previews the recipe.`,
        "warning",
      );
    } else {
      ctx.ui.notify(`The ${label} is ${state.goal.status} — nothing to resume. ${activeGoalStatusCommand()} for the current state.`, "info");
    }
    return;
  }
  // v0.28.21: one-active-thing — the LAST unguarded activation path. A
  // paused goal/list-item must not resume over a live loop (covers
  // /goal resume AND /list resume, which routes here).
  if (isLoopActive()) {
    ctx.ui.notify("A loop is active — one active thing at a time. /loop stop it first, then resume the goal.", "warning");
    return;
  }
  // v0.28.1 (S1/S3): resuming in a stale session used to flip status to
  // active, claim "Resumed goal", then re-pause on the stale send failure
  // (or zombie — S1). Now: persist the resume (the next fresh session
  // auto-resumes ACTIVE goals), mark the interrupt, tell the truth, and
  // skip the send that can never land.
  const staleEntry = warnIfStaleAtEntry(ctx, resumeCommand);
  if (decision && staleEntry) return;
  // v0.12.0: refresh the token cap from CURRENT settings on resume — goals
  // snapshot the cap at creation, so a goal paused under an old default
  // (e.g. 10M) would re-pause instantly even after the default changed.
  const freshLimit = loadSettings(ctx.cwd).tokenLimit ?? DEFAULT_TOKEN_LIMIT;
  const usage = state.goal.usage
    ? { tokensUsed: state.goal.usage.tokensUsed, tokensLimit: freshLimit }
    : undefined;
  // v0.34.2: clear the stale-handle interrupt marker on a MANUAL resume too —
  // the only clear-site used to be the autoResume restore path, so with
  // autoresume=off a resumed goal kept the red "⚠ interrupted — stale handle"
  // status line forever while actively working (hegemon, 2026-08-01). The
  // marker's promise ("a fresh session will resume you") is fulfilled by a
  // manual resume exactly as by an automatic one. (staleEntry still re-marks
  // below — a resume inside a stale session is a NEW interrupt.)
  const storedCompletion = state.goal.pendingCompletion;
  if (decision?.steer && !safeSteerUser(ctx, decision.steer)) return;
  if (decision && pendingDecision() !== decision.goal) return;
  // Save the assumption in the same recovery transaction as the resumed goal.
  const assumptions = decision ? { autoDefaultLog: [...(decision.goal.autoDefaultLog ?? []), decision.entry].slice(-20) } : {};
  if (!updateGoal({ status: "active", pauseReason: undefined, pauseSuggestedAction: undefined, pauseKind: undefined, pauseOptions: undefined, pauseRecommended: undefined, pauseContractAmendment: undefined, pauseResumeAt: undefined, interruptedAt: undefined, interruptedReason: undefined, autoResumedAt: undefined, autoResumedEvent: undefined, ...(staleEntry ? { interruptedAt: nowIso(), interruptedReason: "resumed in a stale session" } : {}), ...(usage ? { usage } : {}), ...assumptions }, ctx)) {
    // A committed recovery snapshot owns the choice even when its journal
    // or Markdown projection needs repair before dispatch can continue.
    if (decision && state.goal?.autoDefaultLog?.at(-1) === decision.entry) return true;
    return;
  }
  if (staleEntry) return;
  releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
  // A manual resume starts a fresh relentless cycle: a user pause between
  // an episode-1 exhaustion wedge and the next one must not make that
  // wedge park one cycle early.
  resetLengthExhaustionEpisodes();
  // An explicit resume grants the zero-stream watchdog a fresh budget for
  // this goal: operator consent wins over the exhausted streak.
  resetZombieRetryStreak(ctx.cwd, state.goal.id);
  // A stored completion claim is a direct-audit resume, not an agent turn.
  // Keeping the claim while merely scheduling a continuation left manual
  // pause/resume with an ACTIVE goal that no timer would ever consume.
  if (storedCompletion) {
    // v0.38.99: settlement-first. A claim whose approval is already durable
    // only owes its terminal archive.
    if (resumeStoredCompletionOrSettlement(ctx, "manual") === "not-applicable") {
      ctx.ui.notify("Resuming the stored completion claim — starting a detached auditor (no agent turn needed).", "info");
      void retryStoredCompletionAudit("manual");
    }
    return true;
  }
  // v0.22.5: say what was resumed — with a non-empty list this also resumes
  // the queue (the active goal IS the list's head item).
  // v0.22.7: name WHAT was resumed — list items resume through /list.
  const queued = listQueue().length;
  const isListItem = state.goal.policy === "list";
  ctx.ui.notify(
    isListItem
      ? `Resumed list item [${state.goal.id}]: ${displaySlice(state.goal.objective, 70)}${queued > 0 ? ` (+${queued} waiting in the list)` : ""}`
      : `Resumed goal [${state.goal.id}]: ${displaySlice(state.goal.objective, 70)}${queued > 0 ? ` (+${queued} waiting in the list — resuming the list's head)` : ""}`,
    "info",
  );
  scheduleContinuation(ctx, true);
  return true;
}

/** Release a goal parked while a main-model recovery probe runs. Only a
 * resolved probe (no pending switch, no re-armed deadline, no manual hold)
 * releases the park; a failed probe keeps the durable envelope in charge.
 * v0.39.25: this is the missing half of "/goal resume doesn't always work".
 */
function releasePausedGoalAfterRecoveryProbe(ctx: ExtensionContext, resumeCommand: string, requested: Goal | undefined, generation: number): void {
  // The command authorizes only this held snapshot, not successor work or a
  // later pause. A resolved/skipped probe alone is never permission to resume.
  if (!requested || state.goal !== requested || flags.sessionGeneration !== generation) return;
  if (typeof state.supervisorPausedAt === 'number' || state.loadHoldAt) return;
  // Same repaired-disk deadlock as the probe gate: recheck once so a fixed
  // store resumes the parked goal instead of refusing without trying.
  if (isPersistenceDegraded()) {
    recheckPersistenceAfterRepair(ctx.cwd, "resume-after-probe");
    if (isPersistenceDegraded()) return;
  }
  const recovery = state.mainModelRecovery;
  if (recovery?.pendingModelSwitch || recovery?.retryAt || recovery?.manualResumeRequired) return;
  if (isLoopActive()) return;
  const goal = state.goal;
  if (!goal || goal.status !== "paused" || goal.pendingCompletion) return;
  if ((goal.pauseReason ?? "").startsWith("main model recovery")) return; // recovery release owns this shape
  if (warnIfStaleAtEntry(ctx, resumeCommand)) return;
  if (!updateGoal({ status: "active", pauseReason: undefined, pauseSuggestedAction: undefined, pauseKind: undefined, pauseOptions: undefined, pauseRecommended: undefined, pauseContractAmendment: undefined, pauseResumeAt: undefined, interruptedAt: undefined, interruptedReason: undefined, autoResumedAt: undefined, autoResumedEvent: undefined }, ctx)) return;
  appendLedger(ctx.cwd, "goal_resumed_after_recovery_probe", { goalId: goal.id, policy: goal.policy, via: resumeCommand });
  ctx.ui.notify(`Recovery probe settled — resuming the paused ${goal.policy === "list" ? "list item" : "goal"}: ${displaySlice(goal.objective, 70)}`, "info");
  resetLengthExhaustionEpisodes();
  resetZombieRetryStreak(ctx.cwd, goal.id);
  scheduleContinuation(ctx, true);
}

async function cmdCancel(ctx: ExtensionContext): Promise<void> {
  if (warnIfStaleAtEntry(ctx, "/goal cancel")) return;
  if (refuseTerminalGoalAction(ctx, "cancel")) return;
  if (stateRootPending()) {
    ctx.ui.notify("Cancel deferred — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
    return;
  }
  if (!state.goal) {
    // v0.28.14: users reach for /goal cancel to kill a LOOP (no goal
    // active) — point at the right verb instead of doing nothing silently.
    ctx.ui.notify(isLoopActive()
      ? "No goal to cancel — a LOOP is active: /loop stop (or /loop cancel) ends it."
      : "No active goal to cancel. /goal archive shows past work.", "info");
    return;
  }
  const noun = goalNoun();
  const cancelledGoal = state.goal;
  const cancelStopReason = "user cancelled";
  const cancelArchiveTarget = archivedGoalPath(ctx.cwd, cancelledGoal.id);
  const cancelRecap = compactTerminalCompletionSummary({
    goal: cancelledGoal,
    status: "aborted",
    stopReason: cancelStopReason,
    archivePath: path.relative(ctx.cwd, cancelArchiveTarget) || cancelArchiveTarget,
  });
  if (!archiveCurrentGoal(ctx, "aborted", cancelStopReason)) return;
  // Abort only after the durable archive + user-facing confirmation have
  // landed. Aborting immediately used to cut off the rest of compound
  // cancel/wipe cleanup and made the user repeat the command.
  ctx.ui.notify(`${noun} aborted.${isLoopActive() ? " A loop is still active — /loop stop ends it." : ""}\nRecap: ${cancelRecap}`, "info");
  ctx.abort();
}

/** v0.38.103: accept-with-followups — the treadmill exit. Archives a
 * cap-paused goal as COMPLETE with residuals instead of approving work the
 * auditor never approved: the stop reason names the streak, and
 * archiveCurrentGoal fires the reviewer, which mines the disapproval
 * reports into /list follow-ups. Reachable only from the disapproval-cap
 * decision picker (no standalone command surface). */
async function cmdAcceptWithFollowups(ctx: ExtensionContext): Promise<void> {
  if (warnIfStaleAtEntry(ctx, "/goal accept")) return;
  if (stateRootPending()) {
    ctx.ui.notify("Accept deferred — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
    return;
  }
  if (!state.goal) {
    ctx.ui.notify("No goal to accept.", "info");
    return;
  }
  if (state.goal.status !== "paused") {
    ctx.ui.notify("Accept with follow-ups is for a cap-paused goal — this goal is still active. It appears as a decision option when disapprovals hit the cap.", "warning");
    return;
  }
  const noun = goalNoun();
  const acceptedGoal = state.goal;
  const trailing = countTrailingDisapprovals(acceptedGoal.auditHistory ?? []);
  const acceptStopReason = `accepted with follow-ups after ${trailing} consecutive disapprovals (user decision at disapproval cap)`;
  const acceptArchiveTarget = archivedGoalPath(ctx.cwd, acceptedGoal.id);
  const acceptRecap = compactTerminalCompletionSummary({
    goal: acceptedGoal,
    status: "complete",
    stopReason: acceptStopReason,
    archivePath: path.relative(ctx.cwd, acceptArchiveTarget) || acceptArchiveTarget,
  });
  if (!archiveCurrentGoal(ctx, "complete", acceptStopReason)) return;
  ctx.ui.notify(`${noun} archived as complete with residuals routed to follow-ups.\nRecap: ${acceptRecap}`, "info");
  ctx.abort();
}

// ---- v0.28.23: decision picker popup ----
// A decision pause is ACTIONABLE — the widget card summarizes (and
// truncates) it, but picking from a truncated wall was the user's
// complaint. Borrow Claude Code / muselinn-Ask: a real select() modal
// with the FULL option text, pick → act. Escape leaves the card as the
// fallback; /goal decide re-opens the picker at any time.

let decisionPromptOpen = false;
const automaticDecisionsInFlight = new WeakSet<Goal>();

/** True when the goal is paused on a user decision with options. */
function pendingDecision(): Goal | null {
  const g = state.goal;
  return g && g.status === "paused" && g.pauseKind === "decision" && g.pauseOptions && g.pauseOptions.length > 0 ? g : null;
}

/** Act on ONE decision option — shared by the picker and the auto-select
 * clock so the two surfaces can never disagree about what a pick means.
 *
 * Executable options (`Label (/goal resume)`) RUN the command; a placeholder
 * (`…<arg>`) or prose option is steered to the agent and the work resumes.
 * Returns false when the decision could not be delivered (work stays paused).
 * Reserved options (cancel/accept/tweak/pause/stop) are NOT refused here —
 * the picker may dispatch them as the operator's own hand; the auto-select
 * clock refuses them BEFORE it reaches this function
 * (decision-auto-select.ts owns that classification). */
async function actOnDecisionOption(
  g: Goal,
  label: string,
  ctx: ExtensionContext,
  automaticEntry?: AutomaticDecisionEntry,
): Promise<boolean> {
  const steer = `Decision for the paused goal "${displaySlice(g.objective, 240)}": ${sanitizeDisplayText(label)} — continue on this path.`;
  // v0.29.3: the wipe escape — "… (/glla wipe)" options run the wipe
  // (which Confirms on its own — destructive actions keep their gate).
  if (/\(\/glla wipe\)\s*$/.test(label)) {
    await cmdGllaWipe(ctx);
    return true;
  }
  // Executable options — "Label (/goal cancel)" — RUN the command.
  // Placeholder commands (…/<arg>) fall through to the message path.
  const cmdMatch = label.match(/\((\/goal|\/list|\/loop) ([a-z]+)\)\s*$/);
  if (automaticEntry) {
    const command = cmdMatch && !label.includes("…") && !label.includes("<") ? cmdMatch[0].trim() : "";
    if (command === "(/list next)") {
      const activated = activateNextListItem(ctx, 1, { explicit: true, decisionEntry: automaticEntry });
      if (activated) releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
      return activated || (state.goal?.id !== g.id && state.goal?.autoDefaultLog?.at(-1) === automaticEntry);
    }
    if (command === "(/loop resume)") {
      if (!isHeldLoopResumable(state.loop)) return false;
      await cmdLoop("resume", ctx);
      return isLoopActive();
    }
    if (command === "(/list resume)" && g.policy !== "list") return false;
    const resumesGoal = command === "(/goal resume)" || command === "(/list resume)";
    return (await cmdResume(ctx, { goal: g, entry: automaticEntry, ...(resumesGoal ? {} : { steer }) })) === true;
  }
  if (cmdMatch && !label.includes("…") && !label.includes("<")) {
    const group = (cmdMatch[1] ?? "").replace(/^\//, "");
    const verb = cmdMatch[2];
    // v0.39.55: the interactive tweak editor is executable from the picker —
    // bare tweak pre-fills the current text and its own Confirm gate applies.
    // This is the recovery path for truncated proposals: the picker offers
    // it instead of a broken copy-paste command.
    if ((group === "goal" || group === "list") && verb === "tweak") { await cmdTweak("", ctx, group === "list" ? "list" : "goal"); return true; }
    if (group === "goal" && verb === "resume") await cmdResume(ctx);
    else if (group === "goal" && verb === "cancel") await cmdCancel(ctx);
    else if (group === "goal" && verb === "accept") await cmdAcceptWithFollowups(ctx);
    else if (group === "goal" && verb === "pause") await cmdPause(ctx);
    else if (group === "list" && ["resume", "cancel", "pause", "next", "clear"].includes(verb!)) await cmdList(verb!, ctx);
    else if (group === "loop" && verb === "stop") await cmdLoop("stop", ctx);
    else if (group === "loop" && verb === "resume") await cmdLoop("resume", ctx);
    else if (group === "loop" && ["cancel", "pause", "finish"].includes(verb!)) await cmdLoop(verb!, ctx);
    else {
      if (!safeSteerUser(ctx, steer)) {
        ctx.ui.notify("Decision could not be delivered — work stays paused. /goal decide to retry.", "warning");
        return false;
      }
      await cmdResume(ctx);
    }
    return true;
  }
  // Content choice — deliver to the agent, then resume.
  if (!safeSteerUser(ctx, steer)) {
    ctx.ui.notify("Decision could not be delivered — work stays paused. /goal decide to retry.", "warning");
    return false;
  }
  await cmdResume(ctx);
  return true;
}

/**
 * Adopt the RECOMMENDED option because the operator's configured delay
 * (`decisionAutoSelectMinutes`) elapsed with nobody there. This is the ONE
 * adoption path — the picker's countdown expiry and the heartbeat backstop
 * both call it, so the ledger, the assumption log, and the eligibility rule
 * cannot drift between them.
 *
 * SAFETY: nothing is adopted unless the option classifies as continue-work.
 * A reserved answer (cancel/accept/tweak/pause/stop/clear/wipe), a `/glla`
 * settings task, or a contract amendment keeps the pause parked and says so
 * ONCE per episode — an absent agent must not end or rewrite the work on the
 * operator's behalf.
 *
 * Returns "adopted" | "refused" | "stale" (the decision changed under us).
 * A refused delivery ("the answer could not be carried") is also "refused":
 * the pause stays parked and the failure is ledgered rather than retried
 * forever against a host that cannot send.
 */
export async function adoptRecommendedDecision(
  g: Goal,
  ctx: ExtensionContext,
  minutes?: number,
): Promise<"adopted" | "refused" | "stale"> {
  if (pendingDecision() !== g || automaticDecisionsInFlight.has(g)) return "stale";
  if (supervisorPaused(state) || mainModelRecoveryActive() || state.mainModelRecovery?.manualResumeRequired) return "stale";
  if (warnIfStaleAtEntry(ctx, "decision auto-select")) return "stale";
  const candidate = decisionAutoSelectCandidate(g);
  if (!candidate) return "refused";
  if (!candidate.verdict.adoptable) {
    // Announce it ONCE per episode instead of on every heartbeat tick.
    const tail = readLedgerTail(ctx.cwd, 200);
    const alreadySaid = tail.some((record) => record.type === "decision_auto_select_refused"
      && (record.value as { goalId?: string } | undefined)?.goalId === g.id);
    if (!alreadySaid) {
      appendLedger(ctx.cwd, "decision_auto_select_refused", { goalId: g.id, option: candidate.option.slice(0, 200), reason: candidate.verdict.reason });
      ctx.ui.notify(`Decision auto-select declined — ${candidate.verdict.reason}. The question stays parked for you: ${activeGoalSurfaceCommand("decide")}.`, "info");
    }
    return "refused";
  }
  // The assumption log entry is what the agent must carry into its recap; it
  // has the same shape the mid-run decision default uses.
  const entry = {
    at: new Date().toISOString(),
    reason: (g.pauseReason ?? "decision pause").slice(0, 300),
    chosen: decisionOptionText(candidate.option).slice(0, 300),
    options: (g.pauseOptions ?? []).map((option) => decisionOptionText(option).slice(0, 200)).slice(0, 10),
  };
  const waitedMs = g.pauseDecidedAt ? Date.now() - Date.parse(g.pauseDecidedAt) : undefined;
  const details = {
    goalId: g.id,
    minutes,
    shape: candidate.verdict.shape,
    optionIndex: candidate.index,
    chosen: entry.chosen,
    ...(waitedMs !== undefined && Number.isFinite(waitedMs) ? { waitedMs } : {}),
  };
  automaticDecisionsInFlight.add(g);
  let delivered: boolean;
  try {
    delivered = await actOnDecisionOption(g, candidate.option, ctx, entry);
  } finally {
    automaticDecisionsInFlight.delete(g);
  }
  // The adoption row claims the WORK MOVED, so it is written only after the
  // answer actually landed. A refused delivery (a stale handle, an
  // undeliverable steer) keeps the pause parked and records the failure instead
  // — reporting "adopted" over a still-parked goal is the exact dishonesty the
  // paused-is-safe invariant exists to prevent.
  if (!delivered) {
    appendLedger(ctx.cwd, "decision_auto_select_delivery_failed", { ...details, reason: "the answer could not be delivered or the requested work could not resume" });
    return "refused";
  }
  appendLedger(ctx.cwd, "decision_auto_select_adopted", details);
  ctx.ui.notify(`Decision auto-selected after ${minutes ?? "?"}m without an answer — option ${candidate.index}: ${entry.chosen}.`, "info");
  return "adopted";
}

/** Adopt the recommended decision for the goal's OWN current pause — the
 * heartbeat's entry point (it has no captured Goal handle). Returns "stale"
 * when the pause moved on, so a caller never adopts a different question. */
export async function adoptRecommendedDecisionNow(
  ctx: ExtensionContext,
  minutes: number,
): Promise<"adopted" | "refused" | "stale"> {
  const g = pendingDecision();
  if (!g) return "stale";
  return adoptRecommendedDecision(g, ctx, minutes);
}


/** Open the decision picker for the current decision pause. Returns true
 * when a picker was shown (false → caller notifies "no pending decision"). */
async function showDecisionPrompt(ctx: ExtensionContext): Promise<boolean> {
  if (warnIfStaleAtEntry(ctx, "/goal decide")) return true;
  const g = pendingDecision();
  if (!g || !ctx.hasUI || decisionPromptOpen) return false;
  decisionPromptOpen = true;
  try {
    const title = `Decision needed — ${displaySlice(g.objective, 72)}${g.pauseReason ? ` · ${displaySlice(sanitizeProviderDisplayText(g.pauseReason), 80)}` : ""}`;
    const options = g.pauseOptions!.map((o, i) => (g.pauseRecommended === i + 1 ? `${o}  (recommended)` : o));
    const minutes = loadSettings(ctx.cwd).decisionAutoSelectMinutes;
    const countdownMs = decisionAutoSelectCountdownMs(g, minutes, Date.now());
    const pick = await ctx.ui.select(title, options, countdownMs === undefined ? undefined : { timeout: countdownMs });
    if (!pick) {
      // Escape and a host timeout both resolve undefined. A pick-less close is
      // only an ADOPTION when the durable clock says the delay elapsed — a
      // deliberate Escape before the deadline leaves the pause for the card.
      if (pendingDecision() === g && decisionAutoSelectAdoptable(g, minutes, Date.now())) {
        await adoptRecommendedDecision(g, ctx, resolveDecisionAutoSelectMinutes(minutes));
      }
      return true; // The widget card remains the fallback
    }
    if (warnIfStaleAtEntry(ctx, "/goal decide selection")) return true;
    if (pendingDecision() !== g) {
      ctx.ui.notify("Decision changed while the picker was open — selection was not applied. /goal decide shows the current choice.", "info");
      return true;
    }
    const idx = options.indexOf(pick);
    if (idx < 0) return true; // A response outside offered choices is not consent.
    if (g.pauseContractAmendment && idx === 0) {
      const proposal = g.pauseContractAmendment;
      if ((g.revision ?? 0) !== proposal.baseRevision || g.verificationContract !== proposal.baseContract || proposal.amendment.proposedContract === g.verificationContract) {
        ctx.ui.notify("Amendment not applied — the contract changed or the proposal makes no change. Work remains paused; request a fresh proposal.", "warning");
        return true;
      }
      if (!updateGoal({
        verificationContract: proposal.amendment.proposedContract,
        revision: (g.revision ?? 0) + 1,
        pauseContractAmendment: undefined,
        pauseOptions: undefined,
        pauseRecommended: undefined,
        pauseKind: "blocked",
      }, ctx)) {
        const committed = readGoalStateTransaction(ctx.cwd)?.state.goal;
        if (committed?.id === g.id && committed.revision === (g.revision ?? 0) + 1 && committed.verificationContract === proposal.amendment.proposedContract) {
          ctx.ui.notify("Amendment committed to the durable recovery snapshot, but journal/markdown projection is incomplete. Work remains paused. Repair storage and inspect the revised contract before resuming; do not reapply the consumed proposal.", "warning");
        } else {
          ctx.ui.notify("Amendment not saved — nothing was accepted or resumed. Work remains paused; retry after storage recovers.", "warning");
        }
        return true;
      }
      appendLedger(ctx.cwd, "contract_amendment_applied", { goalId: g.id, revision: (g.revision ?? 0) + 1, itemNumber: proposal.amendment.itemNumber, changeKind: proposal.amendment.changeKind });
      ctx.ui.notify("Contract amendment persisted. Objective, tasks and checkpoints are preserved; the revised contract still requires independent verification.", "info");
      await cmdResume(ctx);
      return true;
    }
    const label = g.pauseOptions![idx] ?? pick.replace(/ {2}\(recommended\)$/, "");
    await actOnDecisionOption(g, label, ctx);
    return true;
  } finally {
    decisionPromptOpen = false;
  }
}

/** Pop the picker after a decision pause lands — deferred so the current
 * turn finishes first (pi serializes dialogs). No-ops without a UI, when
 * disabled (set Decision popup = off in /glla settings), or when one is already open. */
function maybeDecisionPopup(ctx: ExtensionContext): void {
  if (!ctx.hasUI || loadSettings(ctx.cwd).decisionPopup === false) return;
  const cwd = ctx.cwd;
  scheduleSessionTimeout(() => {
    const fresh = freshCtx();
    if (!fresh || fresh.cwd !== cwd) return;
    void showDecisionPrompt(fresh).catch(() => {});
  }, 600);
}

async function cmdGoals(ctx: ExtensionContext): Promise<void> {
  const dir = archiveDir(ctx.cwd);
  if (!fs.existsSync(dir)) {
    ctx.ui.notify("No archived goals yet.", "info");
    return;
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort().reverse();
  if (files.length === 0) {
    ctx.ui.notify("No archived goals yet.", "info");
    return;
  }
  const lines = files.slice(0, 20).map((f) => {
    let status = "?";
    let stop = "";
    let obj = "";
    try {
      const content = fs.readFileSync(path.join(dir, f)).toString("utf8");
      status = content.match(/\*\*Status\*\*:\s*(\w+)/)?.[1] ?? "?";
      stop = content.match(/\*\*Stop reason\*\*:\s*(.+)/)?.[1]?.trim() ?? "";
      obj = content.match(/## Objective\s+>\s*(.+)/)?.[1]?.trim() ?? "";
    } catch { /* unreadable file — show name only */ }
    return `${f.replace(/\.md$/, "")} [${status}] ${displaySlice(obj, 60)}${stop ? ` — ${displaySlice(stop, 40)}` : ""}`;
  });
  ctx.ui.notify(
    `Archived goals (${files.length}${files.length > 20 ? ", showing 20" : ""}):\n` + lines.join("\n"),
    "info",
  );
}

export interface ConflictTweakOptions {
  /** Allow the conflict resolver to update a live/auditing list item as one
   * whole-objective transaction. The user already chose "Update current
   * objective" in the conflict picker; normal `/list tweak` remains paused-only. */
  allowLiveList?: boolean;
  /** C7 out-signal: set when the user EXPLICITLY refused (cancelled the
   * input or declined the confirm). Reset at every cmdTweak entry; the
   * conflict retry loop must never re-prompt after an explicit no. */
  cancelled?: boolean;
}

export async function cmdTweak(
  args: string,
  ctx: ExtensionContext,
  mode: "goal" | "list" = "goal",
  options: ConflictTweakOptions = {},
): Promise<boolean> {
  options.cancelled = false;
  if (warnIfStaleAtEntry(ctx, mode === "list" ? "/list tweak" : "/goal tweak")) return false;
  // note.md item 2: `--rationale` is the expand. The default card is compact;
  // this flag renders the full form in the same consent gate, so nothing is
  // hidden and nothing dominates by default.
  let showRationale = false;
  if (/\s--rationale\b/.test(args) || /^--rationale\b/.test(args.trim())) {
    showRationale = true;
    args = args.replace(/(^|\s)--rationale\b/g, " ").trim();
  }
  const current = state.goal;
  const liveListConflict = mode === "list"
    && options.allowLiveList === true
    && current?.policy === "list"
    && (current.status === "active" || current.status === "auditing");
  const expectedStatus = mode === "list" ? "paused" : "active";
  // Field 2026-09-16 (the VidPro park): /goal tweak accepts a paused goal
  // instead of stranding it behind a resume round-trip. Mirrors /list
  // tweak, which is paused-only and stays paused.
  const tweakable = mode === "list"
    ? current?.status === expectedStatus
    : current?.status === "active" || current?.status === "paused";
  if (!current || (!tweakable && !liveListConflict) || (mode === "list" && current.policy !== "list")) {
    ctx.ui.notify(
      mode === "list"
        ? "No paused list item to tweak. /list tweak <replacement objective, optional 'Done when: ...' clause>"
        : "No goal to tweak. /goal <objective> to start one.",
      "info",
    );
    return false;
  }
  let raw = args.trim();
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw) {
    // v0.34.69 (note.md 2026-08-07: "list tweak seems too literal, doesnt
    // work, it should launcher into a what we update into"): a bare tweak
    // now LAUNCHES the update-proposal flow instead of dying with "Usage:".
    // The current item text is shown (notify preview + input pre-fill), the
    // replacement is collected interactively, and the proposal confirm below
    // still gates the apply — old→new, confirm, then apply.
    const surface = mode === "list" ? "list item" : "goal";
    ctx.ui.notify(
      `Tweak ${surface} — current: ${displaySlice(current.objective, 120)}`,
      "info",
    );
    let v: string | undefined;
    try {
      v = await ctx.ui.input(
        mode === "list"
          ? "What should we update the list item into? (replacement objective, optional 'Done when: ...' clause)"
          : "What should we update the goal into? (replacement objective, optional 'Done when: ...' clause)",
        current.objective,
      );
    } catch {
      v = undefined;
    }
    if (v === undefined || !v.trim()) {
      ctx.ui.notify("Tweak cancelled; nothing changed.", "info");
      options.cancelled = true;
      return false;
    }
    raw = v.trim();
  }
  // Field 2026-09-16 (VidPro ledger — `/goal tweak` adopted "ok adjsut it"
  // as the objective): chatter is a pointer at the session context, not a
  // replacement. Resolve it against what was actually discussed; guide when
  // nothing clear was discussed. Raw chatter never reaches the ledger.
  // This sits in cmdTweak because all adoption paths funnel here: /goal
  // tweak, /list tweak, and the plain-/goal "Update current objective"
  // conflict choice (via updateWholeObjectiveFromConflict).
  const replacement = resolveTweakReplacement(raw, ctx.sessionManager);
  let adopted = raw;
  let inferredNote = "";
  if (replacement.kind === "inferred") {
    adopted = replacement.text;
    inferredNote = ` (inferred from ${replacement.source === "recent-context" ? "recent discussion" : "your message"} — yours read "${displaySlice(raw, 80)}"; cancel and re-run with exact wording if this is wrong)`;
  } else if (replacement.kind === "unresolvable") {
    const surface = mode === "list" ? "list item" : "goal";
    let guidance = `That reads as an acknowledgment rather than a replacement ("${displaySlice(raw, 80)}") — nothing changed. The ${surface} keeps: ${displaySlice(current.objective, 120)}. Say what it should become as full replacement text.`;
    if (replacement.reason === "ambiguous" && replacement.candidates.length > 0) {
      guidance += ` It could mean: ${replacement.candidates.slice(0, 2).map((c) => `"${displaySlice(c, 100)}"`).join(" / ")} — re-run with one in full.`;
    }
    ctx.ui.notify(guidance, "info");
    return false;
  }
  if (/^(?:verification[ -]+contract\b|--(?:verification[-_]?contract|contract)\b)/i.test(adopted)) {
    ctx.ui.notify("Nothing changed: tweak has no standalone verification-contract subcommand or flag. To amend criteria, provide the full existing objective followed by 'Done when: <full revised contract>'. This requires explicit confirmation; omitting the clause preserves the old contract.", "warning");
    return false;
  }
  // Now 184316: strip the trailing procedural tail BEFORE contract
  // extraction — a replacement ending in filing instructions plus an
  // embedded command ("Ensure both objective and verification contract
  // are updated, then /goal resume.") must file the said work, not the
  // instructions about the filing. userSeeds below keeps the said words.
  const proposed = extractVerificationContract(stripTweakProceduralTail(adopted));
  const newObjective = proposed.objective;
  if (!newObjective) {
    // (a bare input of "Done when: ..." only yields this — the replacement
    // has no objective part to apply)
    ctx.ui.notify(
      mode === "list"
        ? "No objective in the replacement text — include what the list item should become."
        : "No objective in the replacement text — include what the goal should become.",
      "info",
    );
    return false;
  }
  // v0.34.51 contract-text semantics (defined + pinned by tests):
  //   supplied clause  → REPLACE the stored contract
  //   omitted clause   → PRESERVE the stored contract (a reword must not
  //                      silently destroy the verification gate)
  //   bare marker      → CLEAR the stored contract ("Done when:" with nothing)
  const hasNewContract = proposed.verificationContract.length > 0;
  const clearsContract = !hasNewContract && proposed.explicitClear;
  // v0.34.69: no-op guard — an identical objective with no contract change
  // must not bump the v0.34.61 revision (which would invalidate the last
  // auditor approval for a tweak that changed NOTHING). Pre-filling the
  // input with the current text makes this reachable by a plain Enter.
  if (
    newObjective.trim() === current.objective.trim()
    && (hasNewContract
      ? proposed.verificationContract === (current.verificationContract ?? "")
      : clearsContract ? !(current.verificationContract ?? "") : true)
  ) {
    ctx.ui.notify("Tweak cancelled — objective and contract are unchanged; nothing was amended.", "info");
    return false;
  }
  // note.md item 2: the default card is the exact consent pair plus one
  // consequence line. The rationale (labels, contract semantics, inference
  // caveat) is one explicit action away, in the SAME dialog. Confirm/Cancel
  // semantics are unchanged: Confirm applies, Cancel changes nothing.
  const tweakInput: TweakConfirmInput = {
    mode,
    currentObjective: sanitizeDisplayText(current.objective),
    newObjective: sanitizeDisplayText(newObjective),
    // Keep the caveat's own wording; only the wrapping parens are dropped.
    inferredNote: inferredNote.trim().replace(/^\(/, '').replace(/\)$/, '') || undefined,
    hasNewContract,
    clearsContract,
    newContract: proposed.verificationContract,
    showRationale,
  };
  let confirmed = false;
  try {
    confirmed = await confirmTweak(ctx, mode === "list" ? "Tweak list item?" : "Tweak goal?", tweakInput);
  } catch {
    confirmed = false;
  }
  if (!confirmed) {
    ctx.ui.notify("Tweak cancelled; goal unchanged.", "info");
    options.cancelled = true;
    return false;
  }
  // The proposal dialog yields to the host. A pause, recovery mark, or other
  // same-goal update may replace state.goal while it is open. Rebase the
  // tweak onto that latest object instead of restoring the pre-dialog
  // snapshot through bumpGoalRevision(current). If another goal replaced it,
  // do not apply this confirmation to the new goal.
  const latest = state.goal;
  if (!latest || latest.id !== current.id) {
    ctx.ui.notify("Tweak cancelled — the goal changed while confirmation was open; no stale state was restored.", "warning");
    return false;
  }
  if (latest.status === "complete" || latest.status === "aborted") {
    ctx.ui.notify("Tweak cancelled — the goal finished while confirmation was open; no stale state was restored.", "warning");
    return false;
  }
  const priorProvenance = latest.objectiveProvenance;
  const userSeeds = [...(priorProvenance?.userSeeds ?? []), adopted].slice(-10);
  const replacingLiveList = liveListConflict
    && latest.policy === "list"
    && (latest.status === "active" || latest.status === "auditing");
  const cancellingAudit = replacingLiveList && latest.status === "auditing";
  const pendingAuditAttempt = cancellingAudit ? latest.pendingCompletion?.attemptId : undefined;
  if (cancellingAudit) {
    if (pendingAuditAttempt) cancelDetachedGoalCompletionAuditor(ctx.cwd, pendingAuditAttempt);
    // Invalidate the detached worker before clearing its durable claim. Its
    // finally block then cannot clear a newer audit's ownership, and the
    // next continuation is free to work the newly adopted whole objective.
    flags.completionAuditInFlight = false;
    flags.latestAuditProgress = null;
    flags.completionAuditRecoveryArmed = false;
    appendLedger(ctx.cwd, "objective_conflict_audit_cancelled", {
      goalId: latest.id,
      attemptId: pendingAuditAttempt,
      reason: "whole-objective conflict update",
    });
  }
  const patch: Partial<Goal> = {
    objective: newObjective,
    objectiveProvenance: {
      originalObjective: priorProvenance?.originalObjective ?? current.objective,
      ...(priorProvenance?.originalContract ? { originalContract: priorProvenance.originalContract } : {}),
      userSeeds,
    },
    ...(cancellingAudit
      ? { status: "active", pendingCompletion: undefined, completionSummary: undefined }
      : {}),
  };
  if (hasNewContract) patch.verificationContract = proposed.verificationContract;
  else if (clearsContract) patch.verificationContract = "";
  // omitted clause → no verificationContract key in the patch: preserved.
  // v0.34.61: contract-scoped revision bump — one of exactly two sites
  // (the other: complete_goal newObjective). persistState no longer bumps.
  // The bump rides INSIDE the patch: updateGoal is the single RAM+disk
  // commit, so a failed transaction write cannot leave a phantom revision
  // in memory (and the success ledger below only records landed writes).
  patch.revision = (latest.revision ?? 0) + 1;
  if (!updateGoal(patch, ctx)) return false;
  appendLedger(ctx.cwd, "goal_tweaked", {
    goalId: latest.id,
    objective: newObjective,
    via: replacingLiveList ? "objective conflict whole-list update" : mode === "list" ? "/list tweak" : "/goal tweak",
  });
  if (replacingLiveList) {
    appendLedger(ctx.cwd, "objective_conflict_updated", {
      goalId: latest.id,
      mode: "list",
      wholeObjective: true,
      objective: newObjective,
      auditCancelled: cancellingAudit,
    });
    ctx.ui.notify("Whole list objective updated; the current item continues against the new objective.", "info");
    scheduleContinuation(ctx, true);
    return true;
  }
  if (mode === "list") {
    ctx.ui.notify("List item tweaked; it remains paused. /list resume to continue.", "info");
    return true;
  }
  // A paused goal stays paused — the tweak must not wake the loop (field
  // 2026-09-16: the VidPro park re-parked on every wake, which is the
  // hamster wheel in the report). The user resumes explicitly when the
  // blocker clears.
  if (latest.status === "paused") {
    ctx.ui.notify("Goal tweaked; it remains paused. /goal resume to continue.", "info");
    return true;
  }
  ctx.ui.notify("Goal tweaked. The loop continues against the new objective.", "info");
  scheduleContinuation(ctx, true);
  return true;
}

/**
 * Conflict resolution is a whole-objective operation. Try the incoming
 * objective once as the proposed replacement; if that cannot be applied,
 * retry the same whole-objective editor (bounded twice). Never descend into
 * `taskList` or ask the user to update tasks one by one.
 */
export async function updateWholeObjectiveFromConflict(
  ctx: ExtensionContext,
  objective: string,
  mode: "goal" | "list",
): Promise<boolean> {
  const options: ConflictTweakOptions = mode === "list" ? { allowLiveList: true } : {};
  if (await cmdTweak(objective, ctx, mode, options)) return true;
  // C7: an explicit user no (cancelled input, declined confirm) ends the
  // whole-objective update — the retry below launches an interactive input
  // prompt, which must never re-prompt after the user already refused.
  if (options.cancelled) return false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    appendLedger(ctx.cwd, "objective_conflict_update_retry", {
      mode,
      attempt,
      wholeObjective: true,
    });
    if (await cmdTweak("", ctx, mode, options)) return true;
    if (options.cancelled) return false;
  }
  return false;
}

// =================================================================
// /list commands (loop 2)
// =================================================================

// Destructive commands unlink sidecars before the snapshot so stale queue
// recovery cannot revive a committed deletion. Save exact bytes (including
// orphaned files) until the journal accepts it. Never overwrite another writer.
function queueRollback(ctx: ExtensionContext, ids?: string[]): (() => void) | undefined {
  const dir = path.join(piGlaDir(ctx.cwd), "goals");
  const copies = new Map<string, Buffer>();
  try {
    const files = ids ? ids.map(id => queueItemPath(ctx.cwd, id)) :
      fs.readdirSync(dir).filter(name => name.endsWith(".queue.json")).map(name => path.join(dir, name));
    for (const file of files) {
      try {
        if (!fs.lstatSync(file).isFile()) throw new Error("Unsafe sidecar");
        copies.set(file, fs.readFileSync(file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      ctx.ui.notify("Queue cleanup refused — could not back up a queue sidecar. Check storage and retry.", "warning");
      return;
    }
  }
  return () => {
    let failed = 0;
    for (const [file, bytes] of copies) {
      try { fs.writeFileSync(file, bytes, { flag: "wx" }); }
      catch {
        try { if (fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(bytes)) continue; }
        catch { /* report below */ }
        failed++;
      }
    }
    if (failed) ctx.ui.notify(`Queue rollback incomplete for ${failed} sidecar(s). Check storage before continuing.`, "warning");
  };
}

function saveCommand(ctx: ExtensionContext, previous: State, command: string, rollback?: () => void): boolean {
  if (persistState(ctx) !== false) return true;
  replaceState(previous);
  rollback?.();
  ctx.ui.notify(`${command} could not be saved. Check .pi-glla storage and retry.`, "warning");
  return false;
}

/**
 * The ONE enqueue path (v0.8.4): bulk import, items[] drafting, and the
 * agent's list_add tool all funnel here. Texts → ListItems (with per-item
 * contract extraction) → appended to the queue → persisted → first item
 * activated when nothing is running. Returns the count enqueued.
 */
// v0.29.1: zombie-twin guard. A draft/enqueue whose objective matches a
// goal COMPLETED in the last 24h re-creates just-finished work — field-
// observed in junk-runner: the INFRA-NEW-18 close was re-drafted 3 minutes
// after the auditor approved it and autoaccept waved the twin straight in,
// where it stormed for 9h against a dead provider. Normalized compare (goal
// ids stripped), 24h lookback, loud skip — never silent.
const DUPLICATE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const LEDGER_TAIL_BYTES = 256 * 1024;
function recentlyCompletedObjectives(cwd: string): Set<string> {
  const done = new Set<string>();
  try {
    const p = ledgerPath(cwd);
    const size = fs.statSync(p).size;
    const buf = Buffer.alloc(Math.min(size, LEDGER_TAIL_BYTES));
    const fd = fs.openSync(p, "r");
    fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length));
    fs.closeSync(fd);
    const cutoff = Date.now() - DUPLICATE_LOOKBACK_MS;
    for (const line of buf.toString("utf-8").split("\n")) {
      if (!line.includes('"goal_archived"') || !line.includes('"complete"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type !== "goal_archived" || e.value?.status !== "complete") continue;
        // appendLedger stamps `at`, not `ts` — read both so the guard
        // actually fires (with `ts` alone every line was skipped and
        // just-finished objectives resurrected as zombie twins).
        if (!(Date.parse(e.ts ?? e.at ?? "") >= cutoff)) continue;
        // v0.29.1+ entries carry the objective inline; older entries fall
        // back to the archived goal file (## Objective → "> …" line).
        let objective = typeof e.value?.objective === "string" ? e.value.objective : "";
        if (!objective && e.value?.goalId) {
          try {
            const md = fs.readFileSync(archivedGoalPath(cwd, e.value.goalId)).toString("utf8");
            objective = md.split("## Objective")[1]?.split("\n").find((l: string) => l.startsWith("> "))?.slice(2) ?? "";
          } catch { /* archived file gone — skip */ }
        }
        if (objective) done.add(normalizeObjective(objective));
      } catch { /* malformed line — skip */ }
    }
  } catch { /* no ledger yet */ }
  return done;
}

export function hydrateListQueueFromDisk(ctx: ExtensionContext): number {
  const memory = listQueue();
  const exclude = new Set<string>();
  if (state.goal?.id) exclude.add(state.goal.id);
  const disk = readQueueFromDisk(ctx.cwd, exclude);
  const diskById = new Map(disk.map((item) => [item.id, item] as const));
  let reconciled = 0;
  const merged = memory.map((item) => {
    const durable = diskById.get(item.id);
    if (!durable) return item;
    const next = { ...item, ...durable };
    if (JSON.stringify(next) !== JSON.stringify(item)) reconciled++;
    return next;
  });
  const known = new Set(memory.map((item) => item.id));
  const recovered = disk.filter((item) => !known.has(item.id));
  if (recovered.length === 0 && reconciled === 0) return 0;
  const combined = [...merged, ...recovered].sort(compareQueueItems);
  const previous = { ...state };
  replaceState({ ...state, list: combined });
  if (!saveCommand(ctx, previous, "Queue recovery")) return -1;
  appendLedger(ctx.cwd, "list_recovered_from_disk", { count: recovered.length, reconciled, hydrated: recovered.length > 0, sidecarSourceOfTruth: reconciled > 0 });
  return recovered.length;
}

/** v0.38.63 (audit-stuck batch, field 124536): while the head goal is
 * parked, re-adding an objective that is already queued — or duplicated
 * inside the same batch — coalesces instead of piling up. Pure; both add
 * funnels (direct + batch) call it with the live queue. */
export function splitParkedQueueDuplicates(texts: string[], queuedObjectives: Array<string | undefined>): { fresh: string[]; coalesced: string[] } {
  const seen = new Set<string>();
  for (const objective of queuedObjectives) {
    if (typeof objective === "string" && objective.trim()) seen.add(normalizeObjective(objective));
  }
  const fresh: string[] = [];
  const coalesced: string[] = [];
  for (const text of texts) {
    let key = "";
    try {
      key = normalizeObjective(parseListItemDeclaration(text).objective);
    } catch { /* unparseable — the funnel below refuses it with its own copy */ }
    if (key && seen.has(key)) {
      coalesced.push(text);
      continue;
    }
    if (key) seen.add(key);
    fresh.push(text);
  }
  return { fresh, coalesced };
}

function enqueueItems(ctx: ExtensionContext, texts: string[], source: string, opts?: { autoActivate?: boolean }): number {
  if (hydrateListQueueFromDisk(ctx) < 0) return 0;
  const recentlyDone = recentlyCompletedObjectives(ctx.cwd);
  const fresh = texts.filter((t) => !recentlyDone.has(normalizeObjective(parseListItemDeclaration(t).objective)));
  const skipped = texts.length - fresh.length;
  if (skipped > 0) {
    const first = texts.find((t) => recentlyDone.has(normalizeObjective(parseListItemDeclaration(t).objective))) ?? "";
    appendLedger(ctx.cwd, "list_duplicate_skipped", { source, count: skipped, objective: first.slice(0, 200) });
    ctx.ui.notify(`Skipped ${skipped} item(s) duplicating work COMPLETED in the last 24h (zombie-twin guard): ${first.slice(0, 90)}`, "warning");
  }
  if (fresh.length === 0) return 0;
  // v0.38.63 (audit-stuck batch, field 124536): while parked, duplicates
  // of waiting work coalesce — the queue must not grow without progress.
  let toQueue = fresh;
  if (state.goal?.status === "paused") {
    const split = splitParkedQueueDuplicates(fresh, listQueue().map((item) => item.objective));
    if (split.coalesced.length > 0) {
      appendLedger(ctx.cwd, "list_parked_duplicate_coalesced", { source, count: split.coalesced.length, objective: split.coalesced[0]!.slice(0, 200), queueDepth: listQueue().length });
      ctx.ui.notify(`Coalesced ${split.coalesced.length} item(s) already waiting behind the paused head — queue depth holds at ${listQueue().length}.`, "info");
    }
    toQueue = split.fresh;
    if (toQueue.length === 0) return 0;
  }
  const items = toQueue.map((text) => {
    const extracted = parseListItemDeclaration(text);
    return {
      id: newGoalId(),
      objective: extracted.objective,
      ...(extracted.agentRole ? { agentRole: extracted.agentRole } : {}),
      verificationContract: extracted.verificationContract || undefined,
      ...(extracted.parallelSafe === undefined ? {} : { parallelSafe: extracted.parallelSafe }),
      // parentObjective is the parse step's transient; the resolved
      // parentId is set below (queue-bound resolution) or stripped on refusal.
      parentObjective: extracted.parentObjective,
      addedAt: nowIso(),
    };
  });
  // v0.34.81 (LIGHT parent/child): bind each child's parentId by objective
  // match. Earlier items in THIS batch win (the natural declaration order:
  // parent first, then its children); if not found there, fall back to the
  // existing queue. Refusals are reported individually — empty objectives
  // (a marker line with no child text after the separator), unresolved
  // parents (typo or parent not yet declared), and one-level-only nesting
  // (a child whose parent is itself a subtask). The rest of the batch is
  // still added; a refusal does NOT roll back the successful bindings.
  const existing = listQueue();
  const refused: string[] = [];
  const resolved: ListItem[] = [];
  for (const item of items) {
    if (!item.parentObjective) {
      resolved.push(item);
      continue;
    }
    if (!item.objective) {
      refused.push(`empty objective after "Subtask of: ${item.parentObjective}" — add the child text after a spaced em-dash separator (e.g. "Subtask of: ${item.parentObjective} — <child>").`);
      continue;
    }
    const candidates = [...resolved, ...existing];
    const parent = candidates.find((c) => normalizeObjective(c.objective) === normalizeObjective(item.parentObjective!));
    if (!parent) {
      refused.push(`unresolved parent "${item.parentObjective}" for child "${item.objective.slice(0, 60)}" — add the parent first (or check the objective spelling).`);
      continue;
    }
    if (parent.parentId) {
      refused.push(`nested subtask "${item.objective.slice(0, 60)}" — one level only (parent "${parent.objective.slice(0, 60)}" is itself a subtask of "${existing.find((c) => c.id === parent.parentId)?.objective.slice(0, 60) ?? "another item"}").`);
      continue;
    }
    const { parentObjective: _drop, ...stored } = item;
    void _drop;
    resolved.push({ ...stored, parentId: parent.id });
  }
  if (refused.length > 0) {
    appendLedger(ctx.cwd, "list_subtask_refused", { source, count: refused.length, refusals: refused });
    ctx.ui.notify(`Refused ${refused.length} subtask item(s): ${refused.join(" | ")}.`, "warning");
  }
  if (resolved.length === 0) return 0;
  const itemsToWrite = assignQueueOrder(resolved, listQueue());
  // v0.34.60: disk-first write order. Each item lands on disk BEFORE any
  // in-memory state mutation, so /list survives a stale extension handle
  // (e.g. /reload, plugin re-init, RAM-only state loss). The
  // .queue.json sidecar is atomic (temp + rename) and idempotent (skips
  // existing files rather than overwriting). A failed member aborts the
  // batch and removes only sidecars written by this attempt.
  const written = itemsToWrite.map((item) => writeQueueItemFile(ctx.cwd, item));
  const failedWrite = written.find((result) => result.failed);
  if (failedWrite) {
    written.forEach((result, index) => {
      if (result.wrote) deleteQueueItemFile(ctx.cwd, itemsToWrite[index]!.id);
    });
    appendLedger(ctx.cwd, "list_queue_disk_write_failed", { source, count: itemsToWrite.length, path: failedWrite.path });
    ctx.ui.notify(`Could not persist the queued item(s) from ${source}; no in-memory queue mutation was applied. Fix disk access and retry.`, "warning");
    return 0;
  }
  const previous = { ...state };
  replaceState({ ...state, list: [...listQueue(), ...itemsToWrite] });
  const diskFirst = written.filter((w) => w.wrote).length === itemsToWrite.length;
  appendLedger(ctx.cwd, "list_queue_disk_first", { source, count: itemsToWrite.length, diskFirst });
  if (!saveCommand(ctx, previous, "List import", () => {
    for (const item of itemsToWrite) {
      if (deleteQueueItemFileResult(ctx.cwd, item.id).failed) ctx.ui.notify("Import rollback incomplete. Check the queue before retrying.", "warning");
    }
  })) return 0;
  appendLedger(ctx.cwd, "list_imported", { source, count: itemsToWrite.length });
  if (state.goal?.status === "paused") {
    // v0.38.63 (audit-stuck batch, field 124536): a parked head queues
    // silently today — the pile-up grows invisibly. Name the jam + depth.
    ctx.ui.notify(`Queued ${itemsToWrite.length} item(s) behind the paused head (${listQueue().length} waiting) — ${state.goal.pauseSuggestedAction ?? "resume the head to continue"}.`, "info");
  }
  if (!state.goal || state.goal.status === "complete" || state.goal.status === "aborted") {
    // v0.28.28: unsolicited sources (the reviewer) do NOT auto-start the
    // head unless autoResume is on — "I cancelled a goal and the next one
    // started itself" was the field complaint. User-driven imports keep
    // the immediate-start behavior (opts default true).
    if (opts?.autoActivate === false) {
      ctx.ui.notify(`Queued ${itemsToWrite.length} item(s) from ${source} — /list next when ready (auto-start is opt-in: enable Auto-resume in /glla settings).`, "info");
      appendLedger(ctx.cwd, "list_autoactivation_held", { source, count: itemsToWrite.length });
    } else {
      activateNextListItem(ctx);
    }
  }
  return itemsToWrite.length;
}

/** Bulk-enqueue parsed items: one Confirm for the whole batch, never drafts. */
async function bulkAddItems(ctx: ExtensionContext, parsed: string[], sourceName: string): Promise<void> {
  if (parsed.length === 0) {
    ctx.ui.notify("No items found (headings/blank lines don't count).", "warning");
    return;
  }
  // v0.23.7: show ALL items in full — a Confirm the user can't fully
  // read is not a gate (same rule as the draft dialog, v0.23.5).
  const preview = parsed.map((t, i) => `  ${i + 1}. ${t}`).join("\n");
  let confirmed = true;
  if (ctx.hasUI) {
    try {
      confirmed = await ctx.ui.confirm(
        "Import into list?",
        `${parsed.length} items from ${sourceName}:\n${preview}`,
      );
    } catch {
      confirmed = false;
    }
  }
  if (!confirmed) {
    ctx.ui.notify("Import cancelled.", "info");
    return;
  }
  const n = enqueueItems(ctx, parsed, sourceName);
  if (!n) return;
  if (state.goal && state.goal.status === "active") {
    ctx.ui.notify(`Imported ${n} items (${listQueue().length} waiting in the list).`, "info");
  }
}

/** Bulk-enqueue from a file: read, parse, delegate to bulkAddItems. */
async function bulkAddFromFile(ctx: ExtensionContext, abs: string): Promise<void> {
  let content: string;
  try {
    content = fs.readFileSync(abs).toString("utf8");
  } catch {
    ctx.ui.notify(`Cannot read: ${abs}`, "warning");
    return;
  }
  await bulkAddItems(ctx, parseListImport(content), path.basename(abs));
}

async function cmdList(args: string, ctx: ExtensionContext): Promise<void> {
  // v0.28.1 (S3): honest staleness warning; read-only subcommands still work.
  const staleEntry = warnIfStaleAtEntry(ctx, "/list");
  const parts = args.trim().split(/\s+/);
  const sub = (parts[0] ?? "").toLowerCase();
  const rest = args.trim().slice(sub.length).trim();

  // v0.34.51: mutating subcommands are REFUSED on a stale handle. An
  // add/clear/cancel/next/remove in a doomed process would persist state the
  // stale session can neither announce nor run — an idle-queue add even
  // activates a goal that can never start, without the interrupt marker
  // goStaleTerminal stamps on send failures. The entry probe already printed
  // the honest recovery result; the user's command belongs to the fresh
  // instance after the lifecycle replacement.
  if (staleEntry && LIST_MUTATING_SUBCOMMANDS.has(sub)) {
    if (queuePendingListOperation(ctx, args)) return;
    appendLedger(ctx.cwd, "list_mutation_refused_stale", { sub });
    return;
  }
  // v0.34.68 (bug 1.7): heal a corrupted mode flag BEFORE the pause/
  // resume/tweak/cancel gates branch on state.goal.policy — the gate used
  // to silently refuse the whole surface until a restart.
  healGoalPolicy(ctx);
  // v0.35.4 audit: sidecars are durable queue state, not a display-only
  // fallback. Hydrate orphaned disk items before any list surface can count,
  // remove, cancel, or activate them.
  if (!staleEntry && hydrateListQueueFromDisk(ctx) < 0) return;

  // v0.36.1: `/list start` is an explicit-consent alias for the existing
  // queue-head activation path. With no queued item it uses only one bounded,
  // clear user objective and keeps the list's normal Confirm gate; it never
  // turns context into an unconfirmed queue entry. Keep this after hydration
  // so a sidecar-only queue is activated instead of mistaken for an empty one.
  if (sub === "start") {
    if (rest) {
      ctx.ui.notify("Usage: /list start — activates the queued head, or starts the normal list drafting flow from one clear recent objective.", "info");
      return;
    }
    if (listQueue().length > 0) {
      await cmdList("next", ctx);
      return;
    }
    const inference = inferStartFromSession(ctx.sessionManager);
    if (inference.kind === "clear") {
      ctx.ui.notify(`${explainStartInference(inference)} /list start keeps the list's Confirm gate; the inferred text will be drafted into queue items before anything is activated.`, "info");
      await startDrafting(ctx, "list", inference.objective);
      return;
    }
    notifyStartInferenceFallback(ctx, "list", inference);
    await startDrafting(ctx, "list", startInferenceSeed(inference));
    return;
  }

  if (sub === "audit") {
    // v0.31.0: /list audit [focus] — collect-then-drain (user design
    // 2026-07-31: "run a project audit, collect a bunch of tasks, then do
    // them all too"). The audit item COLLECTS findings (changes no code);
    // its completion fans each open finding out into the queue and the
    // list drains them fix by fix, each with its own isolated audit.
    // Distinct from /goal audit (fix-in-pass, one audited unit) and
    // /loop audit (forever fix-first cadence).
    // v0.31.1: an active audit loop is already draining this findings file —
    // a collect pass would double-hunt the same ground.
    if (state.loop?.active && state.loop.target.includes(LOOP_AUDIT_MARKER)) {
      appendLedger(ctx.cwd, "audit_stack_warn", { have: "loop", starting: "list" });
      ctx.ui.notify("An audit loop is already draining findings here — /list audit would double-hunt the same ground. /loop status to see it.", "warning");
    }
    const objective = listAuditCollectTarget(rest || undefined);
    const n = enqueueItems(ctx, [objective], "/list audit");
    if (n === 0) return; // zombie-twin guard already explained itself
    ctx.ui.notify(
      "Audit collection item queued — it CHANGES NO CODE: it appends findings to " +
        AUDIT_FINDINGS_REL +
        ", and on completion each open finding becomes its own list item (fixes drain one audited commit at a time). DECIDE findings are presented to you, never queued.",
      "info",
    );
    return;
  }

  if (sub === "depth") {
    // v0.25.3: long-running state at a glance — queue depth, oldest item
    // age, average item duration from archived list-policy goals.
    const stats = computeListDepthFromLedger(listQueue(), ctx.cwd, Date.now());
    ctx.ui.notify(`/list depth: ${formatListDepth(stats)}`, "info");
    return;
  }

  if (sub === "tweak") {
    await cmdTweak(rest, ctx, "list");
    return;
  }

  if (sub === "pause" && !rest) {
    if (!state.goal || state.goal.policy !== "list") {
      ctx.ui.notify(
        state.goal ? "The active work is a standalone goal — /goal pause to pause it." : "No active list item to pause. /list show to see the list.",
        "info",
      );
      return;
    }
    await cmdPause(ctx);
    return;
  }

  if (sub === "resume" && !rest) {
    // Resume the list's head. The head activates AS the active goal, so this
    // is the same motion as /goal resume — named for the surface the user is
    // looking at (v0.22.7: "we would just unpause, and that is next").
    // An unacknowledged continuation leaves a list item ACTIVE with an
    // interruption marker (the work was not user-paused). Treat that exact
    // recovery state as resumable here; otherwise /list resume would reject
    // the one command that can release its dispatch stand-down.
    const listDispatchRecovery = state.goal
      && state.goal.policy === "list"
      && state.goal.status === "active"
      && (!!state.goal.interruptedAt || flags.continuationDispatchStoodDown);
    if (!state.goal || (state.goal.status !== "paused" && state.goal.status !== "auditing" && !listDispatchRecovery)) {
      const terminalListItem = state.goal?.policy === "list"
        && (state.goal.status === "complete" || state.goal.status === "aborted");
      ctx.ui.notify(
        terminalListItem
          ? `The last list item is ${statusLabel(state.goal!.status)} and archived${state.goal!.stopReason ? ` (${displaySlice(state.goal!.stopReason, 90)})` : ""}; nothing to resume. Re-add it with /list or activate a waiting item with /list next.`
          : "No paused list item to resume. /list show to see the list.",
        "info",
      );
      return;
    }
    if (state.goal.policy !== "list") {
      ctx.ui.notify(`The paused goal didn't come from the list — ${activeGoalSurfaceCommand("resume")} to continue it.`, "info");
      return;
    }
    await cmdResume(ctx);
    return;
  }

  // v0.38.51 (user note 2026-09-12): bare /list drafts from context like
  // bare /goal does — /list show remains the viewer. The stale guard
  // mirrors cmdSet's empty-goal path: a draft seed on a doomed handle
  // would latch the drafting gate with no live turn to deliver it.
  if (!sub) {
    if (staleEntry) return;
    await startDrafting(ctx, "list");
    return;
  }

  if (sub === "show") {
    // A stale handle may inspect durable sidecars, but inspection must stay
    // byte-read-only: do not turn recovery into a shared-ledger write from
    // the superseded session.
    const memQueue = listQueue();
    // v0.34.60: stale-handle fallback. If in-memory is empty but disk has
    // queue sidecar files (a fresh pi session that hasn't yet reparsed
    // active.jsonl, or a torn jsonl write), recover from
    // .pi-glla/goals/*.queue.json instead of falsely reporting "list is
    // empty". Exclude any goalId that's already active or archived so we
    // don't re-show active/finished work as queued.
    let queue = memQueue;
    if (queue.length === 0) {
      const exclude = new Set<string>();
      if (state.goal?.id) exclude.add(state.goal.id);
      const diskQueue = readQueueFromDisk(ctx.cwd, exclude);
      if (diskQueue.length > 0) {
        if (!staleEntry) appendLedger(ctx.cwd, "list_recovered_from_disk", { count: diskQueue.length });
        queue = diskQueue;
      }
    }
    const lines: string[] = [];
    if (state.goal) {
      const terminal = state.goal.status === "complete" || state.goal.status === "aborted";
      const view = goalWorkView(state.goal, state);
      const waitingHold = view.lifecycle === "waiting" && isPersistenceDegraded();
      lines.push(`${terminal ? "Last" : view.lifecycle === "waiting" ? (waitingHold ? "Waiting (storage hold)" : "Waiting") : "Active"}: [${state.goal.policy}] ${displaySlice(state.goal.objective, 80)} (${view.lifecycle === "waiting" ? waitingStatusLabel(isPersistenceDegraded()) : statusLabel(state.goal.status)})`);
      lines.push(buildWorkLifecycleSummary({ ...state, loop: undefined }));
      if (state.goal.repairTarget) {
        lines.push(`Replan target (preserved): ${displaySlice(state.goal.repairTarget.objective, 180)}`);
      }
    } else {
      lines.push("Active: (none)");
    }
    const recoveryLines = formatMainModelRecoveryStatus(state.mainModelRecovery, normalizeMainModelFallbackRefs(loadSettings(ctx.cwd).mainModelFallbacks), Date.now(), mainModelRecoveryRuntimeStatus());
    if (recoveryLines.length > 0) lines.push(...recoveryLines);
    if (queue.length === 0) {
      lines.push("List: empty. /list <describe your tasks, or a plan file> — the agent shapes dumps into items, files import directly.");
    } else {
      lines.push(`List (${queue.length}):`);
      const PAGE = 15;
      // v0.34.81 (LIGHT parent/child): render parents as `[group: N open]`
      // and their children as hierarchical sub-numbers (`1.1`, `1.2`).
      // Groups are skipped in the outer loop; children are rendered under
      // their parent, preserving queue order so adjacent declarations stay
      // adjacent visually. The PAGE limit caps top-level entries — a parent
      // at the boundary still shows all of its children to keep the block
      // coherent (children of a sliced-off parent would orphan).
      let flat = 0;
      let omitted = 0;
      for (const item of queue) {
        if (item.parentId) continue; // rendered under its parent
        if (flat >= PAGE) { omitted++; continue; }
        const children = queue.filter((c) => c.parentId === item.id);
        const open = groupOpenChildren(item.id);
        flat++;
        const labels: string[] = [];
        if (item.agentRole) labels.push(item.agentRole);
        if (item.parallelSafe) labels.push("parallel");
        if (open > 0) labels.push(`group: ${open} open`);
        const tag = labels.length ? ` [${labels.join(", ")}]` : "";
        lines.push(`  ${flat}. ${displaySlice(item.objective, 90)}${tag}`);
        if (item.repairTarget) {
          lines.push(`     ↳ REPLAN TARGET: ${displaySlice(item.repairTarget.objective, 180)}`);
        }
        children.forEach((c, ci) =>
          lines.push(`     ${flat}.${ci + 1} ${displaySlice(c.objective, 80)}${c.agentRole ? ` [${c.agentRole}]` : ""}${c.parallelSafe ? " [parallel]" : ""}`),
        );
      }
      if (omitted > 0) {
        lines.push(`  … and ${omitted} more top-level item(s). /list remove <n> to prune, /list clear to empty.`);
      }
    }
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }


  // v0.19.0: `add` and `import` are pure no-op aliases — the verb changes
  // nothing, detection routes everything. `/list plan.md` and
  // `/list add plan.md` both import; `/list fix x, do y` and
  // `/list add fix x, do y` both draft. Rationale: a list item activates
  // RAW when it reaches the head, so the drafting interview is the only
  // quality gate an item ever gets — a verb whose only job was skipping
  // that gate was a leak, not an escape hatch. The direct path is an
  // explicit "Done when:" clause (user already did the contract work).
  if (sub === "add" || sub === "import") {
    if (!rest) {
      await startDrafting(ctx, "list");
      return;
    }
    const aliased = routeListText(ctx.cwd, rest.replace(/^["']|["']$/g, ""), { explicitAdd: true });
    if (aliased.kind === "file") {
      await bulkAddFromFile(ctx, aliased.path);
      return;
    }
    if (aliased.kind === "batch") {
      await bulkAddItems(ctx, aliased.items, "pasted text");
      return;
    }
    if (aliased.kind === "direct") {
      addSingleItem(ctx, aliased.text);
      return;
    }
    await startDrafting(ctx, "list", aliased.seed);
    return;
  }

  // v0.35.33: /list plan [seed] — the extended draft for LIST items: deep
  // research + multi-round interview, then the agent proposes items[] through
  // the SAME one-Confirm batch path (never per-item activation). Intended for
  // greenfield/megaplan decomposition where the standard interview is too
  // shallow. Plain /list add keeps its fast behavior unchanged.
  if (sub === "plan") {
    // staleEntry was already gated by LIST_MUTATING_SUBCOMMANDS above.
    await startDrafting(ctx, "list", rest || undefined, "plan");
    return;
  }

  if (sub === "clear" && !rest) {
    if (stateRootPending()) {
      ctx.ui.notify("List clear deferred — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
      return;
    }
    // v0.34.61: delete the sidecars of every removed item BEFORE clearing
    // state. The /list disk-recovery fallback scans .pi-glla/goals/*.queue.json
    // when memQueue is empty; without this, a /list clear followed by a
    // stale-handle reload would resurrect the cleared items.
    const dropped = listQueue();
    const previous = { ...state };
    const rollback = queueRollback(ctx);
    if (!rollback) return;
    const clearedSidecars = clearQueueItemFiles(ctx.cwd);
    if (clearedSidecars.failed.length > 0) {
      rollback();
      appendLedger(ctx.cwd, "list_clear_sidecar_cleanup_failed", { count: clearedSidecars.failed.length, sidecars: clearedSidecars.failed });
      ctx.ui.notify(`List clear refused — ${clearedSidecars.failed.length} queue sidecar(s) could not be removed. The in-memory list is unchanged; fix disk access and retry.`, "warning");
      return;
    }
    replaceState({ ...state, list: [] });
    if (!saveCommand(ctx, previous, "/list clear", rollback)) return;
    appendLedger(ctx.cwd, "list_cleared", { count: dropped.length, sidecars: clearedSidecars.removed });
    if (clearedSidecars.failed.length > 0) ctx.ui.notify(`List clear could not remove ${clearedSidecars.failed.length} queue sidecar(s); the list is not fully clean.`, "warning");
    ctx.ui.notify(`List cleared. Active goal (if any) is untouched — ${activeGoalSurfaceCommand("cancel")} for that, /list cancel to stop the whole list.`, "info");
    return;
  }

  // v0.24.1: ONE verb for "stop this whole list" — aborts the active item
  // when it's list-sourced AND drops the waiting items. Before this the user
  // had to know to combine /goal cancel + /list clear.
  if (sub === "cancel" && !rest) {
    if (stateRootPending()) {
      ctx.ui.notify("List cancel deferred — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
      return;
    }
    const waiting = listQueue().length;
    const activeIsListItem = state.goal?.policy === "list" && (state.goal.status === "active" || state.goal.status === "paused" || state.goal.status === "auditing");
    if (waiting === 0 && !activeIsListItem) {
      ctx.ui.notify(`No list to cancel — nothing waiting, and the active goal (if any) isn't a list item. ${activeGoalSurfaceCommand("cancel")} aborts a standalone goal.`, "info");
      return;
    }
    const dropped = waiting;
    const listCancelStopReason = "list cancelled";
    const listCancelledGoal = activeIsListItem ? state.goal : undefined;
    const listCancelRecap = listCancelledGoal
      ? compactTerminalCompletionSummary({
        goal: listCancelledGoal,
        status: "aborted",
        stopReason: listCancelStopReason,
        archivePath: path.relative(ctx.cwd, archivedGoalPath(ctx.cwd, listCancelledGoal.id)) || archivedGoalPath(ctx.cwd, listCancelledGoal.id),
      })
      : undefined;
    if (activeIsListItem && !archiveCurrentGoal(ctx, "aborted", listCancelStopReason)) return;
    // v0.35.0: clear the union of RAM and disk queue state. Orphaned
    // sidecars otherwise resurrected after a stale reload.
    const previous = { ...state };
    const rollback = queueRollback(ctx);
    if (!rollback) return;
    const clearedSidecars = clearQueueItemFiles(ctx.cwd);
    if (clearedSidecars.failed.length > 0) {
      rollback();
      appendLedger(ctx.cwd, "list_cancel_sidecar_cleanup_failed", { count: clearedSidecars.failed.length, sidecars: clearedSidecars.failed });
      ctx.ui.notify(`List cancellation is incomplete — ${clearedSidecars.failed.length} queue sidecar(s) could not be removed. Waiting items remain recoverable; fix disk access and retry.`, "warning");
      if (activeIsListItem) ctx.abort();
      return;
    }
    replaceState({ ...state, list: [] });
    if (!saveCommand(ctx, previous, "/list cancel", rollback)) return;
    appendLedger(ctx.cwd, "list_cancelled", { abortedActive: activeIsListItem, dropped, sidecars: clearedSidecars.removed });
    ctx.ui.notify(
      `List cancelled: ${activeIsListItem ? "active item aborted + " : ""}${dropped} waiting item(s) dropped.${!activeIsListItem && state.goal && state.goal.status === "active" ? ` Active goal is not a list item — untouched (${activeGoalSurfaceCommand("cancel")} for that).` : ""}${listCancelRecap ? `\nRecap: ${listCancelRecap}` : ""}`,
      "info",
    );
    if (clearedSidecars.failed.length > 0) ctx.ui.notify(`List cancel could not remove ${clearedSidecars.failed.length} queue sidecar(s); retry after fixing disk access.`, "warning");
    if (activeIsListItem) ctx.abort();
    return;
  }

  if (sub === "next") {
    // Skip the current active goal (abort it) and activate a queued item.
    // Bare = the head (FIFO default); /list next <n> = item n (shopping-list
    // semantics: order is the default, not the law). Hierarchical positions
    // mirror /list show: `1.1` addresses a child, while `2` skips over the
    // children of top-level item 1.
    const position = rest ? visibleListPosition(listQueue(), rest) : undefined;
    if (rest && !position) {
      ctx.ui.notify(`Usage: /list next [visible position such as 1, 2, or 1.1]`, "info");
      return;
    }
    const n = position ? position.flatIndex + 1 : 1;
    const label = position?.label ?? "1";
    const targetItem = position?.item ?? listQueue()[0];
    if (targetItem) {
      const current = liveObjectives(state);
      if (current.length > 0) {
        const choice = await chooseObjectiveConflict(ctx, "list", targetItem.objective, current);
        if (choice === "cancel") {
          ctx.ui.notify("List activation cancelled; the current objective is unchanged.", "info");
          return;
        }
        if (choice === "update") {
          const incomingWholeList = targetItem.objective + (targetItem.verificationContract ? `\nDone when:\n${targetItem.verificationContract}` : "");
          const updated = await updateWholeObjectiveFromConflict(ctx, incomingWholeList, "list");
          if (!updated) {
            ctx.ui.notify("Whole list update was not applied; the current objective and queue are unchanged.", "info");
          }
          return;
        }
        for (const item of current) {
          if (item.kind === "loop" && isLoopActive()) {
            await cmdLoop("stop", ctx);
            if (isLoopActive()) return;
          } else if (item.kind !== "loop" && state.goal && ["active", "auditing"].includes(state.goal.status)) {
            const skippedGoal = state.goal;
            const skipReason = `skipped via /list next ${label !== "1" ? label : ""}`.trim();
            const skipRecap = compactTerminalCompletionSummary({
              goal: skippedGoal,
              status: "aborted",
              stopReason: skipReason,
              archivePath: path.relative(ctx.cwd, archivedGoalPath(ctx.cwd, skippedGoal.id)) || archivedGoalPath(ctx.cwd, skippedGoal.id),
            });
            if (!archiveCurrentGoal(ctx, "aborted", skipReason)) return;
            ctx.ui.notify(`Previous ${skippedGoal.policy === "list" ? "list item" : "goal"} skipped; the selected list item will be activated.\nRecap: ${skipRecap}`, "info");
            notifyExternal(ctx, `${skippedGoal.policy === "list" ? "List item" : "Goal"} skipped via /list next: ${skipRecap}`);
          }
        }
      }
    }
    if (!activateNextListItem(ctx, n, { explicit: true, displayLabel: label })) {
      ctx.ui.notify(listQueue().length === 0 ? "List is empty — nothing to activate." : `No visible item #${label} (list has ${visibleListPositions(listQueue()).length}).`, "info");
    } else {
      // Explicit list activation is also continuation consent, even when the
      // activated item is a fresh queue head rather than the parked goal.
      releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
    }
    return;
  }

  if (sub === "remove" || sub === "rm") {
    const queue = listQueue();
    const position = visibleListPosition(queue, rest);
    if (!position) {
      ctx.ui.notify("Usage: /list remove <visible position such as 1, 2, or 1.1>", "info");
      return;
    }
    const n = position.flatIndex;
    const removed = position.item;
    // C4: a group remove cascades to its queued children — otherwise the
    // children stay queued but invisible (position/render loops skip
    // parentId rows whose parent is gone) and their sidecars could
    // resurrect them. One Confirm for the whole batch; a live child goal
    // blocks the remove instead of going out from under it.
    const cascade = queue.filter((c) => c.parentId === removed.id);
    if (state.goal?.parentId === removed.id && state.goal.status !== "complete" && state.goal.status !== "aborted") {
      ctx.ui.notify(`Remove refused — "${displaySlice(removed.objective, 60)}" owns the live goal. Finish or park it first.`, "warning");
      return;
    }
    if (cascade.length > 0) {
      let confirmed = false;
      try {
        confirmed = await ctx.ui.confirm(
          `Remove group and ${cascade.length} subtask${cascade.length === 1 ? "" : "s"}?`,
          [displaySlice(removed.objective, 120), ...cascade.map((c) => `• ${displaySlice(c.objective, 100)}`)].join("\n"),
        );
      } catch {
        confirmed = false;
      }
      if (!confirmed) {
        ctx.ui.notify("Remove cancelled; the list is unchanged.", "info");
        return;
      }
    }
    const previous = { ...state };
    const rollback = queueRollback(ctx, [removed.id, ...cascade.map(child => child.id)]);
    if (!rollback) return;
    for (const child of cascade) {
      const childDeleted = deleteQueueItemFileResult(ctx.cwd, child.id);
      if (childDeleted.failed) {
        rollback();
        appendLedger(ctx.cwd, "list_remove_sidecar_delete_failed", { id: child.id, path: childDeleted.path });
        ctx.ui.notify(`Remove refused — the durable sidecar for ${displaySlice(child.objective, 80)} could not be removed. The group remains queued; fix disk access and retry.`, "warning");
        return;
      }
    }
    // v0.34.61: delete the sidecar so the /list disk-recovery fallback
    // cannot resurrect the removed item. Without this, the new fallback
    // (cmdList → readQueueFromDisk) would show the removed item after
    // a stale-handle /list, contradicting the user's explicit remove.
    const deleted = deleteQueueItemFileResult(ctx.cwd, removed.id);
    if (deleted.failed) {
      rollback();
      appendLedger(ctx.cwd, "list_remove_sidecar_delete_failed", { id: removed.id, path: deleted.path });
      ctx.ui.notify(`Remove refused — the durable sidecar for ${displaySlice(removed.objective, 80)} could not be removed. The item remains queued; fix disk access and retry.`, "warning");
      return;
    }
    replaceState({ ...state, list: queue.filter((c, i) => i !== n && c.parentId !== removed.id) });
    if (!saveCommand(ctx, previous, "/list remove", rollback)) return;
    appendLedger(ctx.cwd, "list_removed", { id: removed.id, objective: removed.objective, ...(cascade.length > 0 ? { cascaded: cascade.map((c) => c.id) } : {}) });
    ctx.ui.notify(cascade.length > 0 ? `Removed group + ${cascade.length} subtask${cascade.length === 1 ? "" : "s"}: ${displaySlice(removed.objective, 80)}` : `Removed: ${displaySlice(removed.objective, 80)}`, "info");
    return;
  }

  // v0.34.53: /list settings is not a list verb — it used to fall into the
  // natural-language dump and start a drafting interview with seed
  // "settings". Settings live under /glla: the bare command opens the
  // settings table and the action verbs (status, resume, wipe, …) live
  // there too. Redirect explicitly — never draft from a settings query.
  // Read-only: works on a stale handle too, like the /glla read-only actions.
  if (sub === "settings") {
    if (!staleEntry) appendLedger(ctx.cwd, "list_settings_redirect", {});
    ctx.ui.notify(
      "Settings are under /glla, not /list — bare /glla opens the settings table (status/log/stats/audits and the actions live there too).",
      "info",
    );
    return;
  }

  // v0.18.0: an unknown first word isn't an error — it's a natural-language
  // dump. "/list fix the login bug, add dark mode, write docs" should MAKE
  // a list, not print usage. Detection chain: file → batch → contract →
  // conversational decomposition (drafting). The explicit verb for adding
  // one item verbatim is /list add.
  let raw = args.trim();
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    raw = raw.slice(1, -1).trim();
  }
  // The dump fallthrough is always mutating — refuse it on a stale handle.
  if (staleEntry) {
    if (queuePendingListOperation(ctx, args)) return;
    appendLedger(ctx.cwd, "list_mutation_refused_stale", { sub: "dump" });
    return;
  }
  const route = routeListText(ctx.cwd, raw);
  if (route.kind === "file") {
    await bulkAddFromFile(ctx, route.path);
    return;
  }
  if (route.kind === "batch") {
    await bulkAddItems(ctx, route.items, "pasted text");
    return;
  }
  if (route.kind === "direct") {
    addSingleItem(ctx, route.text);
    return;
  }
  await startDrafting(ctx, "list", route.seed);
}

/** Append one objective to the list; activate immediately when idle. */
/** v0.38.63 (audit-stuck batch, field 124536): parked-coalesce early-out
 * for the direct funnel — true when the add merged into waiting work. */
function coalesceParkedDuplicate(ctx: ExtensionContext, raw: string): boolean {
  if (state.goal?.status !== "paused") return false;
  if (splitParkedQueueDuplicates([raw], listQueue().map((item) => item.objective)).coalesced.length === 0) return false;
  appendLedger(ctx.cwd, "list_parked_duplicate_coalesced", { source: "direct", count: 1, objective: raw.slice(0, 200), queueDepth: listQueue().length });
  ctx.ui.notify(`Already waiting behind the paused head — coalesced, queue depth holds at ${listQueue().length}.`, "info");
  return true;
}

function addSingleItem(ctx: ExtensionContext, raw: string): void {
  if (hydrateListQueueFromDisk(ctx) < 0) return;
  if (coalesceParkedDuplicate(ctx, raw)) return;
  const extracted = parseListItemDeclaration(raw);
  // Same zombie-twin guard as the enqueueItems funnel: a just-finished
  // objective re-added via /list add must not resurrect as a fresh item.
  if (recentlyCompletedObjectives(ctx.cwd).has(normalizeObjective(extracted.objective))) {
    appendLedger(ctx.cwd, "list_duplicate_skipped", { source: "direct", count: 1, objective: extracted.objective.slice(0, 200) });
    ctx.ui.notify(`Already completed recently — not re-queued: ${displaySlice(extracted.objective, 80)}`, "info");
    return;
  }
  const item = assignQueueOrder([{
    id: newGoalId(),
    objective: extracted.objective,
    ...(extracted.agentRole ? { agentRole: extracted.agentRole } : {}),
    verificationContract: extracted.verificationContract || undefined,
    ...(extracted.parallelSafe === undefined ? {} : { parallelSafe: extracted.parallelSafe }),
    addedAt: nowIso(),
  }], listQueue())[0]!;
  // v0.34.61: disk-first — write the sidecar BEFORE mutating state so the
  // item survives an orchestrator-turn death between state mutation and
  // persistState (the original bug for /list add "<direct text>").
  const written = writeQueueItemFile(ctx.cwd, item);
  if (written.failed) {
    ctx.ui.notify("Could not persist the list item; no in-memory queue mutation was applied. Fix disk access and retry.", "warning");
    return;
  }
  const previous = { ...state };
  replaceState({ ...state, list: [...listQueue(), item] });
  if (!saveCommand(ctx, previous, "/list add", () => {
    if (deleteQueueItemFileResult(ctx.cwd, item.id).failed) ctx.ui.notify("Add rollback incomplete. Check the queue before retrying.", "warning");
  })) return;
  appendLedger(ctx.cwd, "list_added", { id: item.id, objective: item.objective });
  // Nothing active → activate immediately.
  if (!state.goal || state.goal.status === "complete" || state.goal.status === "aborted") {
    activateNextListItem(ctx);
  } else {
    ctx.ui.notify(`Added to the list (${listQueue().length} waiting): ${displaySlice(extracted.objective, 80)}`, "info");
  }
}

/**
 * Push notification, folded IN by default (v0.28.34 — user: "leaving it to
 * the user to set up sucks, cause then they won't have it"). Resolution:
 *   notifyCmd === "off"   → silent (explicit opt-out)
 *   notifyCmd set         → that command, message passed as $1
 *   notifyCmd unset       → auto-detect ONCE per session: notify-send
 *                           (Linux) or osascript (macOS); none → silent.
 * Pushes fire only where there is something to DO — pauses, auditor
 * verdicts, storms, wedge, persistence degradation — never per-turn noise.
 * Fire-and-forget: a broken notifier never blocks the loop.
 */
let autoNotifyCmd: string | null | undefined; // undefined = not probed yet

function probeAutoNotify(ctx: ExtensionContext): void {
  if (autoNotifyCmd !== undefined || !flags.extensionApi) return;
  autoNotifyCmd = null; // probing sentinel — drops at most the first push
  void flags.extensionApi
    .exec("bash", ["-c", "command -v notify-send || command -v osascript || true"], { cwd: ctx.cwd })
    .then((r) => {
      const found = String((r as { stdout?: string }).stdout ?? "").trim();
      if (found.endsWith("notify-send")) autoNotifyCmd = `notify-send "pi-goal-list-loop-audit" "$1"`;
      // env-var handoff: the message never touches AppleScript quoting.
      else if (found.endsWith("osascript")) autoNotifyCmd = `GLLA_MSG="$1" osascript -e 'display notification (system attribute "GLLA_MSG") with title "pi-goal-list-loop-audit"'`;
      else autoNotifyCmd = null;
    })
    .catch(() => {
      autoNotifyCmd = null;
    });
}


async function cmdReview(args: string, ctx: ExtensionContext): Promise<void> {
  if (warnIfStaleAtEntry(ctx, "/review")) return;
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const id = parts[0] ?? "";
  const modeArg = parts[1];
  const validModes = ["off", "on", "auto", "aggressive"] as const;
  const mode = (validModes as readonly string[]).includes(modeArg ?? "")
    ? (modeArg as typeof validModes[number])
    : undefined;
  if (modeArg && !mode) {
    ctx.ui.notify(`Unknown mode "${modeArg}" — use off | on | auto | aggressive.`, "warning");
    return;
  }
  if (!id) {
    ctx.ui.notify(`Usage: /review <goal-id> [${validModes.join("|")}] — see /goal archive for ids.`, "info");
    return;
  }
  // Resolve the id against the archive (suffix match allowed).
  let goalId = id;
  let objective = "(archived goal)";
  try {
    const files = fs.readdirSync(archiveDir(ctx.cwd)).filter((f) => f.endsWith(".md"));
    const exact = files.find((f) => f === `${id}.md`);
    // C8: a substring id matching several archived goals must not silently
    // review whichever readdir returns first — refuse with the candidates.
    const matches = exact ? [exact] : files.filter((f) => f.includes(id));
    if (matches.length === 0) {
      ctx.ui.notify(`No archived goal matching "${id}". /goal archive lists them.`, "warning");
      return;
    }
    if (matches.length > 1) {
      const shown = matches.slice(0, 8).map((f) => f.replace(/\.md$/, ""));
      ctx.ui.notify(
        `"${id}" matches ${matches.length} archived goals — use a longer id:\n${shown.join("\n")}${matches.length > 8 ? `\n…(+${matches.length - 8} more)` : ""}`,
        "warning",
      );
      return;
    }
    const match = matches[0]!;
    goalId = match.replace(/\.md$/, "");
    const md = fs.readFileSync(path.join(archiveDir(ctx.cwd), match)).toString("utf8");
    const objMatch = md.match(/## Objective\n\n> ([\s\S]*?)(?:\n\n|$)/);
    if (objMatch) objective = objMatch[1]!.replace(/\n/g, " ").slice(0, 300);
  } catch {
    ctx.ui.notify(`No archive found for ${id}.`, "warning");
    return;
  }
  fireReviewer(ctx, { kind: "goal", goalId, objective, terminal: "goal-complete" }, { manual: true, mode });
}

/** v0.27.9: /glla tooloverride <action> [args] — per-tool override menu.
 * Actions:
 *   list                                show current allow/hide/perToolConfig
 *   allow <tool>                        force <tool> visible despite modlist
 *   hide <tool>                         force <tool> hidden despite session
 *   unallow <tool>                      remove from allow list
 *   unhide <tool>                       remove from hide list
 *   set <tool> <key>=<value>            write perToolConfig[tool][key]
 *   unset <tool> <key>                  remove perToolConfig[tool][key]
 * Example: /glla tooloverride allow bash hide write_file set bash timeout=60 */
async function cmdToolOverride(args: string, ctx: ExtensionContext): Promise<void> {
  const settings = loadSettings(ctx.cwd);
  const current = settings.toolOverrides ?? {};
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const action = parts[0];
  if (!action || action === "list" || action === "show") {
    const allow = current.allow ?? [];
    const hide = current.hide ?? [];
    const cfg = current.perToolConfig ?? {};
    const out = `toolOverrides (project):\n  allow: ${allow.length ? allow.join(", ") : "(none)"}\n  hide: ${hide.length ? hide.join(", ") : "(none)"}\n  perToolConfig: ${Object.keys(cfg).length ? JSON.stringify(cfg) : "(none)"}`;
    ctx.ui.notify(out, "info");
    return;
  }
  const apply = (patch: Partial<NonNullable<Settings["toolOverrides"]>>) => {
    saveSettings("project", ctx.cwd, { toolOverrides: { ...current, ...patch } });
  };
  if (action === "allow" || action === "hide" || action === "unallow" || action === "unhide") {
    const tool = parts[1];
    if (!tool) {
      ctx.ui.notify(`Usage: /glla tooloverride ${action} <tool>`, "warning");
      return;
    }
    if (action === "allow") {
      const allow = current.allow ?? [];
      apply({ allow: allow.includes(tool) ? allow : [...allow, tool], hide: (current.hide ?? []).filter((entry) => entry !== tool) });
      ctx.ui.notify(`"${tool}" is now always visible to the agent (project override saved).`, "info");
    } else if (action === "hide") {
      const hide = current.hide ?? [];
      apply({ hide: hide.includes(tool) ? hide : [...hide, tool], allow: (current.allow ?? []).filter((entry) => entry !== tool) });
      ctx.ui.notify(`"${tool}" is now always hidden from the agent (project override saved).`, "info");
    } else if (action === "unallow") {
      apply({ allow: (current.allow ?? []).filter((t) => t !== tool) });
      ctx.ui.notify(`"${tool}" visibility override removed — the session decides again.`, "info");
    } else {
      apply({ hide: (current.hide ?? []).filter((t) => t !== tool) });
      ctx.ui.notify(`"${tool}" hide override removed — the session decides again.`, "info");
    }
    return;
  }
  if (action === "set" || action === "unset") {
    const tool = parts[1];
    const kv = action === "set" ? args.trim().match(/^\S+\s+\S+\s+([\s\S]+)$/)?.[1] : parts[2];
    if (!tool || !kv) {
      ctx.ui.notify(`Usage: /glla tooloverride ${action} <tool> <key>[=<value>]`, "warning");
      return;
    }
    const cfg = { ...(current.perToolConfig ?? {}) };
    const toolCfg = { ...(cfg[tool] ?? {}) };
    if (action === "set") {
      const eq = kv.indexOf("=");
      if (eq < 0) {
        ctx.ui.notify(`set needs key=value: got "${kv}"`, "warning");
        return;
      }
      const k = kv.slice(0, eq).trim();
      if (!k) { ctx.ui.notify("A tool configuration key is required.", "warning"); return; }
      const v: unknown = parseToolOverrideValue(kv.slice(eq + 1));
      toolCfg[k] = v;
    } else {
      delete toolCfg[kv];
    }
    cfg[tool] = toolCfg;
    apply({ perToolConfig: cfg });
    ctx.ui.notify(
      action === "set"
        ? `"${tool}" setting saved: ${kv.slice(0, kv.indexOf("=")).trim()} = ${JSON.stringify(toolCfg[kv.slice(0, kv.indexOf("=")).trim()])} (project optional arguments; validated before execution).`
        : `"${tool}" setting "${kv}" removed — back to the built-in default.`,
      "info",
    );
    return;
  }
  ctx.ui.notify(`Unknown tooloverride action: ${action}. Use: list | allow | hide | unallow | unhide | set | unset.`, "warning");
}

/** Parse a tool-override value: numbers, booleans, JSON objects/arrays, else string. */
function parseToolOverrideValue(s: string): unknown {
  const trimmed = s.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(trimmed); } catch { /* fall through */ }
  }
  return trimmed;
}

/** v0.27.5: /glla reviewer | postaudit — the post-completion audit config menu
 * (project-scoped). Reads the dual-write settings (postaudit wins over the
 * legacy reviewer key).
 *
 * v0.39.53 (audit 2026-10-25, finding 2): the editor now reads AND writes the
 * canonical `postaudit` key only. It used to write back to whichever key it
 * read first — and the key it read first was the legacy `reviewer`, which
 * load-migration consolidates into `postaudit` and DELETES on every read. That
 * read was therefore always `undefined`, so every edit merged over the
 * DEFAULTS and silently discarded the options an earlier edit had saved (an
 * explicit "off" reverted to the default "on"). A legacy `reviewer` block is
 * still honoured: load-migration surfaces it as `postaudit` before we read it.
 */
async function cmdReviewerSettings(ctx: ExtensionContext): Promise<void> {
  const settings = loadSettings(ctx.cwd);
  const block = (settings.postaudit ?? settings.reviewer) as Partial<ReviewerConfig> | undefined;
  const settingsKey = "postaudit" as const;
  if (!ctx.hasUI) {
    const cfg = resolveReviewerConfig(block);
    ctx.ui.notify(`${settingsKey} (project): ${JSON.stringify(cfg, null, 2)}`, "info");
    return;
  }
  // The EFFECTIVE block (global + project), read raw: the menu renders the
  // resolved config, and a save writes the effective block back at project
  // scope with the patch applied — the same contract the toolOverrides editor
  // uses. Merging over the effective block (never over the defaults) is what
  // keeps an earlier edit alive when a later one is made.
  const loadEffective = () => loadSettings(ctx.cwd).postaudit as Partial<ReviewerConfig> | undefined;
  const load = () => resolveReviewerConfig(loadEffective());
  const save = (patch: Partial<ReviewerConfig>) => {
    if (warnIfStaleAtEntry(ctx, "postaudit settings save")) {
      throw new Error("the session handle became stale during the edit");
    }
    saveSettings("project", ctx.cwd, { postaudit: { ...loadEffective(), ...patch } as Record<string, unknown> });
  };
  for (;;) {
    const cfg = load();
    let choice: string | undefined;
    try {
      choice = await ctx.ui.select("Postaudit — post-completion follow-up enqueuer (project settings)", reviewerMenuOptions(cfg));
    } catch {
      return;
    }
    if (!choice || choice === "Done") return;
    try {
      if (choice.startsWith("Enabled")) save({ enabled: !cfg.enabled });
      else if (choice.startsWith("Mode")) {
        // v0.27.9: 4-state cycle off → on → auto → aggressive → off
        const order: Array<"off" | "on" | "auto" | "aggressive"> = ["off", "on", "auto", "aggressive"];
        const i = order.indexOf(cfg.mode as typeof order[number]);
        const next = order[(i + 1) % order.length]!;
        save({ mode: next });
      }
      else if (choice.startsWith("Fire on goal-complete")) save({ fireOn: cfg.fireOn.includes("goal-complete") ? cfg.fireOn.filter((e) => e !== "goal-complete") : [...cfg.fireOn, "goal-complete"] });
      else if (choice.startsWith("Fire on list-complete")) save({ fireOn: cfg.fireOn.includes("list-complete") ? cfg.fireOn.filter((e) => e !== "list-complete") : [...cfg.fireOn, "list-complete"] });
      else if (choice.startsWith("Cascade: audit-on-clean")) save({ cascade: cfg.cascade.includes("fire-audit-on-clean") ? cfg.cascade.filter((c) => c !== "fire-audit-on-clean") : [...cfg.cascade, "fire-audit-on-clean"] });
      else if (choice.startsWith("Max findings")) {
        const v = await ctx.ui.input("Max findings per review", "1-50");
        const n = Number(v?.trim());
        if (Number.isSafeInteger(n) && n >= 1 && n <= 50) save({ maxFindingsPerReview: n });
      } else if (choice.startsWith("Max reviews")) {
        const v = await ctx.ui.input("Max reviewer fires per day", "1-100");
        const n = Number(v?.trim());
        if (Number.isSafeInteger(n) && n >= 1 && n <= 100) save({ maxReviewsPerDay: n });
      }
    } catch (err) {
      // v0.28.11 (E7): a swallowed save failure made the user believe the
      // toggle landed. Loud now.
      ctx.ui.notify(`Postaudit setting NOT saved: ${err instanceof Error ? err.message : String(err)} — check .pi-glla/settings.json permissions.`, "warning");
    }
  }
}

/**
 * v0.25.2: /glla stats — one command, every project's rollup. Args:
 *   (none)            markdown table, all discovered projects
 *   json              machine-readable rollup (same schema as the table)
 *   premature         only projects with premature_success > 0, ratio-sorted
 *   project=<path>    limit the scan to one project
 * v0.38.74: outcomes — completion/abort/open counts, rounds-to-approval,
 *   wall-clock and tokens per completed goal, run-to-done vs supervised
 *   split. Composes with json/project.
 * v0.38.80: challenges — falsification-round counts and flip rate per
 *   project. Composes with json/project like outcomes.
 */
/** v0.38.89: leftover /glla stats args after the known tokens are stripped
 * (null when clean). A typo'd view used to render the default table
 * silently; now it names the usage instead. Pure for unit tests. */
export function unknownStatsArg(args: string): string | null {
  const rest = args
    .replace(/\bjson\b/g, "")
    .replace(/\bpremature\b/g, "")
    .replace(/\boutcomes\b/g, "")
    .replace(/\bchallenges\b/g, "")
    .replace(/\breliability\b/g, "")
    .replace(/project=\S+/g, "")
    .trim();
  return rest === "" ? null : rest.slice(0, 60);
}

function cmdStats(args: string, ctx: ExtensionContext): void {
  const asJson = /\bjson\b/.test(args);
  const prematureOnly = /\bpremature\b/.test(args);
  const outcomes = /\boutcomes\b/.test(args);
  const challenges = /\bchallenges\b/.test(args);
  const reliability = /\breliability\b/.test(args);
  const projectMatch = args.match(/project=(\S+)/);
  // v0.38.89: unknown args teach the usage instead of silently rendering
  // the default view. The JSON path stays total (machine readers).
  const unknown = asJson ? null : unknownStatsArg(args);
  if (unknown) {
    ctx.ui.notify(`Unknown /glla stats argument "${unknown}". Use: outcomes | challenges | reliability | premature | json | project=<path>.`, "warning");
    return;
  }
  let rollups: ProjectRollup[] = [];
  if (projectMatch) {
    const p = projectMatch[1]!.replace(/^~/, os.homedir());
    const r = rollupProject(p);
    if (!r) {
      ctx.ui.notify(`/glla stats: no .pi-glla/active.jsonl under ${p}`, "warning");
      return;
    }
    rollups = [r];
  } else {
    const projects = discoverGllaProjects({ cwd: ctx.cwd });
    for (const p of projects) {
      const r = rollupProject(p);
      if (r) rollups.push(r);
    }
    if (rollups.length === 0) {
      ctx.ui.notify("/glla stats: no projects with .pi-glla/active.jsonl found on this rig.", "info");
      return;
    }
  }
  if (prematureOnly) rollups = filterPremature(rollups);
  const view = reliability ? "reliability" : challenges ? "challenges" : outcomes ? "outcomes" : "";
  const out = reliability
    ? (asJson ? formatReliabilityJson(rollups) : formatReliabilityTable(rollups))
    : challenges
    ? (asJson ? formatChallengesJson(rollups) : formatChallengesTable(rollups))
    : outcomes
      ? (asJson ? formatOutcomesJson(rollups) : formatOutcomesTable(rollups))
      : (asJson ? formatRollupJson(rollups) : formatRollupTable(rollups));
  ctx.ui.notify(`/glla stats${view ? ` ${view}` : ""} — ${rollups.length} project(s)${prematureOnly ? " (premature filter)" : ""}\n${out}`, "info");
}

/**
 * v0.25.4: /glla audits [N|full] — browse the durable per-project audit
 * log (.pi-glla/audits.jsonl). Default: last 10 verdicts, one line each.
 * "full" prints the latest report in full.
 */
/**
 * v0.28.28: /glla log [N] — human-readable tail of the event ledger (the
 * forensic trail: who created/resumed/paused goals, from where). Skips the
 * high-frequency noise entries (state snapshots, re-arm internals) unless
 * "all" is passed. N defaults to 15.
 */
const LOG_NOISE = new Set(["state", "send_rearm_start", "heartbeat_suppressed_tick"]);
function cmdLog(args: string, ctx: ExtensionContext): void {
  const all = /\ball\b/.test(args);
  const nMatch = args.match(/\b(\d+)\b/);
  const n = Math.min(Math.max(parseInt(nMatch?.[1] ?? "15", 10) || 15, 1), 100);
  let entries: Array<{ type: string; at?: string; value?: any }> = [];
  try {
    entries = readLedgerTail(ctx.cwd, n, (entry) => all || !LOG_NOISE.has(entry.type));
  } catch {
    ctx.ui.notify("No ledger yet — .pi-glla/active.jsonl doesn't exist.", "info");
    return;
  }
  const tail = entries;
  if (tail.length === 0) {
    ctx.ui.notify("Ledger is empty (no non-noise events yet).", "info");
    return;
  }
  const lines = tail.map((e) => {
    const t = (e.at ?? "").slice(11, 19);
    const v = e.value ?? {};
    const detail = Object.entries(v)
      .filter(([k]) => k !== "goalId" && k !== "report")
      .map(([k, val]) => `${k}=${typeof val === "string" ? val.slice(0, 60) : JSON.stringify(val)?.slice(0, 60)}`)
      .join(" ");
    return `${t}  ${e.type}${detail ? `  ${detail}` : ""}`;
  });
  ctx.ui.notify(`Ledger tail (last ${tail.length}${all ? "" : " non-noise"} events — /glla log <N> for more, /glla log all to include noise):\n${lines.join("\n")}`, "info");
}

/** Unscoped-but-goal-salient ledger types (v0.38.85): older writers omit
 * goalId, so the timeline claims them when they fall inside the goal's
 * lifetime (at >= createdAt). Entries carrying a goalId always match
 * by id, never by this set. */
const TIMELINE_UNSCOPED_TYPES = new Set([
  "goal_paused",
  "goal_resumed",
  "goal_tweaked",
  "audit_objections_todo",
  "decision_budget_auto_default",
  "provider_retry_audit_verdict",
]);

function timelineBelongsToGoal(e: LedgerRecord, goalId: string, createdAt: string): boolean {
  const v = (e.value ?? {}) as Record<string, unknown>;
  if (typeof v.goalId === "string") return v.goalId === goalId;
  if (!TIMELINE_UNSCOPED_TYPES.has(e.type)) return false;
  return typeof e.at === "string" && e.at >= createdAt;
}

function timelineShort(v: unknown, n: number): string {
  return typeof v === "string" ? v.slice(0, n) : "";
}

function timelineHumanize(e: LedgerRecord): string {
  const v = (e.value ?? {}) as Record<string, unknown>;
  switch (e.type) {
    case "goal_created":
      return `created${v.via ? ` (via ${timelineShort(v.via, 40)})` : ""}`;
    case "run_to_done_consented":
      return `run-to-done consented${v.via ? ` (${timelineShort(v.via, 40)})` : ""}`;
    case "full_audit_consented":
      return `full-audit consented${v.via ? ` (${timelineShort(v.via, 40)})` : ""}`;
    case "goal_paused":
      return `paused: ${timelineShort(v.reason, 100) || "no reason recorded"}`;
    case "goal_resumed":
      return `resumed${v.via ? ` (via ${timelineShort(v.via, 40)})` : ""}`;
    case "goal_tweaked":
      return `tweaked${v.via ? ` (via ${timelineShort(v.via, 40)})` : ""}`;
    case "audit_tier_decided": {
      const reasons = Array.isArray(v.reasons) ? v.reasons.filter((r): r is string => typeof r === "string").join("; ") : "";
      return `audit tier: ${timelineShort(v.tier, 10) || "?"}${v.spotCheck === true ? " (spot-check)" : ""}${reasons ? ` — ${reasons.slice(0, 100)}` : ""}`;
    }
    case "audit_shield_blocked": {
      const n = Array.isArray(v.missing) ? v.missing.length : 0;
      return `shield blocked approval (${n} item${n === 1 ? "" : "s"} uncited)`;
    }
    case "audit_objections_todo": {
      const n = Array.isArray(v.pendingTasks) ? v.pendingTasks.length : 0;
      return `objections → TODOs${n ? `: ${n}` : ""}`;
    }
    case "decision_budget_auto_default":
      return `decision auto-defaulted${v.chosen ? `: ${timelineShort(v.chosen, 60)}` : ""}`;
    case "manual_audit_requested":
      return `manual audit requested (/goal verify)`;
    case "provider_retry_audit_verdict":
      return `provider-retry verdict${v.verdict ? `: ${timelineShort(v.verdict, 40)}` : ""}`;
    case "goal_impossible_terminalized":
      return `declared impossible${v.reason ? `: ${timelineShort(v.reason, 80)}` : ""}`;
    case "goal_archived":
      return `archived: ${timelineShort(v.status, 20) || "?"}`;
    default: {
      const detail = Object.entries(v)
        .filter(([k]) => k !== "goalId" && k !== "report")
        .map(([k, val]) => `${k}=${typeof val === "string" ? val.slice(0, 60) : JSON.stringify(val)?.slice(0, 60)}`)
        .join(" ");
      return detail ? `${e.type}  ${detail}` : e.type;
    }
  }
}

function timelineVerdictLine(v: AuditVerdict, n: number): string {
  const extras: string[] = [];
  if (v.auditTier) extras.push(v.auditTier);
  if (v.spotCheck === true) extras.push("spot-check");
  if (v.challenge) extras.push(v.challenge);
  if (v.model) extras.push(String(v.model).split("/").pop() ?? String(v.model));
  return `audit #${n}: ${auditVerdictLabel(v)}${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
}

function timelineNextAction(
  goal: Pick<Goal, "status" | "pauseKind" | "pauseReason" | "pauseResumeAt" | "pendingCompletion" | "auditHistory">,
  nowMs: number,
): string {
  if (goal.status === "paused" && goal.pauseKind === "decision") return "Next: answer the pending decision (/goal decide).";
  if (goal.status === "paused" && goal.pauseResumeAt && Date.parse(goal.pauseResumeAt) > nowMs) {
    return `Next: auto-resumes at ${goal.pauseResumeAt.slice(11, 19)} — or /goal resume now.`;
  }
  if (goal.status === "paused") return `Next: /goal resume to continue${goal.pauseReason ? ` (${goal.pauseReason.slice(0, 80)})` : ""}.`;
  if (goal.status === "auditing") return "Next: audit in flight — wait for the verdict.";
  if (goal.pendingCompletion) return "Next: claim submitted — the audit is starting.";
  // v0.38.104: count live objections through `liveDisapproval`'s migrate-on-read
  // backfill, not a raw filter. A raw `superseded !== true` test treats every
  // pre-v0.38.21 round as live, so a goal settled by a later approval still
  // displayed "address N open objections" while the runtime — which reads
  // through the backfill — considered the set empty. The display was telling
  // the user to re-submit work the loop had already accepted.
  const liveObjections = countLiveDisapprovals(goal.auditHistory ?? []);
  if (liveObjections > 0) return `Next: address ${liveObjections} open objection${liveObjections === 1 ? "" : "s"}, then re-submit.`;
  if (goal.status === "complete") return "Next: nothing — complete.";
  if (goal.status === "aborted") return "Next: nothing — aborted.";
  return "Next: working toward the contract.";
}

export interface GoalTimelineInput {
  goal: Pick<Goal, "id" | "objective" | "status" | "createdAt" | "pauseKind" | "pauseReason" | "pauseResumeAt" | "pendingCompletion" | "auditHistory">;
  entries: LedgerRecord[];
  nowMs: number;
  limit?: number;
}

/** /goal timeline renderer (v0.38.85): goal-scoped ledger events merged
 * with auditHistory verdicts in time order, key types humanized,
 * unknown types compact (never hidden), footer names the next action. */
export function formatGoalTimeline(input: GoalTimelineInput): string {
  const { goal, entries, nowMs } = input;
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const createdAt = goal.createdAt ?? "";
  const rows: Array<{ at: string; text: string }> = [];
  for (const e of entries) {
    if (LOG_NOISE.has(e.type)) continue;
    if (!timelineBelongsToGoal(e, goal.id, createdAt)) continue;
    rows.push({ at: typeof e.at === "string" ? e.at : "", text: timelineHumanize(e) });
  }
  (goal.auditHistory ?? []).forEach((v, i) => {
    rows.push({ at: v.at ?? "", text: timelineVerdictLine(v, i + 1) });
  });
  rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const total = rows.length;
  const shown = rows.slice(-limit);
  const stamp = (at: string): string => (at.length >= 16 ? `${at.slice(0, 10)} ${at.slice(11, 16)}` : at || "?");
  const lines = shown.map((r) => `${stamp(r.at)}  ${r.text}`);
  const head = `Timeline: ${goal.objective.slice(0, 100)} (${goal.status})` +
    (total > shown.length ? ` — showing last ${shown.length} of ${total}` : "");
  return [head, ...lines, timelineNextAction(goal, nowMs)].join("\n");
}

/** unreleased (GitHub #62): the saved-record summary used by every "nothing is
 * live" reply. Best-effort and silent on failure — a projection scan must
 * never turn a status answer into an error. */
function savedRecordsNote(cwd: string): string | undefined {
  try {
    const records = collectSavedGoalRecords(cwd);
    return savedRecordsOneLiner(records, { goalPresent: !!state.goal, goal: state.goal ?? null });
  } catch {
    return undefined;
  }
}

/** unreleased (GitHub #62): `/goal recover [id]` — read-only reconciliation of
 * LIVE durable state against the markdown projections left on disk, plus a
 * round-trip-checked restore-as-new recipe.
 *
 * Why a command and not an automatic heal: the field case was a leftover
 * `goals/<id>.md` still reading `Status: active` while the ledger's latest
 * snapshot said `goal: null`. Reading the file alone said a goal was running;
 * `resume_goal` correctly refused. Nothing named WHICH record was resumable,
 * which was a stale projection and which was history, so recovery started with
 * manual ledger inspection. This surface answers that and mutates nothing —
 * a projection is cleanup debt, not work, and rewriting it here would hide the
 * drift instead of reporting it. */
function cmdRecover(args: string, ctx: ExtensionContext): void {
  if (stateRootPending()) {
    ctx.ui.notify("Recovery inventory unavailable — the selected state root is not resolved yet, so no durable record was read. Reload the host session and retry.", "warning");
    return;
  }
  const idFilter = args.trim().split(/\s+/).filter(Boolean)[0];
  let records: ReturnType<typeof collectSavedGoalRecords> = [];
  try {
    records = collectSavedGoalRecords(ctx.cwd);
  } catch (err) {
    ctx.ui.notify(`Recovery inventory could not read the saved records: ${(err as Error).message.slice(0, 160)}. Repair .pi-glla storage and retry.`, "warning");
    return;
  }
  const matching = idFilter
    ? records.filter((record) => record.id === idFilter || record.id.includes(idFilter))
    : records;
  if (idFilter && matching.length === 0) {
    ctx.ui.notify(`No saved record matching "${idFilter}". /goal recover with no filter lists every saved record.`, "info");
    return;
  }
  const liveQueue = listQueue();
  const diskQueue = readQueueFromDisk(ctx.cwd);
  const orphanQueue = diskQueue.filter((item) => !liveQueue.some((queued) => queued.id === item.id));
  const live = {
    goalPresent: !!state.goal,
    goal: state.goal ? { id: state.goal.id, status: state.goal.status, policy: state.goal.policy } : null,
    listCount: liveQueue.length,
    loop: state.loop ? { active: state.loop.active, target: state.loop.target, iteration: state.loop.iteration } : null,
  };
  const text = formatRecoveryInventory({ live, records: matching, orphanQueue });
  appendLedger(ctx.cwd, "goal_recovery_inventory", {
    // Read-only facts, journaled so a later report can prove what was shown.
    goalId: state.goal?.id,
    saved: matching.length,
    ...(idFilter ? { filter: idFilter } : {}),
    stale: matching.filter((record) => classifySavedRecord(record, live) === "stale-projection").length,
    historical: matching.filter((record) => classifySavedRecord(record, live) === "historical").length,
    // Recipes are only emitted for round-trip-clean records.
    recipes: matching.filter((record) => buildRestoreRecipe(record)?.roundTrip.ok === true).length,
    orphanQueue: orphanQueue.length,
  });
  ctx.ui.notify(text, "info");
}

/** v0.38.85: /goal timeline [N] — the goal's own trail plus the single
 * next action. Read-only: works on a stale handle like /glla log. */
function cmdTimeline(args: string, ctx: ExtensionContext): void {
  const goal = state.goal;
  if (!goal) {
    ctx.ui.notify("No active goal — /goal timeline needs a goal to narrate.", "info");
    return;
  }
  const nMatch = args.match(/\b(\d+)\b/);
  const n = Math.min(Math.max(parseInt(nMatch?.[1] ?? "20", 10) || 20, 1), 100);
  let entries: LedgerRecord[] = [];
  try {
    entries = readLedgerTail(ctx.cwd, 500, (e) => !LOG_NOISE.has(e.type) && timelineBelongsToGoal(e, goal.id, goal.createdAt ?? ""));
  } catch {
    ctx.ui.notify("No ledger yet — .pi-glla/active.jsonl doesn't exist.", "info");
    return;
  }
  ctx.ui.notify(formatGoalTimeline({ goal, entries, nowMs: Date.now(), limit: n }), "info");
}

/** v0.34.57: /glla switchlog [N] — the model-switch trail (model_switch +
 * forbidden_model_switch ledger events). Read-only: works on a stale
 * handle, like the other /glla read-only actions. */
function cmdSwitchlog(args: string, ctx: ExtensionContext): void {
  const nMatch = args.match(/\b(\d+)\b/);
  const n = Math.min(Math.max(parseInt(nMatch?.[1] ?? "15", 10) || 15, 1), 100);
  let entries: Array<{ type: string; at?: string; value?: any }> = [];
  try {
    entries = readLedgerTail(ctx.cwd, n, (entry) => entry.type === "model_switch" || entry.type === "forbidden_model_switch");
  } catch {
    ctx.ui.notify("No ledger yet — .pi-glla/active.jsonl doesn't exist.", "info");
    return;
  }
  const tail = entries;
  if (tail.length === 0) {
    ctx.ui.notify("No model switches recorded yet — /glla switchlog shows the model_switch / forbidden_model_switch trail.", "info");
    return;
  }
  const lines = tail.map((e) => {
    const t = (e.at ?? "").slice(11, 19);
    const v = e.value ?? {};
    const arrow = `${v.from ?? "(unknown)"} → ${v.to ?? "(unknown)"}`;
    const tag = e.type === "forbidden_model_switch" ? "FORBIDDEN" : "switch";
    const outcome = v.blocked === true ? " (BLOCKED)" : v.blocked === false ? " (violation)" : "";
    const reason = v.reason ? ` [${v.reason}]` : "";
    return `${t}  ${tag}  ${arrow}${outcome}${reason}`;
  });
  ctx.ui.notify(`Model-switch trail (last ${tail.length} — /glla switchlog <N> for more):\n${lines.join("\n")}`, "info");
}

/**
 * v0.28.31 (renamed v0.28.33): /glla wipe — ONE confirmed command that leaves a project with
 * zero live glla state. User directive: "make sure we only have one goal or
 * loop or list at a time — many of my older projects have leftovers" (the
 * fleet scan found queued lists up to 56 deep, held loops at iter 50, and
 * paused goals across ~10 projects). The goal is archived HONESTLY (aborted
 * — lands in goals/ + the archive, reviewer's abort-suppression applies),
 * the list is cleared, the loop record is wiped after a graceful stop.
 * History stays in .pi-glla; only the live state goes.
 */
async function cmdGllaWipe(ctx: ExtensionContext, entryChecked = false): Promise<void> {
  if (!entryChecked && warnIfStaleAtEntry(ctx, "/glla wipe")) return;
  if (stateRootPending()) {
    ctx.ui.notify("Wipe deferred — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
    return;
  }
  const g = state.goal;
  const live = g && (g.status === "active" || g.status === "paused" || g.status === "auditing");
  const memoryQueue = listQueue();
  const diskQueue = readQueueFromDisk(ctx.cwd);
  const sidecarCount = queueItemSidecarCount(ctx.cwd);
  const orphanQueue = diskQueue.filter((item) => !memoryQueue.some((queued) => queued.id === item.id));
  const n = Math.max(memoryQueue.length, sidecarCount, memoryQueue.length + orphanQueue.length);
  const loop = state.loop;
  const hasRecovery = !!state.mainModelRecovery || mainModelRecoveryTimerActive();
  const dispatchSidecarPresent = continuationDispatchPending() || dispatchRecordExists(ctx.cwd);
  if (!g && n === 0 && !loop && !hasRecovery && !dispatchSidecarPresent) {
    ctx.ui.notify("glla state is already clean — no goal, no list, no loop, no recovery.", "info");
    return;
  }
  const parts: string[] = [];
  if (live) parts.push(`goal archived as aborted: ${displaySlice(g!.objective, 70)}`);
  else if (g) parts.push(`terminal goal record cleared (${g.status})`);
  if (n > 0) parts.push(`list cleared (${n} item${n === 1 ? "" : "s"})`);
  if (loop) parts.push(`loop ${loop.active ? "stopped" : "cleared"} (iter ${loop.iteration}${loop.bestValue !== null && loop.bestValue !== undefined ? `, best ${loop.bestValue}` : ""})`);
  if (hasRecovery) parts.push("main-model recovery cleared");
  if (dispatchSidecarPresent) parts.push("pending continuation dispatch cleared");
  if (!ctx.hasUI) {
    ctx.ui.notify("Wipe requires an interactive Confirm dialog; no state was changed.", "warning");
    return;
  }
  try {
    const ok = await ctx.ui.confirm("Wipe glla state?", `${parts.map((p) => `  ${p}`).join("\n")}\n\nHistory stays in .pi-glla (archive + ledger); the live state is wiped.`);
    if (!ok) {
      ctx.ui.notify("Wipe cancelled.", "info");
      return;
    }
  } catch {
    ctx.ui.notify("Wipe cancelled.", "info");
    return;
  }
  if (warnIfStaleAtEntry(ctx, "/glla wipe confirmation")) return;
  // v0.39.61 (note.md: "/glla wipe is slow"): the note recorded a freeze that
  // resolved on its own, and this goal measured every candidate cost in this
  // path (readState, queue scan, ownership recheck, archive render/write) — all
  // sub-millisecond to a few ms at the real 4.1MB journal. No reproducible
  // latency exists to fix, so rather than invent a fix for an unproven cause,
  // record the real duration durably: the next report of slowness will carry a
  // number instead of a guess, and a genuine regression becomes visible.
  const wipeStartedAt = Date.now();
  appendLedger(ctx.cwd, "glla_wipe", {
    goalId: live ? g!.id : undefined,
    listCleared: n,
    loop: loop ? { iteration: loop.iteration, active: loop.active } : undefined,
    recovery: hasRecovery,
    dispatchSidecar: dispatchSidecarPresent,
  });
  // Paired completion row: the durable measurement of the wipe's own work.
  const recordWipeDuration = () => appendLedger(ctx.cwd, "glla_wipe_timing", {
    durationMs: Date.now() - wipeStartedAt,
    goalArchived: !!live,
    listCleared: n,
    dispatchCleared,
  });
  const abortAfterWipe = !!live;
  const loopWipeSummary = loop
    ? buildLoopCompletionSummary({
      target: loop.target,
      stopReason: "user wipe (/glla wipe)",
      iteration: loop.iteration,
      bestValue: loop.bestValue,
      historyLength: loop.history?.length ?? 0,
    })
    : undefined;
  const loopWipeRecap = loopWipeSummary ? compactCompletionSummary(loopWipeSummary) : undefined;
  const goalWipeRecap = live
    ? compactTerminalCompletionSummary({
      goal: g!,
      status: "aborted",
      stopReason: "user wipe (/glla wipe)",
      archivePath: path.relative(ctx.cwd, archivedGoalPath(ctx.cwd, g!.id)) || archivedGoalPath(ctx.cwd, g!.id),
    })
    : undefined;
  if (live) {
    // Do not abort here: wipe still has to clear queue sidecars and loop
    // state. The old early abort made a second /glla wipe appear necessary.
    if (!archiveCurrentGoal(ctx, "aborted", "user wipe (/glla wipe)")) return;
  }
  // A successful goal archive is already committed. Never roll it back
  // when a later queue or loop cleanup fails.
  const previous = { ...state };
  const rollback = n > 0 ? queueRollback(ctx) : () => {};
  if (!rollback) return;
  const clearedSidecars = n > 0 ? clearQueueItemFiles(ctx.cwd) : { removed: 0, failed: [] };
  if (clearedSidecars.failed.length) {
    rollback();
    appendLedger(ctx.cwd, "glla_wipe_queue_cleanup_failed", { count: clearedSidecars.failed.length });
    ctx.ui.notify("Wipe incomplete — queue cleanup failed. Check storage and retry.", "warning");
    return;
  }
  replaceState({ ...state, goal: null, lastOutcome: undefined, mainModelRecovery: undefined, list: [] });
  if (loop) replaceState({ ...state, loop: undefined });
  if (!saveCommand(ctx, previous, "/glla wipe", rollback)) return;
  if (n > 0) appendLedger(ctx.cwd, "list_cleared", { via: "glla_wipe", count: n, sidecars: clearedSidecars.removed });
  clearMainModelRecoveryTimer();
  flags.mainModelAbortForRecovery = false;
  flags.mainModelSwitchInFlight = false;
  const dispatchCleared = resetContinuationDispatchState(ctx.cwd);
  const failedCleanup: string[] = dispatchSidecarPresent && !dispatchCleared ? ["continuation dispatch"] : [];
  if (loop) {
    clearLoopTimer();
    const wipeGeneration = flags.sessionGeneration;
    await finishLoopGit(ctx, loop);
    const afterFinish = freshCtxForGeneration(wipeGeneration);
    if (!afterFinish) return;
    ctx = afterFinish;
    if (loopWipeRecap) {
      appendLedger(ctx.cwd, "loop_completion_summary", {
        iteration: loop.iteration,
        best: loop.bestValue,
        reason: "user wipe (/glla wipe)",
        summary: loopWipeSummary,
        recap: loopWipeRecap,
        source: "durable-loop-wipe",
      });
    }
    appendLedger(ctx.cwd, "loop_stopped", { reason: "user wipe (/glla wipe)", iterations: loop.iteration, best: loop.bestValue, recap: loopWipeRecap });
  }
  const failedCleanupCount = failedCleanup.length;
  if (failedCleanupCount > 0) {
    const failedLabels = failedCleanup.join(", ");
    ctx.ui.notify(`Wipe could not remove ${failedCleanupCount} live artifact(s) (${failedLabels}); the clean slate is incomplete.`, "warning");
  }
  recordWipeDuration();
  ctx.ui.notify(`glla wipe done: ${parts.join(" · ")}.${goalWipeRecap ? `\nGoal recap: ${goalWipeRecap}` : ""}${loopWipeRecap ? `\nLoop recap: ${loopWipeRecap}` : ""} ${failedCleanupCount > 0 ? "Partial clean slate — fix disk access and retry." : "Clean slate."}`, "info");
  notifyExternal(ctx, failedCleanupCount > 0
    ? `glla wipe incomplete — live cleanup needs attention.${goalWipeRecap ? ` Goal recap: ${goalWipeRecap}` : ""}${loopWipeRecap ? ` Loop recap: ${loopWipeRecap}` : ""}`
    : `glla state wiped by user — clean slate.${goalWipeRecap ? ` Goal recap: ${goalWipeRecap}` : ""}${loopWipeRecap ? ` Loop recap: ${loopWipeRecap}` : ""}`);
  if (abortAfterWipe) ctx.abort();
}

/**
 * v0.28.32: /glla resume — resume WHATEVER is resumable, without the user
 * needing to know whether they're supervising a goal, a list item, or a
 * held loop. Safe because one-active-thing is enforced (v0.28.14+): at
 * most one thing can be ACTIVE, so the only ambiguity is paused-goal +
 * held-loop coexisting (nothing running, two resumables — e.g. polis
 * today) → the v0.28.23 decision-picker pattern. Verbs whose semantics
 * genuinely differ per type (tweak/finish/next/decide/refine) stay typed.
 */
/**
 * v0.35.15: `/glla pause` — freeze the SUPERVISOR, not the work.
 *
 * Broad by design (user-confirmed 2026-08-21): every automatic side-effect
 * stops — heartbeat re-arms/stale probes/zombie cleanup, recovery probes,
 * auto-resume, auto-continuation dispatch, loop ticks, and the proactive
 * auditor quiet-phase notification. The active goal/list item/loop state is
 * untouched and any detached worker keeps running; only the automatic
 * machinery around it freezes. Manual user commands still work. Persisted
 * via `supervisorPausedAt`, so a session restart cannot silently re-arm
 * machinery the user explicitly stopped. Pausing while a recovery claim is
 * parked keeps the claim durable on disk — nothing is discarded.
 */
async function cmdGllaPause(ctx: ExtensionContext): Promise<void> {
  if (warnIfStaleAtEntry(ctx, "/glla pause")) return;
  const previous = { ...state };
  const already = typeof state.supervisorPausedAt === "number";
  const pausedAtMs = Date.now();
  replaceState({ ...state, supervisorPausedAt: pausedAtMs });
  if (!saveCommand(ctx, previous, "/glla pause")) return;
  releaseInitialSessionLoadBarrier();
  appendLedger(ctx.cwd, "supervisor_pause", already ? { repeat: true } : {});
  // An armed continuation/recovery timer may already be scheduled; every
  // dispatch point checks supervisorPaused() so stale timers become no-ops.
  ctx.ui.notify(already
    ? "Supervisor is already paused — all automatic machinery stays frozen (active work untouched). /glla resume to unfreeze."
    : "Supervisor PAUSED — heartbeat re-arms, recovery probes, auto-resume, continuation dispatch, loop ticks, and auditor quiet notifies are frozen. The active goal/list item/loop and detached workers keep running. /glla resume to unfreeze.",
    "warning");
}

async function cmdGllaResume(ctx: ExtensionContext): Promise<void> {
  // v0.29.12: a zombie instance (handle dead after session replacement)
  // used to answer "Nothing to resume" — the resume path must name the
  // real recovery (/reload rebuilds extensions in place), not mislead.
  if (warnIfStaleAtEntry(ctx, "/glla resume")) return;
  // v0.35.15: clearing a supervisor pause is resume's first job — the flag
  // outlives sessions, so an explicit /glla resume must always unfreeze the
  // machinery even when there is nothing else to resume afterwards.
  let clearedSupervisorPause = false;
  if (typeof state.supervisorPausedAt === "number") {
    const previous = { ...state };
    const frozenMs = Date.now() - state.supervisorPausedAt;
    delete (state as { supervisorPausedAt?: number }).supervisorPausedAt;
    if (!saveCommand(ctx, previous, "/glla resume")) return;
    clearedSupervisorPause = true;
    appendLedger(ctx.cwd, "supervisor_resume", { frozenMs });
    ctx.ui.notify(`Supervisor RESUMED after ${fmtElapsed(frozenMs)} — heartbeat re-arms, recovery probes, auto-resume, continuation dispatch, and auditor quiet notifies are live again.`, "info");
  }
  // /glla resume is the broad resume surface and therefore carries the same
  // consent semantics as /goal resume or /list resume.
  releaseAuditorSurfaceForGoal(state.goal?.id, ctx.sessionManager);
  releaseInitialSessionLoadBarrier();
  // v0.38.96 (field 2026-09-23, dracon-utilities): /glla resume carries the
  // same consent semantics as /goal resume, so it must release the cold-load
  // hold too — otherwise manuallyResumeMainModelRecovery consumes the manual
  // hold and its probe dies silently on the supervisorPaused gate (which
  // includes loadHoldAt): no probe, no timer, goal still parked.
  releaseLoadHoldDurably(state, ctx, "glla-resume");
  if (manuallyResumeMainModelRecovery(ctx)) return;
  if (state.mainModelRecovery?.retryAt || state.mainModelRecovery?.pendingModelSwitch) {
    clearMainModelRecoveryTimer();
    flags.continuationDispatchStoodDown = false;
    ctx.ui.notify("Retrying the saved main-model recovery now — one provider probe, then the configured fallback models if needed.", "info");
    void probeMainModelRecovery(ctx);
    return;
  }
  // v0.39.35 (field 2026-10-15, junk-runner): same stranded recovery as
  // the /loop resume entry — saved loop-kind work, no timer, no manual
  // flag, supervised target reduced to a parked loop (goal terminal or
  // absent). Without this, /glla resume fell through to "Nothing to
  // resume" while the widget promised a retry. Paused/active/auditing
  // goals keep their existing resume paths below.
  if (state.mainModelRecovery?.kind === "loop"
    && ((state.mainModelRecovery.attempts ?? 0) > 0 || !!state.mainModelRecovery.firstFailureAt)
    && state.loop && (!state.goal || ["complete", "aborted"].includes(state.goal.status))) {
    clearMainModelRecoveryTimer();
    flags.continuationDispatchStoodDown = false;
    ctx.ui.notify("Retrying the saved main-model recovery now — one provider probe, then the configured fallback models if needed.", "info");
    void probeMainModelRecovery(ctx);
    return;
  }
  const g = state.goal;
  const goalResumable = g && g.status === "paused";
  const loopResumable = isHeldLoopResumable(state.loop);
  if (goalResumable && loopResumable) {
    if (ctx.hasUI) {
      try {
        const loopLabel = `Resume the held loop (iter ${state.loop!.iteration}, best ${state.loop!.bestValue ?? "n/a"}): ${displaySlice(state.loop!.target, 80)}`;
        const pick = await ctx.ui.select("Two things can resume — which one?", [
          `Resume the ${g!.policy === "list" ? "list item" : "goal"}: ${displaySlice(g!.objective, 80)}`, 
          loopLabel,
        ]);
        if (pick === undefined) {
          ctx.ui.notify("Resume cancelled.", "info");
          return;
        }
        if (pick === loopLabel) {
          await cmdLoop("resume", ctx);
          return;
        }
        await cmdResume(ctx);
        return;
      } catch {
        // picker failed — fall through to goal-first
      }
    }
    await cmdResume(ctx);
    return;
  }
  if (goalResumable) {
    await cmdResume(ctx);
    return;
  }
  if (loopResumable) {
    await cmdLoop("resume", ctx);
    return;
  }
  // v0.34.3: an ACTIVE-but-idle goal is exactly what the user means by
  // "resume" (hellhunter 2026-08-01: widget said "list item · active", the
  // agent sat idle after a prose-only turn — the continuation that should
  // drive the new head never landed — and /glla resume shrugged "Nothing to
  // resume"). Re-kick the continuation instead of shrugging.
  if (g && g.status === "active") {
    if (g.backgroundWait) { await cmdResume(ctx); return; }
    appendLedger(ctx.cwd, "resume_rekick", { goalId: g.id, policy: g.policy });
    // v0.34.7: the re-kick fulfills the stale-handle marker's promise too
    // (junk-runner/polis/neonbreak 2026-08-01: actively working with the
    // ⚠ interrupted banner still screaming — the v0.34.2 clear only lived
    // in the paused-resume path; the staleness entry-guard above already
    // filtered out a stale session reaching this branch).
    if (g.interruptedAt) updateGoal({ interruptedAt: undefined, interruptedReason: undefined }, ctx);
    ctx.ui.notify(
      `The ${g.policy === "list" ? "list item" : "goal"} is ACTIVE but idle — re-firing its continuation: ${displaySlice(g.objective, 70)}`,
      "info",
    );
    scheduleContinuation(ctx, true);
    return;
  }
  if (g && g.status === "auditing") {
    if (!g.pendingCompletion) {
      ctx.ui.notify("A detached completion auditor is in flight — wait for its verdict (the status line shows auditor running). /glla cancel discards the pending claim.", "info");
      return;
    }
    if (flags.completionAuditInFlight) {
      ctx.ui.notify("The detached completion auditor is already running — wait for its verdict or /glla cancel to discard the pending claim.", "info");
      return;
    }
    // v0.38.99: an approved-but-unarchived claim is a blocked SETTLEMENT, not
    // an unfinished audit (/goal resume and the resume re-kick). Promising "no
    // new audit is needed" and then launching a second auditor was exactly the
    // dishonesty the pause text was written to avoid.
    if (resumeStoredCompletionOrSettlement(ctx, "manual") !== "not-applicable") {
      flags.completionAuditRecoveryArmed = true;
      return;
    }
    markCompletionAuditRecoveryPending(ctx, "manual-resume");
    flags.completionAuditRecoveryArmed = true;
    ctx.ui.notify("Resuming the stored completion claim — starting a detached auditor (no agent turn needed).", "info");
    void retryStoredCompletionAudit("manual");
    return;
  }
  if (state.loop?.active) {
    appendLedger(ctx.cwd, "resume_rekick", { loop: true, iteration: state.loop.iteration });
    if (flags.continuationDispatchStoodDown) releaseContinuationDispatchStandDown();
    ctx.ui.notify(`The loop is ACTIVE — re-firing its tick (iteration ${state.loop.iteration}). If it wedges again, /loop status for the diagnostics.`, "info");
    scheduleLoopTick(ctx);
    return;
  }
  // A waiting queue is resumable work even when its previous goal has already
  // archived. `/glla resume` is explicit consent for this handoff, so it must
  // start the head instead of reporting "Nothing to resume". Normal list
  // completion still advances automatically; this branch covers a waiting
  // queue left by a legacy run, a completed standalone goal, or a cold load.
  // Hydrate sidecars too: a prior process may have published queue work after
  // the last state snapshot, and `/glla resume` must not mistake that durable
  // queue for an empty one.
  if (hydrateListQueueFromDisk(ctx) < 0) return;
  const waitingListCount = listQueue().length;
  if (waitingListCount > 0) {
    appendLedger(ctx.cwd, "list_queue_resume", { waiting: waitingListCount, via: "glla-resume" });
    ctx.ui.notify(`Resuming the waiting list — starting its next item (${waitingListCount} waiting).`, "info");
    if (activateNextListItem(ctx)) return;
    ctx.ui.notify("The waiting list remains queued because its head could not be activated. Use /list show for the reason.", "warning");
    return;
  }
  if (clearedSupervisorPause) {
    // The pause was the only thing being resumed — do not follow it with a
    // misleading "Nothing to resume".
    return;
  }
  if (state.mainModelRecovery && !state.goal && !state.loop) {
    // Shared predicate with the settlement boundary (goal-recovery.ts) so the
    // two cannot drift apart.
    if (!clearStaleMainModelRecovery(ctx, "glla-resume")) {
      ctx.ui.notify("No GLLA objective to resume; the stale recovery marker could not be cleared. Send a normal message to retry this chat.", "warning");
      return;
    }
    ctx.ui.notify("No GLLA objective is paused. Cleared the old recovery marker, not the chat history. Send 'continue' to retry your ordinary chat; /goal, /list or /loop starts tracked work.", "info");
    return;
  }
  ctx.ui.notify("Nothing to resume — no paused goal/list-item, no held loop, or waiting list. Send 'continue' for ordinary chat; /goal, /list, or /loop starts tracked work.", "info");
}

/**
 * v0.34.119: /glla cancel means cancel the active OBJECTIVE, not merely
 * whichever one live artifact happens to win a type-blind dispatch. For a
 * list objective that means the active list item plus every waiting item
 * (the same durable semantics as /list cancel). A standalone goal still
 * archives only itself; a loop with no goal is stopped separately.
 *
 * `/list cancel` remains the explicit list-scoped spelling and `/glla wipe`
 * remains the destructive all-state spelling. The important distinction is
 * that `/glla cancel` no longer leaves a list objective half-alive in the
 * queue after aborting only its current item.
 */
async function cmdGllaCancel(ctx: ExtensionContext): Promise<void> {
  if (stateRootPending()) {
    ctx.ui.notify("Cancel deferred — the selected sessionDir is not resolved yet, so no live state was changed. Reload the host session and retry.", "warning");
    return;
  }
  // A running loop is itself the active objective. Stop it before looking at
  // an unrelated waiting list; otherwise `/glla cancel` can silently drop the
  // queue while leaving the loop running.
  if (state.loop?.active) {
    await cmdLoop("stop", ctx);
    return;
  }
  const g = state.goal;
  const liveGoal = g && (g.status === "active" || g.status === "paused" || g.status === "auditing");
  // A standalone live goal is the active objective even when an unrelated
  // waiting backlog exists. A list-policy goal owns its queue, so canceling
  // that objective drops both together.
  if (liveGoal && g!.policy !== "list") {
    await cmdCancel(ctx);
    return;
  }
  const hasListObjective = listQueue().length > 0 || (liveGoal && g!.policy === "list");
  if (hasListObjective) {
    await cmdList("cancel", ctx);
    return;
  }
  if (g && (g.status === "active" || g.status === "paused" || g.status === "auditing")) {
    await cmdCancel(ctx);
    return;
  }
  if (state.loop) {
    await cmdLoop("stop", ctx);
    return;
  }
  ctx.ui.notify("Nothing to cancel — no active/paused goal/list-item, no loop. Queued list items: /list cancel; everything: /glla wipe.", "info");
}

function cmdAudits(args: string, ctx: ExtensionContext): void {
  if (/\bhealth\b/.test(args)) {
    // v0.38.3: retention is a setting, not a constant — the review window
    // for finished audit logs is user-configurable.
    const retentionMs = loadSettings(ctx.cwd).auditJobRetentionMs;
    const report = /\bcleanup\b/.test(args)
      ? cleanupDeadAuditJobs(ctx.cwd, retentionMs)
      : inspectAuditJobHealth(ctx.cwd, Date.now(), retentionMs);
    const action = /\bcleanup\b/.test(args) ? "cleanup" : "health";
    ctx.ui.notify(
      `glla audit-job ${action}: ${report.total} director${report.total === 1 ? "y" : "ies"} · ${report.live} live · ${report.dead} proven dead · ${report.ambiguous} ambiguous · ${report.bytes} bytes${report.cleanupCandidates > 0 ? ` · ${report.cleanupCandidates} old dead candidate(s)` : ""}.` +
      (report.ambiguous > 0 ? " Ambiguous locks were preserved." : "") +
      (report.retentionBlocked ? ` Cleanup held: ${report.retentionBlocked}.` : ""),
      report.ambiguous > 0 || report.retentionBlocked ? "warning" : "info",
    );
    return;
  }
  const full = /\bfull\b/.test(args);
  const all = /\b(?:all|global|log)\b/.test(args);
  const nMatch = args.match(/\b(\d+)\b/);
  if (full) {
    // Latest report — active goal's history first, then the log.
    const fromGoal = state.goal?.auditHistory?.at(-1);
    if (fromGoal?.report) {
      ctx.ui.notify(`Latest audit on this goal — ${fromGoal.model} (${fromGoal.at})\n${sanitizeProviderAuditReport(fromGoal.report)}`, "info");
      return;
    }
    const latest = readAuditLog(ctx.cwd, 1).at(-1);
    ctx.ui.notify(latest ? `Latest audit — ${latest.verdict} (${latest.model}, ${latest.at})\n${sanitizeProviderAuditReport(latest.report)}` : "No audits logged yet.", "info");
    return;
  }
  // Default: the ACTIVE goal's own audit history (with per-audit elapsed);
  // "all"/"global"/"log" browses the durable cross-goal log.
  if (!all && state.goal?.auditHistory && state.goal.auditHistory.length > 0) {
    ctx.ui.notify(
      `glla audits — this goal's history (${state.goal.auditHistory.length} verdict(s); /glla audits all for the project log)\n${formatGoalAuditHistory(state.goal)}`,
      "info",
    );
    return;
  }
  const n = nMatch ? Number(nMatch[1]) : 10;
  const entries = readAuditLog(ctx.cwd, n);
  ctx.ui.notify(`glla audits — last ${entries.length} verdict(s) in ${ctx.cwd}\n${formatAuditLog(entries)}`, "info");
}

// /glla version is intentionally read-only and package-backed. Keeping the
// version lookup next to the command surface makes an installed extension
// identify itself even when its host session is stale or no live goal exists.
function cmdGllaVersion(ctx: ExtensionContext): void {
  ctx.ui.notify(formatGllaVersion(ctx.cwd), "info");
}

// v0.35.72: /glla bug — lightweight failure capture that never touches
// durable goal state (active.jsonl / goal md). Writes a separate artifact
// under <stateDir>/bugs/ so the queue and active goal stay exactly as
// they were. Stale-safe and pending-safe: read-only w.r.t. goal state.
export function cmdGllaBug(message: string, ctx: ExtensionContext): string {
  if (stateRootPending()) {
    return `Bug capture deferred — the selected sessionDir is not resolved yet; retry after the host session settles.`;
  }
  const gllaDir = resolveGllaStateDir(ctx.cwd);
  const bugsDir = path.join(gllaDir, "bugs");
  try {
    fs.mkdirSync(bugsDir, { recursive: true });
  } catch {}
  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-");
  const goalId = state.goal?.id ?? "no-goal";
  const safeId = goalId.slice(-6);
  const file = path.join(bugsDir, `${ts}-${safeId}.md`);
  const lines: string[] = [];
  lines.push(`# Bug report ${now.toISOString()}`);
  lines.push("");
  lines.push(`- **Cwd**: ${ctx.cwd}`);
  lines.push(`- **Goal**: ${state.goal ? `${state.goal.id} — ${state.goal.objective.slice(0, 200)}` : "(none)"}`);
  lines.push(`- **Goal status**: ${state.goal?.status ?? "(none)"}`);
  if (state.goal?.verificationContract) lines.push(`- **Verification**: ${state.goal.verificationContract.slice(0, 400).replace(/\n/g, " | ")}`);
  lines.push(`- **Policy**: ${state.goal?.policy ?? "(none)"}`);
  const queue = state.list ?? [];
  lines.push(`- **List queue**: ${queue.length} waiting`);
  if (queue.length) {
    for (const item of queue.slice(0, 10)) {
      lines.push(`  - ${item.id}: ${item.objective.slice(0, 120)}`);
    }
    if (queue.length > 10) lines.push(`  - …and ${queue.length - 10} more`);
  }
  lines.push(`- **Loop**: ${state.loop ? JSON.stringify(state.loop).slice(0, 300) : "(none)"}`);
  lines.push("");
  lines.push(`## User message`);
  lines.push(message ? message : "(no message — invoked as /glla bug)");
  lines.push("");
  lines.push(`## Snapshot`);
  lines.push(`Captured at ${now.toISOString()} without mutating active.jsonl or goal md.`);
  lines.push("");
  try {
    const tail = readLedgerTail(ctx.cwd, 20)
      .map((entry) => JSON.stringify(entry))
      .join("\n")
      .slice(0, 6000);
    lines.push("### Recent active.jsonl tail (last 20 lines, read-only snapshot)");
    lines.push("```jsonl");
    lines.push(tail || "(empty)");
    lines.push("```");
  } catch {
    lines.push("(no active.jsonl snapshot available)");
  }
  lines.push("");
  lines.push(`## Notes`);
  lines.push(`- Artifact: \`bugs/${path.basename(file)}\` under ${gllaDir}`);
  lines.push(`- Durable goal state untouched: no persistState / appendLedger / goal md write was performed.`);
  try {
    fs.writeFileSync(file, lines.join("\n"));
  } catch (e) {
    ctx.ui.notify(`Bug capture failed to write ${file}: ${e instanceof Error ? e.message : String(e)}`, "warning");
    return file;
  }
  const rel = path.relative(ctx.cwd, file) || file;
  ctx.ui.notify(`Bug captured to ${rel} (${message ? "with message" : "no message"}). Durable goal state untouched.`, "info");
  return file;
}

// v0.35.29 (issue #15): tracked-subagent visibility — snapshot panel plus a
// read-only child transcript tail (design: docs/DESIGN-subagent-visibility.md).
function cmdAgents(args: string, ctx: ExtensionContext): void {
  const { agents, managerAvailable } = agentsSnapshot();
  const tailMatch = args.match(/--tail\s+(\S+)/);
  if (tailMatch) {
    const id = tailMatch[1]!;
    // Audit 2026-09-06: an ambiguous prefix used to silently pick the
    // first match — name every candidate and let the user disambiguate.
    const exact = agents.find((a) => a.recordId === id);
    const cands = exact ? [exact] : agents.filter((a) => a.recordId.startsWith(id));
    if (cands.length === 0) {
      ctx.ui.notify(`No tracked subagent matches "${id}". /glla agents lists the current ids.`, "warning");
      return;
    }
    if (cands.length > 1) {
      ctx.ui.notify(`"${id}" matches ${cands.length} tracked subagents — be more specific:\n${cands.map((a) => `  ${a.recordId} (${a.agentType ?? "subagent"}, ${a.status})`).join("\n")}`, "warning");
      return;
    }
    const row = cands[0]!;
    const linesMatch = args.match(/--lines\s+(\d+)/);
    // v0.35.45 (audit finding): the candidate scan reads a bounded TAIL of
    // each transcript instead of up to 25 FULL files synchronously on the
    // main thread. The single matched file still gets a full read so the
    // "last N of M" detail stays honest.
    const readTailAware = (file: string, maxBytes?: number): Buffer => {
      if (maxBytes === undefined) return fs.readFileSync(file);
      try {
        const size = fs.statSync(file).size;
        if (size <= maxBytes) return fs.readFileSync(file);
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.alloc(maxBytes);
          const bytesRead = fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
          return buf.subarray(0, bytesRead);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return fs.readFileSync(file);
      }
    };
    const result = tailChildTranscript(childSessionsDir(ctx.cwd), row, {
      lines: linesMatch ? Number(linesMatch[1]) : undefined,
      readFile: readTailAware,
      readHeader: readSessionHeader,
      listDir: (dir) => fs.readdirSync(dir),
      statMtime: (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } },
    });
    const header = result.ok
      ? `transcript tail — ${row.agentType ?? row.recordId} (${result.detail})`
      : `no transcript tail for ${row.agentType ?? row.recordId}`;
    ctx.ui.notify([header, ...result.lines, ...(result.ok ? [] : [result.detail])].join("\n"), result.ok ? "info" : "warning");
    return;
  }
  // Audit 2026-09-06: the doc-promised "Recent hangs" footer — last 3
  // durable subagent_hang_detected events. Best-effort: a missing ledger
  // yields no footer, never an error row.
  let recentHangs: string[] = [];
  try {
    const now = Date.now();
    recentHangs = readLedgerTail(ctx.cwd, 25, (e) => e.type === "subagent_hang_detected")
      .slice(-3)
      .map((e) => {
        const v = (e.value ?? {}) as { agentType?: string; recordId?: string; at?: string };
        const ms = e.at ? now - Date.parse(e.at) : Number.NaN;
        const age = Number.isFinite(ms) && ms >= 0
          ? ms < 3_600_000 ? `${Math.max(0, Math.round(ms / 60_000))}m` : `${Math.floor(ms / 3_600_000)}h${String(Math.floor(ms / 60_000) % 60).padStart(2, "0")}m`
          : "?";
        return `${v.agentType ?? "subagent"} ${age} ago`;
      });
  } catch { recentHangs = []; }
  ctx.ui.notify(`glla agents${managerAvailable ? "" : " (pi-subagents manager registry not present — event evidence only)"}\n${renderAgentsPanel(agents, Date.now(), managerAvailable, recentHangs).join("\n")}`, "info");
}

// v0.29.8: /glla status — the unified "what's running" surface (user: "we
// need to type goal status [to check], so that command at least is missing
// for checking on whatever active process we have"). Read-only aggregate of
// the ONE state — goal, list queue, loop, pending decisions — with pointers
// to the deep surfaces.

/**
 * v0.38.99: ONE formatter for the stored audit lifecycle, shared by
 * `/goal status`, `/glla status`, and anything else that has to name the
 * durable state. It prefers the durable claim over process-local liveness
 * flags: a claim's phase is what a restart will read, so a live-looking HUD
 * must never rename it. An un-owned claim with no in-process progress falls
 * back to the process-local words, which are the only facts left.
 */
function formatStoredAuditLifecycle(
  goal: Goal,
  opts: { inFlight?: boolean; queued?: boolean; compact?: boolean } = {},
): string {
  const claim = goal.pendingCompletion;
  if (!claim) return "no stored claim";
  const lifecycle = auditLifecycleProjection(claim, {
    now: Date.now(),
    resumeCommand: activeGoalSurfaceCommand("resume"),
  });
  if (!lifecycle) return "no stored claim";
  if (opts.compact) return lifecycle.phase === "settling"
    ? `${lifecycle.label} · approved; archive owed`
    : `${lifecycle.label}${lifecycle.stale ? " · no progress" : ""}`;
  // This section is a durable record, never a worker-liveness assertion.
  // Current owner/attempt/runtime evidence lives in the shared card above.
  if (lifecycle.phase === 'settling') return `${lifecycle.label} · approval recorded; archive owed`;
  return `${lifecycle.label} · saved phase only; execution is shown above`;
}

function cmdGllaStatus(ctx: ExtensionContext): void {
  const uiContext = currentUiStatusContext(ctx);
  const status = projectUiStatus(state, uiContext);
  const lines: string[] = [...(state.goal ? recoveryLines(state.goal) : []), ...buildUiStatusCard(state, status, uiContext.now, undefined, process.stdout.columns || 80, false), '', 'Saved workflow and diagnostics:'];
  // v0.35.15: name a frozen supervisor FIRST — it changes how every other
  // line reads (nothing automatic will fire while this is set).
  if (typeof state.supervisorPausedAt === "number") {
    lines.push(`supervisor: ⏸ PAUSED since ${new Date(state.supervisorPausedAt).toISOString()} — re-arms/recovery/dispatch frozen — /glla resume`);
  }
  const g = state.goal;
  if (g) {
    const tok = (g.usage?.tokensUsed ?? 0) > 0 ? ` · ${g.usage!.tokensUsed} tok` : "";
    // v0.38.99: same durable lifecycle as /goal status, compact form. A
    // settling or paused settlement reads as "audit settlement owed", not as a
    // generic recovery wait that sounds like a new audit is needed.
    const audit = g.pendingCompletion && (g.status === "auditing" || g.status === "paused")
      ? ` (audit ${formatStoredAuditLifecycle(g, { inFlight: flags.completionAuditInFlight, queued: flags.latestAuditProgress?.label === "queued", compact: true })})`
      : "";
    const pause = g.status === "paused" && g.pauseReason ? ` — ${displaySlice(sanitizeProviderDisplayText(g.pauseReason), 90)}` : "";
    lines.push(`goal [${g.policy}] ${goalWorkView(g, state).lifecycle === "waiting" ? "waiting" : g.status}${audit}${tok}: ${displaySlice(g.objective, 90)}${pause}`);
  } else {
    lines.push("goal: none");
  }
  const q = listQueue();
  lines.push(`list: ${q.length === 0 ? "empty" : `${q.length} queued — head: ${displaySlice(q[0]?.objective ?? "", 70)}`}`);
  const l = state.loop;
  if (l) {
    lines.push(`loop: ${loopWorkView(l, state).lifecycle === "waiting" ? "WAITING" : l.active ? "ACTIVE" : `held/stopped — ${sanitizeDisplayText(l.stopReason ?? "n/a")}`} · iter ${l.iteration}/${l.maxIterations > 0 ? l.maxIterations : "∞"} · best ${l.bestValue ?? "n/a"} · stall ${l.stallCount} — ${displaySlice(l.target, 60)}`);
  } else {
    lines.push("loop: none");
  }
  lines.push(buildWorkLifecycleSummary(state));
  if (g?.status === "paused" && g.pauseKind === "decision" && g.pauseOptions?.length) {
    lines.push(`decision pending (${g.pauseOptions.length} options) — ${activeGoalSurfaceCommand("decide")}`);
  }
  lines.push(`compaction: target ${loadSettings(ctx.cwd).compactionTokenThreshold ?? DEFAULT_COMPACTION_TOKEN_THRESHOLD} tokens · last completed ${typeof state.lastCompactionAt === "number" ? new Date(state.lastCompactionAt).toISOString() : "not recorded"} · next safe idle boundary`);
  lines.push("deep: /goal status · /list show · /loop status · /glla stats · /glla audits · /glla log");
  ctx.ui.notify(`glla status\n${lines.join("\n")}`, "info");
}

/** 2026-09-26 (field: session max, auditor high): resolve the EFFECTIVE
 * auditor thinking level for the headless list — requested setting with
 * session-inherit, then the per-model support fallback. The raw thinking
 * row shows the setting; this line shows what the auditor will run and why. */
function auditorThinkingEffectiveLine(
  ctx: ExtensionContext,
  effectiveSettings: Settings,
  sessionModel: string,
  sessionThinking: string,
  thinkingSource: string,
): string {
  const requested = effectiveSettings.auditorThinkingLevel ?? sessionThinking;
  const requestedSource = effectiveSettings.auditorThinkingLevel !== undefined ? thinkingSource : "session-inherit";
  if (effectiveSettings.auditorModel !== null && !effectiveSettings.auditorModel?.trim()
    && normalizeMainModelFallbackRefs(effectiveSettings.auditorModelFallbacks).length) {
    // This read-only surface must not invoke the ledger-writing resolver or
    // label the session's capabilities as effective for a configured backup.
    return `auditorThinkingEffective: pending (requested ${requested} [${requestedSource}]; configured fallbacks precede session; per-model support checked at dispatch)`;
  }
  const ref = effectiveSettings.auditorModel?.trim() || (sessionModel === "(unknown)" ? "" : sessionModel);
  if (!ref) return `auditorThinkingEffective: ${requested} (requested ${requested} [${requestedSource}]; no auditor model resolved)`;
  // v0.39.43: with no auditor model pinned, the auditor runs the SESSION
  // model — as its default and as its last resort — so it runs at the
  // SESSION's dial, not at the auditor's configured override. Show the dial
  // that will actually be used.
  const sessionIsTheAuditor = !effectiveSettings.auditorModel?.trim();
  const explicitDial = effectiveSettings.auditorThinkingLevel !== undefined;
  const effectiveRequested = sessionIsTheAuditor ? sessionThinking : requested;
  // The source label says WHY the session's dial is used: "session-inherit"
  // when no dial was configured (unchanged), "session-model" when an explicit
  // dial was configured and the session route deliberately does not use it.
  const effectiveSource = sessionIsTheAuditor && explicitDial ? "session-model" : requestedSource;
  let meta: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> } | undefined;
  try {
    const available = (ctx as unknown as { modelRegistry?: { getAvailable?: () => unknown[] } }).modelRegistry?.getAvailable?.() ?? [];
    meta = available.find((m) => modelRef(m)?.toLowerCase() === ref.toLowerCase()) as typeof meta;
  } catch {
    meta = undefined;
  }
  if (!meta) return `auditorThinkingEffective: ${effectiveRequested} (requested ${effectiveRequested} [${effectiveSource}]; ${ref} capabilities unknown)`;
  const effective = resolveAuditorThinkingLevel(meta, effectiveRequested);
  const why = effective === effectiveRequested ? "as requested" : `capped by ${ref} support`;
  const sessionRoute = effectiveSettings.auditorModel === null ? `session model ${ref}; ` : "";
  return `auditorThinkingEffective: ${effective} (requested ${effectiveRequested} [${effectiveSource}]; ${sessionRoute}${why})`;
}

async function cmdSettings(args: string, ctx: ExtensionContext): Promise<void> {
  // Progress is strictly observational: no stale probe, contact replay,
  // ownership claim or persistence side effect is needed to read a root.
  if (/^progress(?:\s|$)/.test(args.trim())) {
    if (stateRootPending()) {
      ctx.ui.notify("Progress unavailable: select the GLLA state root first.", "warning");
      return;
    }
    try {
      const report = readProgressReport(resolveGllaStateDir(ctx.cwd));
      ctx.ui.notify(args.trim().slice("progress".length).trim() === "json" ? JSON.stringify(report, null, 2) : formatProgressReport(report), "info");
    } catch {
      ctx.ui.notify("Progress unavailable: the selected state root could not be read.", "warning");
    }
    return;
  }
  // v0.34.52: settings entry probe — mirror of cmdList's stale gate. Bare
  // /glla is a settings surface every choice of which writes state, and
  // wipe/reset/cancel/resume/reviewer/postaudit/tooloverride mutate
  // directly; on a stale handle (pi session replacement) those writes
  // would land from a doomed process that can neither announce nor run
  // them. Refuse with the standard recovery message from the entry probe
  // and a ledger trail; read-only surfaces (status/log/stats/audits) and
  // the unknown-action notice stay usable for inspection.
  const staleEntry = warnIfStaleAtEntry(ctx, "/glla");
  // `/glla` is the settings surface. Arguments belong to the action namespace
  // below (status, resume, stats, etc.); settings are edited in the table
  // rather than through noisy inline assignments.
  const trimmed = args.trim();
  const verb = trimmed ? trimmed.split(/\s+/)[0]!.toLowerCase() : "ui";
  // Audit 2026-09-07 (LOW, finding 399): bare `/glla fallbacks` only
  // displays the chain — only clear/off/unset/none mutates. Refusing the
  // read-only display on a stale handle blocks inspection for no safety.
  const fallbacksRest = verb === "fallbacks" ? trimmed.slice("fallbacks".length).trim().toLowerCase() : "";
  const fallbacksReadOnly = verb === "fallbacks" && !/^(clear|off|unset|none)(\s|$)/.test(fallbacksRest);
  const auditCleanup = verb === "audits" && /\bhealth\b/.test(trimmed) && /\bcleanup\b/.test(trimmed);
  if (staleEntry && (verb === "ui" || auditCleanup || (!fallbacksReadOnly && SETTINGS_MUTATING_ACTIONS.has(verb)))) {
    appendLedger(ctx.cwd, "settings_mutation_refused_stale", { sub: verb });
    return;
  }
  // v0.25.2: /glla stats sub-mode — cross-project telemetry rollups.
  if (/^version(?:\s|$)/.test(trimmed)) {
    cmdGllaVersion(ctx);
    return;
  }
  if (/^stats(?:\s|$)/.test(trimmed)) {
    cmdStats(trimmed.slice("stats".length).trim(), ctx);
    return;
  }
  if (/^audits(?:\s|$)/.test(trimmed)) {
    cmdAudits(trimmed.slice("audits".length).trim(), ctx);
    return;
  }
  // v0.35.29 (issue #15): tracked-subagent panel — read-only, stale-safe.
  if (/^agents(?:\s|$)/.test(trimmed)) {
    cmdAgents(trimmed.slice("agents".length).trim(), ctx);
    return;
  }
  if (/^fleet(?:\s|$)/.test(trimmed)) {
    const roots = loadSettings(ctx.cwd).fleetHealthRoots ?? [ctx.cwd];
    const report = await inspectFleetHealth(roots.map(root => path.resolve(ctx.cwd, root)));
    ctx.ui.notify(formatFleetHealth(report).join('\n'), report.complete ? 'info' : 'warning');
    return;
  }
  if (/^status(?:\s|$)/.test(trimmed)) {
    cmdGllaStatus(ctx);
    return;
  }
  if (/^log(?:\s|$)/.test(trimmed)) {
    cmdLog(trimmed.slice("log".length).trim(), ctx);
    return;
  }
  if (/^switchlog(?:\s|$)/.test(trimmed)) {
    cmdSwitchlog(trimmed.slice("switchlog".length).trim(), ctx);
    return;
  }
  if (/^fallbacks(?:\s|$)/.test(trimmed)) {
    const action = trimmed.slice("fallbacks".length).trim().toLowerCase();
    if (action === "clear" || action === "off" || action === "unset" || action === "none") {
      saveSettings("global", ctx.cwd, { mainModelFallbacks: undefined, mainModelFallbackThinkingLevels: undefined });
      if (state.mainModelRecovery) {
        const recovery = state.mainModelRecovery;
        const current = recovery.active ?? recovery.primary;
        state.mainModelRecovery = {
          ...recovery,
          active: current,
          attempted: [current],
          skipped: [],
          pendingModelSwitch: undefined,
          resumeCurrent: undefined,
        };
        if (!saveCommand(ctx, { ...state, mainModelRecovery: recovery }, "Fallback recovery cancellation")) return;
        clearMainModelRecoveryTimer();
      }
      ctx.ui.notify("Main agent fallback models cleared globally and any pending fallback switch was cancelled.", "info");
    } else {
      const settings = loadSettings(ctx.cwd);
      ctx.ui.notify(`Main agent fallback models: ${formatMainModelFallbacks(settings.mainModelFallbacks)}. Use /glla fallbacks clear to remove them.`, "info");
    }
    return;
  }
  if (/^wipe(?:\s|$)/.test(trimmed)) {
    await cmdGllaWipe(ctx, true);
    return;
  }
  if (/^reset(?:\s|$)/.test(trimmed)) {
    ctx.ui.notify("/glla reset is now /glla wipe (renamed — too close to /glla resume). Nothing was done.", "info");
    return;
  }
  if (/^resume(?:\s|$)/.test(trimmed)) {
    await cmdGllaResume(ctx);
    return;
  }
  if (/^pause(?:\s|$)/.test(trimmed)) {
    await cmdGllaPause(ctx);
    return;
  }
  if (/^cancel(?:\s|$)/.test(trimmed)) {
    await cmdGllaCancel(ctx);
    return;
  }
  if (/^owner(?:\s|$)/.test(trimmed)) {
    cmdGllaOwner(ctx);
    return;
  }
  if (/^takeover(?:\s|$)/.test(trimmed)) {
    await cmdGllaTakeover(ctx);
    return;
  }
  if (/^reviewer(?:\s|$)/.test(trimmed)) {
    await cmdReviewerSettings(ctx);
    return;
  }
  if (/^postaudit(?:\s|$)/.test(trimmed)) {
    await cmdReviewerSettings(ctx);
    return;
  }
  if (/^tooloverride(?:\s|$)/.test(trimmed)) {
    await cmdToolOverride(trimmed.slice("tooloverride".length).trim(), ctx);
    return;
  }
  if (/^bug(?:\s|$)/.test(trimmed)) {
    if (stateRootPending()) {
      ctx.ui.notify("Bug capture deferred — the selected sessionDir is not resolved yet. Reload the host session and retry; no fallback .pi-glla tree was created.", "warning");
      return;
    }
    const msg = trimmed.slice("bug".length).trim();
    cmdGllaBug(msg, ctx);
    return;
  }
  if (trimmed) {
    ctx.ui.notify(
      `Unknown /glla action "${trimmed}". Use /glla to open settings; command arguments are reserved for actions.`,
      "warning",
    );
    return;
  }
  if (ctx.hasUI) {
    await openSettingsUI(ctx);
    return;
  }
  // Headless fallback: read-only effective values with provenance. Writes
  // require the interactive settings table so the command namespace stays
  // unambiguous and action-oriented.
  // 2026-09-26 (field: session max, auditor high): the raw thinking row
  // shows the setting, never what the auditor will actually run — the
  // per-model fallback is invisible headlessly. Resolve it here.
  const prov = settingsProvenance(ctx.cwd);
  const formatSettingValue = (value: unknown): string => {
    if (value === undefined) return "(unset)";
    if (typeof value === "object" && value !== null) {
      try { return JSON.stringify(value) ?? "(unserializable)"; } catch { return "(unserializable)"; }
    }
    return String(value);
  };
  const fmt = (k: keyof Settings, label: string) => {
    const p = prov[k];
    return `${label}: ${formatSettingValue(p.value)}  [${p.source}]`;
  };
  const effectiveSettings = loadSettings(ctx.cwd);
  const sessionModel = (ctx.model as any)?.provider && (ctx.model as any)?.id
    ? `${(ctx.model as any).provider}/${(ctx.model as any).id}`
    : "(unknown)";
  const sessionThinking = ctx.thinkingLevel ?? "off";
  ctx.ui.notify(
    [
      fmt("stateRoot", "stateRoot"),
      `mainAgent: ${sessionModel} · ${sessionThinking}  [runtime]`,
      `mainAgentFallbackModels: ${formatMainModelFallbacks(effectiveSettings.mainModelFallbacks)}  [${prov.mainModelFallbacks?.source ?? "default"}]`,
      fmt("mainModelFallbackThinkingLevels", "mainAgentFallbackThinkingLevels"),
      fmt("mainModelRetryMinutes", "mainModelRetryMinutes (base minutes; doubles per attempt)"),
      // v0.39.40: the same-model retry budget is a real global-only setting
      // with its own menu row, and this list must cover every SETTINGS_KEYS
      // entry (tests/settings-editors.test.ts). It was invisible headlessly.
      fmt("mainModelSameModelRetries", "mainModelSameModelRetries (same-model retries before rotation)"),
      fmt("mainModelFailback", "mainModelFailback (auto/sticky)"),
      fmt("mainModelPrimaryProbeMinutes", "mainModelPrimaryProbeMinutes"),
      fmt("drafterModel", "drafterAgent (drafting only)"),
      fmt("drafterThinkingLevel", "drafterThinking (drafting only)"),
      fmt("drafterModelFallbacks", "drafterFallbackAgents (drafting only)"),
      fmt("designerEnabled", "designerEnabled (on/off/on-demand)"),
      fmt("designerModel", "designerAgent (design checkpoint only)"),
      fmt("designerThinkingLevel", "designerThinking (design checkpoint only)"),
      fmt("designerModelFallbacks", "designerFallbackAgents (design checkpoint only)"),
      fmt("forbiddenModels", "forbiddenModels"),
      fmt("blockForbiddenModelSwitches", "blockForbidden"),
      fmt("visionAssist", "visionAssist"),
      fmt("auditorModel", "auditorModel"),
      fmt("auditorThinkingLevel", "thinking"),
      auditorThinkingEffectiveLine(ctx, effectiveSettings, sessionModel, sessionThinking, prov.auditorThinkingLevel?.source ?? "default"),
      // Audit 2026-09-06: the headless fallback omitted these — headless
      // operators could not see the compactor chain or display richness.
      fmt("compactorModel", "compactorModel"),
      `compactionTokenThreshold: ${effectiveSettings.compactionTokenThreshold ?? DEFAULT_COMPACTION_TOKEN_THRESHOLD} tokens · next idle boundary  [${prov.compactionTokenThreshold?.source ?? "default"}]`,
      `compactorModelFallbacks: ${formatMainModelFallbacks(effectiveSettings.compactorModelFallbacks)}  [${prov.compactorModelFallbacks?.source ?? "default"}]`,
      fmt("subagentDisplayRichness", "subagentDisplayRichness"),
      // Audit 2026-09-15: the headless fallback omitted this — headless
      // operators could not see/provenance the projection flag.
      fmt("contextCheckpointProjection", "contextCheckpointProjection (off default; on = project bounded context)"),
      fmt("notifyCmd", "notify"),
      fmt("tokenLimit", "tokenLimit"),
      fmt("autoResume", "autoResume"),
      fmt("autoAcceptDrafts", "autoAccept"),
      fmt("decisionPopup", "decisionPopup"),
      fmt("versionDisplay", "versionDisplay (card/status/off)"),
      fmt("carryover", "carryover"),
      `auditorModelFallbacks: ${formatMainModelFallbacks(effectiveSettings.auditorModelFallbacks)}  [${prov.auditorModelFallbacks?.source ?? "default"}]`,
      fmt("auditorAllowedExtensions", "auditorAllowedExtensions"),
      fmt("auditorSameSessionSwap", "auditorSameSessionSwap"),
      fmt("auditorSilent", "auditorSilent"),
      fmt("auditorProgressSignals", "auditorProgressSignals"),
      `auditorToolTimeoutMs: ${((effectiveSettings.auditorToolTimeoutMs ?? DEFAULT_AUDITOR_TOOL_TIMEOUT_MS) / 60000).toString()}m  [${prov.auditorToolTimeoutMs?.source ?? "default"}]`,
      `auditorStallMs: ${((effectiveSettings.auditorStallMs ?? DEFAULT_AUDITOR_STALL_MS) / 60000).toString()}m  [${prov.auditorStallMs?.source ?? "default"}]`,
      `auditJobRetentionMs: ${((effectiveSettings.auditJobRetentionMs ?? AUDIT_JOB_CLEANUP_MIN_AGE_MS) / 60000).toString()}m  [${prov.auditJobRetentionMs?.source ?? "default"}]`,
      fmt("auditSpotCheckRate", "auditSpotCheckRate"),
      fmt("auditorStrictChallenge", "auditorStrictChallenge"),
      fmt("auditorInspection", "auditorInspection"),
      fmt("auditorMirrorSessionExtensions", "auditorMirrorSessionExtensions"),
      fmt("hourlyRetryProbe", "hourlyRetryProbe"),
      fmt("subagentModelStrategy", "subagentModelStrategy"),
      fmt("subagentModelOverrides", "subagentModelOverrides"),
      fmt("subagentThinkingOverrides", "subagentThinking"),
      ...(Object.keys(effectiveSettings.subagentFallbacks ?? {}).length
        ? Object.entries(effectiveSettings.subagentFallbacks ?? {}).map(([role, chain]) =>
          `subagentFallbacks:${role}: ${(chain as string[]).join(" → ")}  [${subagentFallbackRoleSources(ctx.cwd)[role] ?? "default"}]`)
        : [`subagentFallbacks: (unset)  [${prov.subagentFallbacks?.source ?? "default"}]`]),
      fmt("toolOverrides", "toolOverrides"),
      fmt("auditCap", "auditCap"),
      fmt("auditCapHard", "auditCapHard"),
      fmt("mechanicalLoadScale", "mechanicalLoadScale"),
      fmt("decisionPauseBudget", "decisionPauseBudget"),
      fmt("decisionAutoSelectMinutes", "decisionAutoSelectMinutes (unset = off; recommended continue-work only)"),
      fmt("auditFeedbackChars", "auditFeedbackChars"),
      fmt("aggressiveMode", "aggressiveMode"),
      fmt("stuckMaxInterventions", "stuckMaxInterventions"),
      fmt("stallEscalationRefires", "stallEscalation"),
      fmt("zombieRetryMaxAttempts", "zombieRetryMaxAttempts"),
      fmt("subagentHangEscalationMinutes", "subagentHangActionMinutes"),
      fmt("wedgeAlertMinutes", "wedgeAlert"),
      fmt("stallShortWords", "stallShortWords"),
      fmt("stallSimilarityThreshold", "stallSimilarityThreshold"),
      // v0.27.5: post-completion auditor config — read either the new
      // `postaudit` key or the legacy `reviewer` key (postaudit wins).
      `postaudit: ${JSON.stringify(loadSettings(ctx.cwd).postaudit ?? loadSettings(ctx.cwd).reviewer ?? {}) || '(unset — defaults)'}`,
      // v0.25.6: effective per-type subagent model resolution.
      ...OVERRIDABLE_AGENT_TYPES.map(
        (t) => `subagent ${t}: ${resolveEffectiveSubagentModel(t, effectiveSettings, sessionModel === "(unknown)" ? undefined : sessionModel)}`,
      ),
      `\nglobal:  ${globalSettingsPath()}`,
      `project: ${projectSettingsPath(ctx.cwd)}`,
      "Edit settings by opening /glla in an interactive session.",
    ].join("\n"),
    "info",
  );
}

// =================================================================
// Command-collision detector (PLAN.md D1)
//
// pi's runner.js resolveRegisteredCommands() never throws on duplicate
// command names: the first registrant keeps the bare name, later ones
// become "goal:2", "list:3", etc. So a collision degrades UX silently.
// We detect duplicates at session start and warn loudly once.
// =================================================================

const OUR_COMMANDS = ["goal", "glla", "list", "loop"];
let collisionWarned = false;

// Providers known to pi core. The detached worker receives only provider/id
// and resolves credentials in its extension-less child process. A provider
// defined in ~/.pi/agent/models.json with auth.json credentials works; a
// provider registered only in the parent extension runtime may not. Unknown
// providers get a soft one-time conditional notice: if audits error with auth
// failures, choose an explicit auditor model in the /glla settings table.
const KNOWN_BUILTIN_PROVIDERS = new Set([
  "anthropic", "google", "google-vertex", "google-gemini-cli", "openai", "openai-codex",
  "openrouter", "opencode", "azure-openai-responses", "groq", "cerebras", "xai", "zai",
  "minimax", "minimax-cn", "moonshotai", "kimi-coding", "github-copilot", "mistral", "huggingface",
]);
let providerWarned = false;

function warnIfAuditorProviderRisky(ctx: ExtensionContext): void {
  if (providerWarned) return;
  providerWarned = true;
  try {
    const settings = loadSettings(ctx.cwd);
    if (settings.auditorModel) return; // explicit auditor model — user's call
    const provider = (ctx.model as any)?.provider as string | undefined;
    if (!provider || KNOWN_BUILTIN_PROVIDERS.has(provider)) return;
    ctx.ui.notify(
      `pi-goal-list-loop-audit: session provider "${provider}" is not a known built-in. The auditor inherits the resolved model in-process, so this usually works — but if audits error with auth/provider failures, choose an explicit auditor model in /glla settings.`, 
      "info",
    );
  } catch {
    // non-fatal by design
  }
}

function warnOnCommandCollision(ctx: ExtensionContext): void {
  if (collisionWarned) return;
  collisionWarned = true;
  try {
    if (!flags.extensionApi) return;
    const counts = new Map<string, number>();
    for (const cmd of flags.extensionApi.getCommands() as any[]) {
      const name = String(cmd.invocationName ?? cmd.name ?? "").split(":")[0] ?? "";
      if (OUR_COMMANDS.includes(name)) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    const dupes = [...counts.entries()].filter(([, n]) => n > 1).map(([n]) => `/${n}`);
    if (dupes.length > 0) {
      const first = dupes[0] ?? "goal";
      ctx.ui.notify(
        `pi-goal-list-loop-audit: command collision on ${dupes.join(", ")}. Another extension registered the same name; ours may be reachable as /${first.slice(1)}:2. Consider disabling the other plugin.`,
        "warning",
      );
    }
  } catch {
    // getCommands unavailable or shape changed — stay silent, collision is non-fatal.
  }
}

// =================================================================
// Public extension entry
// =================================================================
// Model-switch ledger (v0.34.57 — bug #1.14)
// =================================================================

/** v0.34.57: model-switch ledger + forbidden-model gate. Writes the
 * `model_switch` entry for every real provider/model change (the
 * model_select event OR turn-boundary drift), and the
 * `forbidden_model_switch` violation entry when the target is forbidden.
 * Returns true when the switch was BLOCKED (the caller holds the previous
 * Model object and should revert it).
 *
 * Blocking is skipped while the plugin's own recovery rotation is in
 * flight (mainModelSwitchInFlight — that path is the AUTHORIZED switch
 * channel; reverting it would wedge recovery against itself) and never
 * applies to turn-boundary drift (the turn already started — detection
 * and the violation record are the honest actions there). The violation
 * entry always lands either way. */

/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* Registration surface.                                               */
/* ------------------------------------------------------------------ */

export {
  addSingleItem,
  autoNotifyCmd,
  cmdGoal,
  cmdList,
  cmdReview,
  cmdReviewerSettings,
  cmdSettings,
  enqueueItems,
  maybeDecisionPopup,
  probeAutoNotify,
  recentlyCompletedObjectives,
  warnIfAuditorProviderRisky,
  warnOnCommandCollision,
};

/**
 * note.md item 2: the tweak confirmation, compact by default with a REAL
 * in-dialog expand. Mirrors the proven `confirmDraft` shape (goal-session.ts) —
 * a markdown body via `ctx.ui.custom`, plus the byte-identical confirm fallback
 * for RPC/headless hosts where the factory is never invoked.
 *
 * `Show the full rationale` expands the body IN PLACE and offers to collapse it
 * again; the dialog stays open and nothing is applied. Confirm/Cancel semantics
 * are unchanged, and the compact body always carries the exact old and new
 * objective text, so consent stays exact.
 *
 * Draft auto-accept is deliberately NOT honoured here: an objective amendment
 * needs per-change consent.
 */
async function confirmTweak(ctx: ExtensionContext, title: string, input: TweakConfirmInput): Promise<boolean> {
  const full: TweakConfirmInput = { ...input, title };
  const custom = (ctx.ui as { custom?: unknown }).custom;
  if (typeof custom === "function") {
    let factoryInvoked = false;
    try {
      const choice = await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
        factoryInvoked = true;
        // Height is what makes PgUp/PgDn real: without it `render` uses
        // POSITIVE_INFINITY, pageSize becomes infinite, and the advertised
        // scroll cannot move the view. Mirrors confirmDraft's shape.
        return new TweakConfirmComponent(
          { ...full, getHeight: () => (tui.terminal?.rows ?? 24) - 4 },
          () => tui.requestRender(), theme as any, keybindings as any, done,
        );
      });
      if (factoryInvoked) return choice === TWEAK_CONFIRM_ACTION;
      // Real RPC/noOp stub: `custom` resolves WITHOUT invoking the factory, so
      // the dialog never rendered and there is no answer to read. Fall through
      // to the plain confirm below rather than treating that as "cancel".
    } catch (err) {
      if (isStaleApiError(err)) throw err;
      // A non-stale custom failure degrades to the plain confirm path.
    }
  }
  return ctx.ui.confirm(title, plainCardBody(input.showRationale ? buildTweakRationaleBody(input) : buildTweakConfirmBody(input)));
}

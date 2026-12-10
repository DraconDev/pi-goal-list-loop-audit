import { safeDiagnostic } from "./safe-diagnostic.js";
import { nextInfrastructureRetry, infrastructureRetryDelay } from "./infrastructure-retry.js";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Box, Text } from "@earendil-works/pi-tui";
import { state, replaceState } from "./goal-state.js";
import { appendLedger, nowIso, archiveDir, supervisorPaused } from "./goal-loop-core.js";
import { persistApprovalRender, projectRenderId, replayUndeliveredApprovalRenders } from "./approval-render-store.js";
import { loadSettings } from "./goal-settings.js";
import type { LoopState } from "./goal-loop-forever.js";
import { dispatchAuditorAllowedExtensions } from "./auditor-extensions.js";
import { resolveCandidateThinkingLevel } from "./auditor-thinking.js";
import { runDetachedGoalCompletionAuditor, runAuditorFallbackWithPolicy, readCompletedCompletionAudit, newDetachedAuditJobAttemptId, auditorResultFailureClass, effectiveToolTimeoutMs, DEFAULT_AUDITOR_TOOL_TIMEOUT_MS, type AuditorProcessRuntime } from "./goal-loop-auditor-process.js";
import { startRespecAuditLive, respecAuditLiveScope, getRespecAuditLive, respecCompletionSummary, respecBlockerActions } from "./respec-builder-ui.js";
import { respecIncrementAuditGoal } from "./respec-builder-audit.js";
import { adoptRespecRequirements, beginRespecAudit, blockRespecRequirement, replanRespecWork, unblockRespecRequirement, refineRespecRequirements, claimRespecTask, planRespecIncrement, settleRespecAudit, type RespecBuilderState } from "./respec-builder.js";

interface Host {
  context: (ctx: ExtensionContext) => ExtensionContext | null;
  persist: (ctx: ExtensionContext) => boolean;
  wake: (ctx: ExtensionContext) => void;
  resolveModel: (ctx: ExtensionContext) => { model: any; error?: string; fallbackModels?: { model: any; via?: string }[] };
  wrapTool: (tool: any) => any;
  /** Bounded worker launcher overrides for embedding and hermetic tests. */
  auditRuntime?: AuditorProcessRuntime;
  finished?: (ctx: ExtensionContext) => void;
  confirm?: (ctx: ExtensionContext, title: string, body: string) => Promise<boolean>;
  /** Specific scope consent, separate from initial-draft auto-accept. */
  confirmAmendment?: (ctx: ExtensionContext, title: string, body: string) => Promise<boolean>;
  auditNow?: () => number;
  auditSleep?: (ms: number) => Promise<void>;
  thinkingLevel?: () => string | undefined;
  refresh?: (ctx: ExtensionContext) => void;
  completed?: (ctx: ExtensionContext, id: string, summary: string) => boolean;
}
let host: Host;
let extensionApi: ExtensionAPI;
const running = new Map<string, AbortController>();

/** A durable claim alone is not proof of a live dispatch. The detached
 * auditor owns its watchdog while this exact, uncancelled dispatch runs. */
export function respecBuilderAuditInFlight(cwd: string): boolean {
  const loop = state.loop;
  if (!loop?.active || loop.builder?.phase !== "auditing" || !loop.builder.audit) return false;
  const controller = running.get(`${cwd}:${loop.startedAt}:${loop.builder.audit.attemptId}`);
  return !!controller && !controller.signal.aborted;
}

/** Hermetic process tests retain the production ownership/commit/tool adapters. */
export function __testOnlyRespecAuditorRuntime(overrides: Partial<Pick<Host, "auditRuntime" | "auditSleep" | "auditNow" | "resolveModel">>): () => void {
  const previous = host;
  const configured = { ...host, ...overrides };
  host = configured;
  return () => { if (host === configured) host = previous; };
}

export function cancelRespecBuilderAudit(cwd: string, startedAt: string): void {
  for (const [key, controller] of running) if (key.startsWith(`${cwd}:${startedAt}:`)) controller.abort();
}

export function respecProjectArchivePath(cwd: string, startedAt: string, revision: number): string {
  const identity = createHash("sha256").update(`${startedAt}:${revision}`).digest("hex").slice(0, 24);
  return path.join(archiveDir(cwd), `respec-${identity}.json`);
}

function projectBoundReason(loop: LoopState): string | undefined {
  if (loop.timeLimitHours !== undefined && Date.now() - Date.parse(loop.startedAt) >= loop.timeLimitHours * 3600000) return `time bound reached (${loop.timeLimitHours}h); project requirements remain unfinished`;
  if (loop.tokenBudget !== undefined && (loop.tokensUsed ?? 0) >= loop.tokenBudget) return `token budget exhausted (${loop.tokenBudget}); project requirements remain unfinished`;
  if (loop.maxIterations > 0 && loop.iteration >= loop.maxIterations) return `max iterations reached (${loop.maxIterations}); project requirements remain unfinished`;
  return undefined;
}

function parkProjectBound(ctx: ExtensionContext): boolean {
  const loop = state.loop;
  if (!loop?.active || !loop.builder || !host.context(ctx)) return false;
  const reason = projectBoundReason(loop);
  if (!reason) return false;
  const old = { ...state };
  replaceState({ ...old, loop: { ...loop, active: false, stopReason: reason } });
  if (!host.persist(ctx)) { replaceState(old); return true; }
  appendLedger(ctx.cwd, "respec_project_bound", { reason, cycle: loop.builder.cycle });
  ctx.ui.notify(`Project held: ${reason}. /loop status shows remaining work.`, "warning");
  return true;
}

function commit(ctx: ExtensionContext, before: RespecBuilderState, next: RespecBuilderState, completionSummary?: string, continueRepair = false): boolean {
  if (!host.context(ctx)) return false;
  const loop = state.loop;
  if (!loop || loop.builder !== before) return false;
  const old = { ...state };
  const blocked = next.requirements.some(r => r.status === "blocked") && !next.requirements.some(r => r.status === "open") && next.phase !== "auditing";
  const resumeRepair = continueRepair && !blocked && loop.stopReason?.startsWith("blocked project requirements:")
    && !supervisorPaused(state) && !projectBoundReason(loop) && !loop.branchName;
  replaceState({ ...old, loop: { ...loop, builder: next, ...(completionSummary ? { completionSummary } : {}), ...(resumeRepair ? { active: true, stopReason: undefined } : {}), ...(next.phase === "complete" ? { active: false, stopReason: "completed: all intended project requirements independently verified" } : blocked ? { active: false, ...(loop.active || !loop.stopReason || loop.stopReason.startsWith("blocked project requirements:") ? { stopReason: "blocked project requirements: clear the recorded blockers, then /loop resume" } : {}) } : {}) } });
  if (!host.persist(ctx)) { replaceState(old); return false; }
  appendLedger(ctx.cwd, "respec_builder_transition", { phase: next.phase, revision: next.revision, cycle: next.cycle,
    history: next.history?.at(-1), scopeChange: next.scopeChanges?.at(-1) });
  const newBlockers = next.requirements.filter(r => r.status === "blocked" && !before.requirements.some(old =>
    old.id === r.id && old.status === "blocked" && old.blockedReason === r.blockedReason
    && JSON.stringify(old.blockerAction) === JSON.stringify(r.blockerAction)));
  if (newBlockers.length) {
    // Public transcript hook: display actions without starting a turn or
    // treating an operator acknowledgement as evidence of resolution.
    const content = respecBlockerActions({ ...next, requirements: newBlockers });
    try { extensionApi.sendMessage({ customType: "glla-project-blockers", content, display: true,
      details: { projectId: next.projectId, requirementIds: newBlockers.map(r => r.id) } }, { triggerTurn: false }); }
    catch { /* A UI failure must not roll back a durably recorded blocker. */ }
    try { ctx.ui.notify(content, "warning"); } catch { /* headless host */ }
  }
  if (resumeRepair) { try { host.wake(ctx); } catch { /* active state survives a failed timer */ } }
  return true;
}

/** Resume the same durable claim; process-layer lookup fences the exact request. */
export async function runRespecBuilderAudit(ctx: ExtensionContext): Promise<void> {
  const loop = state.loop, initialBuilder = loop?.builder;
  if (supervisorPaused(state) || !loop?.active || initialBuilder?.phase !== "auditing" || !initialBuilder.audit || !host.context(ctx)) return;
  if (parkProjectBound(ctx)) return;
  if (infrastructureRetryDelay(initialBuilder.audit.infrastructureRetry, host.auditNow?.() ?? Date.now()) > 0) { host.wake(ctx); return; }
  let builder = initialBuilder;
  // Start a new episode only after due/admission, and journal its cursor reset.
  if (builder.audit!.infrastructureRetry?.pendingEpisode) {
    const next = { ...builder, audit: { ...builder.audit!, candidateRef: undefined, attemptedRefs: undefined,
      retryCandidateRef: undefined, retryAttemptStarted: undefined, retryFailureClass: undefined,
      infrastructureRetry: { ...builder.audit!.infrastructureRetry, pendingEpisode: false } } };
    if (!commit(ctx, builder, next)) return;
    builder = next;
  }
  const key = `${ctx.cwd}:${loop.startedAt}:${builder.audit!.attemptId}`;
  if (running.has(key)) return;
  const controller = new AbortController();
  running.set(key, controller);
  const auditStartedAt = Date.now();
  const liveScope = respecAuditLiveScope(ctx.cwd, loop.startedAt);
  const telemetry = startRespecAuditLive(builder, liveScope);
  let retryCommitted = false, persistenceRejected = false;
  const retryInfrastructure = (liveCtx: ExtensionContext, error: string, failureClass: ReturnType<typeof auditorResultFailureClass>) => {
    if (persistenceRejected || supervisorPaused(state) || controller.signal.aborted || !state.loop?.active
        || state.loop.startedAt !== loop.startedAt || state.loop.builder !== builder || !host.context(liveCtx)) return;
    const diagnosticClass = /auth|credential|api.?key|401|403/i.test(error) ? "auth" : /config|no auditor model|model.*(?:available|not found)|unset/i.test(error) ? "config" : failureClass;
    const retry = nextInfrastructureRetry(builder.audit!.attemptId, diagnosticClass, host.auditNow?.() ?? Date.now(), builder.audit!.infrastructureRetry, error);
    const next = { ...builder, audit: { ...builder.audit!, infrastructureRetry: retry } };
    if (!commit(liveCtx, builder, next)) return;
    builder = next;
    retryCommitted = true;
    appendLedger(liveCtx.cwd, "respec_infrastructure_retry", { attemptId: retry.scopeId, ...retry });
    try { liveCtx.ui.notify(`Project audit has no verdict (${diagnosticClass}): ${retry.diagnostic ?? "No diagnostic supplied"}; automatic retry at ${new Date(retry.nextRetryAt).toISOString()}. Auth/config failures require repair, not approval.`, "warning"); } catch { /* durable retry survives UI failure */ }
  };
  const publish = (patch: Partial<NonNullable<ReturnType<typeof getRespecAuditLive>>>) => {
    if (controller.signal.aborted || !state.loop?.active || state.loop.startedAt !== loop.startedAt || state.loop.builder !== builder || !host.context(ctx)
      || JSON.stringify(respecAuditLiveScope(ctx.cwd, loop.startedAt)) !== JSON.stringify(liveScope)) return;
    telemetry.set( { phase: "waiting", startedAt: auditStartedAt, ...getRespecAuditLive(builder, liveScope), ...patch });
    try { host.refresh?.(ctx); } catch { /* display failure cannot discard audit evidence */ }
  };
  publish({ phase: "waiting" });
  const remainingMs = loop.timeLimitHours !== undefined ? loop.timeLimitHours * 3600000 - (Date.now() - Date.parse(loop.startedAt)) : undefined;
  const boundTimer = remainingMs !== undefined && Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= 2147483647
    ? setTimeout(() => { if (state.loop?.startedAt === loop.startedAt && state.loop.builder === builder && parkProjectBound(ctx)) controller.abort(); }, remainingMs + 1) : undefined;
  try {
    const goal = respecIncrementAuditGoal(builder, builder.projectId ?? loop.startedAt, nowIso(), loop.durableSolution);
    const settings = loadSettings(ctx.cwd);
    const saved = readCompletedCompletionAudit(ctx.cwd, goal, settings.auditorStrictChallenge);
    const resolved = host.resolveModel(ctx);
    const candidateRef = (model: any): string | undefined => typeof model === "string" ? model : model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
    const saveCursor = (patch: Partial<NonNullable<RespecBuilderState["audit"]>>): boolean => {
      if (!builder.audit || !state.loop?.active || state.loop.builder !== builder) return false;
      const next = { ...builder, audit: { ...builder.audit, ...patch } };
      if (!commit(ctx, builder, next)) { persistenceRejected = true; return false; }
      builder = next;
      return true;
    };
    let result = saved?.result ?? (resolved.error || !resolved.model
      ? { approved: false, disapproved: false, error: resolved.error ?? "No auditor model available", output: "", model: "unset" }
      : (await runAuditorFallbackWithPolicy([{ model: resolved.model, ref: candidateRef(resolved.model), via: "primary" }, ...(resolved.fallbackModels ?? []).map(candidate => ({ ...candidate, ref: candidateRef(candidate.model), via: candidate.via ?? "fallback" }))], candidate => runDetachedGoalCompletionAuditor({ cwd: ctx.cwd, goal, completionSummary: builder.audit!.claim,
        model: candidate.model, strictChallenge: settings.auditorStrictChallenge,
        // v0.39.43: the SESSION model — the auditor's default and its last
        // resort — runs at the SESSION's thinking level; the auditor's
        // configured dial is a choice about the configured auditor models.
        thinkingLevel: resolveCandidateThinkingLevel(candidate, {
          auditorThinkingLevel: settings.auditorThinkingLevel,
          sessionThinkingLevel: host.thinkingLevel?.() ?? "max",
        }),
        allowedExtensions: dispatchAuditorAllowedExtensions(settings.auditorAllowedExtensions, settings.auditorMirrorSessionExtensions, host.auditRuntime?.homeDir ?? homedir(), ctx.cwd),
        inspection: settings.auditorInspection === true,
        signal: controller.signal,
        onProgress: progress => {
          publish({ phase: progress.phase === "starting" ? "starting" : "running", ...(progress.phase !== "starting" && progress.lastActivityAt !== undefined ? { lastActivityAt: progress.lastActivityAt } : {}),
            workerPhase: progress.phase, round: progress.round, currentTool: progress.currentTool, currentToolStartedAt: progress.currentToolStartedAt,
            toolTimeoutMs: effectiveToolTimeoutMs(host.auditRuntime?.toolTimeoutMs ?? settings.auditorToolTimeoutMs ?? DEFAULT_AUDITOR_TOOL_TIMEOUT_MS, progress.currentToolTimeoutMs),
            activity: progress.currentTool ? `tool: ${progress.currentTool}` : progress.phase.replaceAll("_", " ") });
          if (parkProjectBound(ctx)) controller.abort();
          if (!state.loop?.active || state.loop.startedAt !== loop.startedAt || state.loop.builder !== builder || !host.context(ctx)) controller.abort();
        },
        runtime: { ...host.auditRuntime, logicalAttemptId: builder.audit!.attemptId,
          attemptId: () => newDetachedAuditJobAttemptId(builder.audit!.attemptId),
          toolTimeoutMs: host.auditRuntime?.toolTimeoutMs ?? settings.auditorToolTimeoutMs, heartbeatNoProgressMs: host.auditRuntime?.heartbeatNoProgressMs ?? settings.auditorStallMs },
      }), {
        signal: controller.signal, sleep: host.auditSleep,
        forbiddenRefs: settings.forbiddenModels,
        shouldRetry: () => !supervisorPaused(state) && !!state.loop?.active && state.loop.builder === builder && !!host.context(ctx),
        resumeCandidateRef: builder.audit!.candidateRef, attemptedRefs: builder.audit!.attemptedRefs,
        retryCandidateRef: builder.audit!.retryCandidateRef, retryAttemptStarted: builder.audit!.retryAttemptStarted,
        retryFailureClass: builder.audit!.retryFailureClass,
        onAttempt: (_candidate, info) => { publish({ phase: "starting", model: info.candidateRef, attemptStartedAt: Date.now(), retryAt: undefined, lastActivityAt: undefined, activity: undefined, workerPhase: undefined, round: undefined, currentTool: undefined, currentToolStartedAt: undefined, toolTimeoutMs: undefined }); return saveCursor({ candidateRef: info.candidateRef, attemptedRefs: info.attemptedRefs, retryAttemptStarted: info.attempt === 2 }); },
        onRetry: (_candidate, _error, delay, info) => { publish({ phase: "retrying", retryAt: Date.now() + delay, activity: `retry: ${info.failureClass}` }); return saveCursor({ candidateRef: info.candidateRef, attemptedRefs: info.attemptedRefs, retryCandidateRef: info.candidateRef, retryFailureClass: info.failureClass, retryAttemptStarted: false }); },
        onCandidateExhausted: (_candidate, _error, info) => { publish({ phase: "waiting", model: info.nextCandidateRef, retryAt: undefined, activity: "selecting fallback" }); return saveCursor({ candidateRef: info.nextCandidateRef ?? info.candidateRef, attemptedRefs: info.attemptedRefs, retryCandidateRef: undefined, retryAttemptStarted: false, retryFailureClass: info.failureClass }); },
      })).result);
    const liveCtx = host.context(ctx);
    const current = state.loop;
    if (controller.signal.aborted || !liveCtx || current?.startedAt !== loop.startedAt || !current.active || current.builder !== builder) return;
    if (!result.error && !result.approved && !result.disapproved && !result.impossible) result = { ...result, error: "Auditor produced no verdict" };
    if (result.error) { retryInfrastructure(liveCtx, result.error, auditorResultFailureClass(result)); return; }
    const attemptId = builder.audit!.attemptId;
    const next = settleRespecAudit(builder, attemptId, result);
    const archive = respecProjectArchivePath(liveCtx.cwd, loop.startedAt, next.revision);
    const summary = next.phase === "complete" ? respecCompletionSummary(next, archive) : undefined;
    if (summary) {
      // No lifecycle interleaving between the verdict fence above and the
      // archive/state transaction. The archive (like a goal archive intent)
      // is not permission to emit a terminal receipt without the state append.
      mkdirSync(archiveDir(liveCtx.cwd), { recursive: true });
      const temp = `${archive}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, `${JSON.stringify({ kind: "respec-project", startedAt: loop.startedAt, completedAt: nowIso(), builder: next, completionSummary: summary })}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        renameSync(temp, archive);
      } finally { try { unlinkSync(temp); } catch { /* renamed or write failed */ } }
      if (!persistApprovalRender(liveCtx.cwd, {
        goalId: projectRenderId(current)!, objective: next.vision, chatLines: summary.split("\n"), projectCompletionAttempt: attemptId,
      })) throw new Error("Project summary outbox could not be persisted");
    }
    if (!commit(liveCtx, builder, next, summary)) {
      retryInfrastructure(liveCtx, "Project audit settlement could not persist the new project state", "transport");
      return;
    }
    {
      const verified = next.history?.at(-1)?.outcome === "approved";
      liveCtx.ui.notify(next.phase === "complete" ? "Project complete — every intended requirement was independently verified." : verified ? "Increment verified — replanning the remaining project requirements." : "Increment needs work — audit findings carry into replanning.", next.phase === "replanning" && !verified ? "warning" : "info");
      if (next.phase !== "complete") host.wake(liveCtx);
      else { replayRespecCompletionSummary(liveCtx); host.finished?.(liveCtx); }
    }
  } catch (error) {
    const liveCtx = host.context(ctx);
    if (!controller.signal.aborted && liveCtx && state.loop?.startedAt === loop.startedAt && state.loop.builder === builder && state.loop.active) {
      retryInfrastructure(liveCtx, safeDiagnostic(error) ?? "Project audit launch failed without a message", "transport");
    }
  } finally {
    if (boundTimer) clearTimeout(boundTimer);
    running.delete(key);
    telemetry.clear();
    const current = state.loop;
    // An explicit resume may arrive before cancelled-job cleanup completes.
    // Re-arm only the same live claim, after releasing its dispatch latch.
    if ((controller.signal.aborted || retryCommitted) && current?.active && current.startedAt === loop.startedAt && current.builder?.projectId === initialBuilder.projectId && current.builder?.audit?.attemptId === initialBuilder.audit?.attemptId && host.context(ctx) && !supervisorPaused(state)) host.wake(ctx);
    if (host.context(ctx)) { try { host.refresh?.(ctx); } catch { /* stale display */ } }
  }
}

/** The shared durable outbox survives replacement of the current project. */
export function replayRespecCompletionSummary(ctx: ExtensionContext): void {
  if (!host?.completed || !host.context(ctx)) return;
  const loop = state.loop, builder = loop?.builder;
  // Migrate completed projects written before the shared outbox was used.
  if (builder?.phase === "complete" && !builder.summaryDeliveredAt && loop?.completionSummary) {
    const last = builder.history?.at(-1);
    if (!persistApprovalRender(ctx.cwd, {
      goalId: projectRenderId(loop)!, objective: builder.vision, chatLines: loop.completionSummary.split("\n"),
      ...(last?.outcome === "approved" && last.attemptId ? { projectCompletionAttempt: last.attemptId } : {}),
    })) return;
  }
  replayUndeliveredApprovalRenders(ctx, entry => {
    if (!entry.goalId.startsWith("respec:") || !host.context(ctx)) return false;
    if (!host.completed!(ctx, entry.goalId, entry.chatLines.join("\n"))) return false;
    const current = state.loop, completed = current?.builder;
    if (current && completed?.phase === "complete" && entry.goalId === projectRenderId(current)) {
      commit(ctx, completed, { ...completed, summaryDeliveredAt: nowIso() });
    }
    return true;
  });
}

const RESPEC_BUILDER_TOOL_NAMES = [
  "propose_project_requirements", "plan_project_increment", "claim_project_task", "audit_project_increment",
  "block_project_requirement", "unblock_project_requirement", "propose_project_refinement",
] as const;

/** One visibility policy for ordinary turn hooks and pre-dispatch. On Pi's
 * custom-message path the provider loadout is captured before agent_start. */
export function respecToolLoadout(pi: ExtensionAPI, active: string[], hasBuilder: boolean, overrides?: { allow?: string[]; hide?: string[] }): string[] {
  const registered = typeof pi.getAllTools === "function" ? new Set(pi.getAllTools().map(tool => tool.name)) : undefined;
  let next = active;
  for (const name of RESPEC_BUILDER_TOOL_NAMES) {
    const has = next.includes(name);
    const enable = (hasBuilder || overrides?.allow?.includes(name)) && !overrides?.hide?.includes(name);
    if (enable && !has && (!registered || registered.has(name))) next = [...next, name];
    if (!enable && has) next = next.filter(tool => tool !== name);
  }
  return next;
}

export function registerRespecBuilderTools(pi: ExtensionAPI, deps: Host): void {
  host = deps;
  extensionApi = pi;
  pi.registerMessageRenderer("glla-project-blockers", (message, { outputPad }, theme) => {
    const box = new Box(outputPad, 1, text => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("warning", theme.bold("GLLA · Action needed")), 0, 0));
    const content = typeof message.content === "string" ? message.content : "";
    for (const line of content.split("\n")) {
      const action = /^(Who can act:|Why the agent cannot continue:|Action to take:|Resolved when:|Next action:)/.test(line);
      box.addChild(new Text(action ? theme.fg("accent", theme.bold(line)) : line, 0, 0));
    }
    return box;
  });
  const confirm = (ctx: ExtensionContext, title: string, body: string) => host.confirm ? host.confirm(ctx, title, body) : ctx.ui.confirm(title, body);
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
  const execute = (action: (p: any, ctx: ExtensionContext, before: RespecBuilderState) => Promise<RespecBuilderState> | RespecBuilderState, allowStopped = false, repair = (p: any) => false) =>
    async (_id: string, params: any, _signal: AbortSignal | undefined, _update: any, execCtx: ExtensionContext) => {
      const ctx = host.context(execCtx);
      if (!ctx) return reply("This session cannot mutate the active project.");
      const before = state.loop?.builder;
      if (!before || (!state.loop?.active && !allowStopped)) return reply("No active respec project builder.");
      try {
        const next = await action(params, ctx, before);
        if (!commit(ctx, before, next, undefined, repair(params))) return reply("Project changed or persistence failed; no proposal was applied.");
        return reply(`Project ${next.phase}; increment ${next.cycle}. Requirements close only after independent audit.${state.loop?.active ? repair(params) ? " This obstacle is repair work, not a hold. Plan the next increment and keep building or refining in THIS turn." : "" : " Work stays paused; clear blockers and use /loop resume when ready."}`);
      } catch (error) { return reply(String(error instanceof Error ? error.message : error)); }
    };
  pi.registerTool(host.wrapTool({ name: "propose_project_requirements", label: "Draft intended project", description: "Propose desired project capabilities and observable acceptance criteria. User confirmation adopts scope; no requirement starts verified.",
    parameters: Type.Object({ requirements: Type.Array(Type.Object({ id: Type.String(), text: Type.String(), acceptance: Type.String() })) }),
    execute: execute(async (p, ctx, before) => {
      const next = adoptRespecRequirements(before, p.requirements);
      const ok = await confirm(ctx, "Confirm intended project", next.requirements.map(r => `**${r.id}: ${r.text}**\n\nDone when: ${r.acceptance}`).join("\n\n"));
      if (!ok) throw new Error("Project scope was not adopted; continue drafting from the operator's feedback.");
      return next;
    }),
  }));
  pi.registerTool(host.wrapTool({ name: "plan_project_increment", label: "Plan build increment", description: "Plan a coherent build batch mapped to open requirement ids. The adopted project scope remains intact.",
    parameters: Type.Object({ tasks: Type.Array(Type.Object({ id: Type.String(), text: Type.String(), requirementIds: Type.Array(Type.String()) })) }),
    execute: execute((p, _ctx, before) => planRespecIncrement(before, p.tasks)),
  }));
  pi.registerTool(host.wrapTool({ name: "claim_project_task", label: "Claim project task", description: "Claim a task implemented. This does not verify any project requirement.",
    parameters: Type.Object({ id: Type.String() }), execute: execute((p, _ctx, before) => claimRespecTask(before, p.id)),
  }));
  pi.registerTool(host.wrapTool({ name: "audit_project_increment", label: "Audit build increment", description: "Submit a concrete implementation claim after all batch tasks are claimed. The host runs the isolated auditor after this turn.",
    parameters: Type.Object({ claim: Type.String() }), execute: execute((p, _ctx, before) => beginRespecAudit(before, randomUUID(), p.claim)),
  }));
  pi.registerTool(host.wrapTool({ name: "block_project_requirement", label: "Record project obstacle", description: "Record an obstacle and classify kind=work for failed tests, missing evidence or implementation gaps: keep the requirement open and continue building/refining. Use kind=external only for a concrete external dependency. Only park on a dependency you cannot resolve within the authorized project work. Failed tests, missing evidence, unrun checks and unfinished implementation are work to continue, not blockers. Supply a short summary, owner, nextAction (exact command or location when relevant), expectedResult and whyAgentCannotProceed. Put long measurements in reason. Actions are shown automatically. The requirement stays unfinished and abandoned batch work is retained.",
    parameters: Type.Object({ id: Type.String(), reason: Type.String(), kind: Type.Union([Type.Literal("work"), Type.Literal("external")], { description: "work continues building/refining; external may hold only if no other open work remains" }), summary: Type.Optional(Type.String({ description: "One short sentence naming the actual obstacle, not a test report", maxLength: 240 })), owner: Type.Optional(Type.String({ description: "Person or external service that can remove this obstacle", maxLength: 160 })), nextAction: Type.String({ description: "Concrete action, with exact command or location when applicable", maxLength: 600 }), expectedResult: Type.Optional(Type.String({ description: "Observable evidence that the obstacle cleared", maxLength: 400 })), whyAgentCannotProceed: Type.Optional(Type.String({ description: "Why this cannot be resolved as ordinary authorized project work", maxLength: 400 })) }),
    execute: execute((p, _ctx, before) => {
      if (p.kind === "work") {
        if (typeof p.nextAction !== "string" || !p.nextAction.trim() || p.nextAction.trim().length > 600)
          throw new Error("Repair work needs a concrete nextAction (1–600 characters); keep investigating instead of parking.");
        return replanRespecWork(before, p.id, p.reason, p.nextAction);
      }
      if (p.kind !== "external") throw new Error("Classify kind=work to continue repairing tests, missing evidence or implementation; kind=external is only for a dependency outside authorized project work. No blocker recorded.");
      for (const [key, limit] of [["summary", 240], ["owner", 160], ["nextAction", 600], ["expectedResult", 400], ["whyAgentCannotProceed", 400]] as const) {
        if (typeof p[key] !== "string" || !p[key].trim() || p[key].trim().length > limit)
          throw new Error(`Blocker not recorded: supply a concrete ${key} (1–${limit} characters). Continue investigating and fixing ordinary test or implementation failures; do not park work merely because acceptance is unmet.`);
      }
      return blockRespecRequirement(before, p.id, p.reason, { summary: p.summary, owner: p.owner, nextAction: p.nextAction, expectedResult: p.expectedResult, whyAgentCannotProceed: p.whyAgentCannotProceed });
    }, true, p => p.kind === "work"),
  }));
  pi.registerTool(host.wrapTool({ name: "unblock_project_requirement", label: "Clear project blocker", description: "Record evidence that a blocker cleared. Paused work stays paused until explicit resume.",
    parameters: Type.Object({ id: Type.String(), reason: Type.String() }), execute: execute((p, _ctx, before) => unblockRespecRequirement(before, p.id, p.reason), true),
  }));
  pi.registerTool(host.wrapTool({ name: "propose_project_refinement", label: "Refine intended project", description: "Propose the full revised requirements with rationale. Scope removal or changed acceptance needs user confirmation; prior audit claims become stale.",
    parameters: Type.Object({ reason: Type.String(), requirements: Type.Array(Type.Object({ id: Type.String(), text: Type.String(), acceptance: Type.String() })) }),
    execute: execute(async (p, ctx, before) => {
      const next = refineRespecRequirements(before, p.requirements, p.reason);
      const ok = await (host.confirmAmendment ?? confirm)(ctx, "Confirm project scope change", `Reason: ${p.reason}\n\n**CURRENT:**\n${before.requirements.map(r => `${r.id}: ${r.text}\nDone when: ${r.acceptance}`).join("\n\n")}\n\n**PROPOSED:**\n${next.requirements.map(r => `${r.id}: ${r.text}\nDone when: ${r.acceptance}`).join("\n\n")}\n\nRemoved: ${next.scopeChanges!.at(-1)!.removedIds.join(", ") || "none"}. Changed scope requires renewed verification.`);
      if (!ok) throw new Error("Scope change declined; existing requirements and audit claim remain intact.");
      return next;
    }, true),
  }));
}

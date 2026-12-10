import { safeDiagnostic } from "./safe-diagnostic.js";
import { BLOCKED_ACTION_HEADING, MISSING_BLOCKED_ACTION, hasManualPausePrerequisite, humanCheckTime, humanTextPreview, isResumeOnlyAction } from "./human-handoff.js";
import { auditReworkOverview } from "./audit-rework-handoff.js";
import { respecAuditObservation, respecAuditStatus, respecBlockerHeadline, type RespecAuditLiveScope } from "./respec-builder-ui.js";
/**
 * pi-goal-list-loop-audit — v0.9.0
 * extensions/goal-loop-display.ts
 *
 * Pure display builders for the live TUI (status line + above-editor widget).
 * No pi imports — unit tests exercise these directly. The orchestrator calls
 * No RUNTIME imports at all: tests run under `node --experimental-strip-types`,
 * which does not rewrite `.js` → `.ts` specifiers — a value import from
 * ./goal-loop-core.js breaks the suite (type-only imports are erased, safe).
 * ctx.ui.setStatus/setWidget with whatever these return.
 */

import { truncateToWidth as tuiTruncateToWidth, visibleWidth as tuiVisibleWidth, sliceByColumn as tuiSliceByColumn } from "@earendil-works/pi-tui";
import { frameTweakSuggestion } from "./action-reminder.js";

import type { DurableDeferRecommendationInput, Goal, MainModelRecovery, PendingCompletion, State } from "./goal-loop-core.js";
import { auditVerdictLabel, auditLifecycleLine, auditLifecycleProjection, auditPhaseOwnsAttempt, bucketSilentMs, buildDurableDeferRecommendation, compactDisplayText, fmtDuration, formatMainModelRecoveryStatus, headLifesign, isMonitorGoal, isPersistenceDegraded, isSettlingClaim, lastPersistenceFailure, sanitizeDisplayText, sanitizeProviderAuditReport, sanitizeProviderDisplayText, stripThinkBlocks, tweakSuggestionTruncated, type LifesignRow } from "./goal-loop-core.js";

export { isMonitorGoal };
import { HELD_ON_RESTORE, type LoopState } from "./goal-loop-forever.js";
import { RESUMABLE_STOP } from "./goal-loop.js";
import { respecCoverage } from "./respec-builder.js";
import { sanitizePauseProse } from "./quota-retry.js";
import { formatCompletionAuditParkCause } from "./completion-audit-park.js";
import { normalizeFindingLead } from "./finding-lead.js";
import { auditorSurfaceSuppressed } from "./loops/goal-auditor-surface.js";
import { isCompactionRecoveryHold, compactionResumeAction } from "./compaction-resume.js";
import { stateWorkView, type WorkView, type WorkActivity } from "./work-lifecycle.js";
import { projectUiStatus, type UiStatus, type UiStatusContext } from "./ui-status.js";
import { compactionStatusText } from './compaction-status.js';
import { sameModelRetryDeadline } from './main-model-recovery.js';

/** v0.34.57 (OPEN-ISSUES bug #1.8 / tasklist item #2): the MAIN host is
 * NEVER detached — it is always SUPERVISING, regardless of any handle state.
 * The DETACHED label belongs exclusively to the AUDITOR worker (which runs
 * in a separate process). This constant is the one-line guard: every MAIN
 * host render in this module MUST use this label. See
 * DETACHED-WORKER-HUD-RECONCILIATION-2026-08-05.md §3 ("Current MAIN is not
 * detached"). */
export const MAIN_HOST_LABEL = "MAIN HOST · SUPERVISING";

/** v0.28.17: a loop parked by the session-restore gate (was active when the
 * last session ended). Held loops must stay VISIBLE — before, only
 * state.loop?.active rendered anything and a reload made the loop vanish
 * from the always-on UI (user report 2026-07-29: "loops are the most
 * immature").
 * v0.39.36 (audit RESUMABLE_STOP-vs-display finding): RESUMABLE_STOP in
 * extensions/goal-loop.ts promises /loop resume for plateau, stuck,
 * stalled, bound, metric-never-moved, zero-stream, user-paused and
 * branch-changed prefixes; this predicate now mirrors the slash-side
 * promise so a resumable stop is never rendered as a vanished loop.
 * Main-model recovery / provider-errors prefixes are subsumed by
 * RESUMABLE_STOP. */
function heldLoop(state: State): LoopState | undefined {
  const l = state.loop;
  if (!l || l.active) return undefined;
  if (RESUMABLE_STOP(l.stopReason)) return l;
  // Max-iterations stays refinable too: same parity contract as the
  // shared predicate, kept inline so the display never reaches into the
  // loop module to read builder state for the suffix overlay.
  if (l.builder && l.stopReason?.startsWith("max iterations reached")) return l;
  return undefined;
}

// ---- formatters ----

export function fmtElapsed(ms: number): string {
  // D10: non-finite input rendered "NaNh NaNm" — clamp to zero.
  if (!Number.isFinite(ms)) ms = 0;
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  // Seconds stay visible up to the hour: the elapsed counter is the
  // liveness signal — minute-only granularity looks frozen on a 1s tick.
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  // v0.39.22: day granularity past 24h — a 15-day stalled audit reads
  // "15d 00h", not "360h 00m". Only affects renders past a day.
  const d = Math.floor(h / 24);
  return `${d}d ${String(h % 24).padStart(2, "0")}h`;
}

export function fmtTokens(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

export function truncate(s: string, max: number): string {
  // Audit 2026-09-06: cell-aware, code-point walk — char slicing overran
  // budgets on CJK/emoji and could split surrogate pairs. (pi-tui's
  // truncateToWidth was tried first but wraps the ellipsis in ANSI resets
  // even for plain text, polluting ledger/chat/prompt consumers.)
  return truncateCells(compactDisplayText(s), max);
}

/** Cell-aware truncation that never emits ANSI codes. Whole string is
 * returned untouched when it already fits; otherwise code points (never
 * surrogate halves) accumulate to max-1 cells plus an ellipsis. */
export function truncateCells(s: string, max: number): string {
  if (tuiVisibleWidth(s) <= max) return s;
  const budget = Math.max(0, max - 1);
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = tuiVisibleWidth(ch);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** Clause-aware objective shortening for the card head. A raw character cut
 * ends objectives mid-word ("…restyle the …") which reads as a clipped
 * card rather than a summary (field 2026-09-08 220808). When the text
 * overruns, prefer cutting at the last clause boundary (: ; · — – ( [)
 * inside the budget so the head reads as an intentional summary; fall back
 * to the character cut when no boundary clears the floor. Display-only. */
export function truncateObjective(s: string, max: number): string {
  const clean = compactDisplayText(s);
  if (tuiVisibleWidth(clean) <= max) return clean;
  if (max <= 1) return truncateCells(clean, max);
  const budget = max - 1;
  const floor = Math.max(16, Math.floor(budget * 0.4));
  let out = "";
  let w = 0;
  let boundaryLen = -1;
  for (const ch of clean) {
    const cw = tuiVisibleWidth(ch);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
    // Keep the boundary in UTF-16 units because the final slice uses the
    // same units; emoji before the boundary must not shift the clause cut.
    if (/[:;·—–(\[]/.test(ch)) boundaryLen = out.length;
  }
  if (boundaryLen > 0) {
    const cut = out.slice(0, boundaryLen).replace(/[:;·—–(\[\s]+$/u, "");
    if (tuiVisibleWidth(cut) >= floor) return `${cut}…`;
  }
  return `${out}…`;
}

function displayPauseReason(reason: string): string {
  return compactDisplayText(sanitizeProviderDisplayText(reason));
}

/** Objectives are stored verbatim, but the glance card is a plain-text
 * surface. Remove the common Markdown emphasis/code wrappers that otherwise
 * turn a long objective into noisy `**...**` and backtick litter. This is a
 * display-only projection; prompts, archives, and state keep the original. */
function displayObjective(objective: string): string {
  return compactDisplayText(objective)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`\n]*)`/g, "$1")
    // v0.38.30 audit: strip the remaining common single-line wrappers so the
    // glance card keeps its plain-text promise (headers, quotes, links,
    // single-emphasis). Display-only; prompts/archives/state keep verbatim.
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1");
}

/** v0.33.1: painted strings measure by their terminal-cell width. */
function visibleLen(s: string): number {
  return tuiVisibleWidth(s);
}

/** v0.33.0: 5-cell meter with a rounding guard (command-code's rule — never
 * shows empty or full unless the value truly is 0 or 1). */
export function meter(frac: number, cells = 5): string {
  if (!Number.isFinite(frac) || frac <= 0) return "▱".repeat(cells);
  if (frac >= 1) return "▰".repeat(cells);
  let filled = Math.round(frac * cells);
  if (filled === 0) filled = 1;
  if (filled === cells) filled = cells - 1;
  return "▰".repeat(filled) + "▱".repeat(cells - filled);
}

/** v0.33.0: one finished tool call, for the slim card's "last action" line.
 * v0.34.124: `at` — epoch when the result landed — lets the card drop
 * entries from a PREVIOUS goal (the ring outlived a goal change and
 * showed the old goal's `✓ complete_goal (0s)` on the new goal's card
 * for 14 minutes; note.md 221249). */
export interface RecentActionDisplay {
  name: string;
  arg?: string;
  ms: number;
  ok: boolean;
  at?: number;
}

/** v0.33.0: widget extras — the refire streak plus the recent-action feed. */
export type GoalDisplayActivity = "active" | "awaiting-first-turn" | "working" | "busy" | "queued" | "monitoring" | "idle";

export interface ModelProvenanceDisplay {
  /** The model currently selected in the live Pi session. */
  selected?: string;
  /** The primary model reference selected for the supervised work. */
  primary?: string;
  /** Whether the primary is an explicit pin or inherited from the session. */
  primarySource?: "pinned" | "inherited";
  /** Ordered backup references available to the main-model recovery policy. */
  fallbackRefs?: string[];
  /** References rejected by the explicit forbidden-model gate. */
  skippedForbiddenRefs?: string[];
  /** Model reference observed at the current main-host turn boundary. */
  handledTurn?: string;
  /** Model reference currently executing the detached audit, if any. */
  handledAudit?: string;
  /** Candidate provenance for the detached audit (setting/fallback/session). */
  handledAuditSource?: string;
}

export interface WidgetExtras {
  respecAuditLiveScope?: RespecAuditLiveScope;
  /** Shared evidence projection supplied by the admitted runtime adapter. */
  uiStatusContext?: UiStatusContext;
  stalls?: number;
  recent?: RecentActionDisplay[];
  /** v0.35.29 (issue #15): one tracked-subagent snapshot projected into a
   * compact summary plus detailed widget rows. The detached auditor stays
   * on its own verification surface. */
  agents?: { line?: string; lines?: string[] };
  /** v0.39.61: does the main-model recovery marker still have work waiting on
   * it? Supplied by the runtime adapter (which owns the ownership model) so this
   * pure renderer never imports state machinery. Absent means "unknown" — the
   * card then does NOT render, because a recovery card for finished work is the
   * note.md complaint and silence is the safe default. */
  recoveryHasLiveOwner?: boolean;
  /** v0.38.23: raw tracked rows for the head lifesign (evidence readout +
   * breathing glyph). Ephemeral like everything in extras — the head
   * derives bands from these, never from wall-clock guesses. */
  agentRows?: LifesignRow[];
  /** Ephemeral host-session projection; never persisted as goal state. */
  activity?: GoalDisplayActivity;
  /** Last real host stream activity, excluding timer/UI ticks. */
  lastActivityAt?: number;
  /** Last stream event used as proof for the live-work indicator. */
  lastStreamActivityAt?: number;
  /** v0.34.124: an accepted continuation dispatch is pending — pi has the
   * follow-up but has not started the turn (the QUEUED "why"; note.md
   * 221249 "time ticking but nothing else"). */
  turnPending?: boolean;
  /** v0.34.66: final-only gate for the auditor's streamed report. Default
   * on: the widget hides the live per-token tail while the detached worker
   * streams, showing the text once the verdict lands (note.md #4 — "auditor
   * words one by one"). false = live tail. */
  auditorSilent?: boolean;
  /** v0.34.86: intermediate progress-signal gate for silent audits. Default
   * on: the phase label ("reading source…" / "writing report…") and the
   * report byte-counter render while the prose tail is muted. false =
   * the plain timer-only card (the pre-v0.34.86 silent look). */
  auditorProgressSignals?: boolean;
  /** Compact live audit HUD; detailed history remains in /goal status. */
  compactAuditCard?: boolean;
  /** v0.39.x (the stuck-question clock): when `decisionAutoSelectMinutes` is
   * armed and the recommended option may be adopted, the ONE line that says
   * so ("auto-answers with option N in Xm unless you decide first"). Resolved
   * at render contact by the caller — this module keeps zero runtime imports,
   * so the classification lives in decision-auto-select.ts. */
  decisionAutoSelectLine?: string;
  /** Physical widget height budget; bounded independently from terminal width. */
  maxWidgetLines?: number;
  /** Effective global main-model backup order for truthful recovery HUDs. */
  mainModelFallbacks?: string[];
  mainModelSameModelRetries?: number;
  /** Live ephemeral evidence; a durable retry timestamp is not a timer. */
  mainModelRecoveryRuntime?: import('./goal-loop-core.js').MainModelRecoveryRuntime;
  /** v0.38.44 (field 20260909_161057): precomputed status-tail version
   * segment (`· v<running>` plus the update nudge when the cache proves
   * the registry is ahead). Resolved at render contact by the caller —
   * this module keeps zero runtime imports, so the pure compare/nudge
   * logic lives in glla-update-check.ts. */
  versionTail?: string;
  /** Optional version on the card's last row, when it fits. */
  cardVersionTail?: string;
  /** Truthful model-selection provenance for the active goal card/footer. */
  modelProvenance?: ModelProvenanceDisplay;
  /** Deterministic durable-vs-defer decision surface. Kept optional so the
   * ordinary goal card remains unchanged; callers that have explicit
   * recommendation facts get the same semantic plaque order as the prompt. */
  durableDeferRecommendation?: DurableDeferRecommendationInput;
  /** v0.35.15: the most recent ended auditor quiet stretch (runtime only,
   * never persisted). The footer shows "silent Xm then resumed" while it is
   * fresh so a silence the user missed stays visible afterwards. */
  auditorQuietStretch?: { ms: number; endedAt: number };
}

/**
 * Word-wrap to `width`, capped at `maxLines` (v0.27.1). A pause is the one
 * state where the FULL text matters — the reason often carries a decision
 * the user must make (dedup choices, impossible-verdict narrowing), and a
 * 60-char truncate hid it. Over-long words are hard-split; when the cap
 * cuts content the last line ends with "…" (the pause-time notification
 * and /goal status always carry the full text).
 */
export function wrap(s: string, width: number, maxLines: number): string[] {
  const norm = compactDisplayText(s);
  const words = norm.split(" ").filter(Boolean);
  const all: string[] = [];
  let cur = "";
  for (let w of words) {
    const next = cur ? `${cur} ${w}` : w;
    // Audit 2026-09-06: compare terminal cells, not JS chars — CJK/emoji
    // words previously packed past the budget and broke line-break math.
    if (tuiVisibleWidth(next) <= width) { cur = next; continue; }
    if (cur) all.push(cur);
    // Column-based hard split (surrogate/wide-safe); the chunk is an exact
    // string prefix of w, so slice() recovers the remainder losslessly.
    while (tuiVisibleWidth(w) > width) {
      const chunk = tuiSliceByColumn(w, 0, width);
      if (!chunk) break;
      all.push(chunk);
      w = w.slice(chunk.length);
    }
    cur = w;
  }
  if (cur) all.push(cur);
  if (all.length === 0) all.push("");
  if (all.length <= maxLines) return all;
  const out = all.slice(0, maxLines);
  // The last kept line already fits within width — truncate() would leave it
  // unmarked, so force the ellipsis to signal "more in /goal status".
  // The last kept line already fits within width — truncateCells would
  // leave it unmarked, so force the ellipsis to signal "more in
  // /goal status" (truncateCells, not pi-tui's truncateToWidth: the
  // latter appends ANSI resets even to plain text).
  const capped = out[maxLines - 1]!;
  out[maxLines - 1] = tuiVisibleWidth(capped) < width ? `${capped}…` : truncateCells(capped, width);
  return out;
}

/**
 * Width-aware truncation budget (v0.22.2). The hardcoded caps are FLOORS for
 * narrow terminals; when the terminal is wider, lines may use the available
 * width instead of being cut at a fixed ~60 chars (pi-tasks truncates at
 * tui.terminal.columns — match that behavior). `prefixCols` is the visible
 * width of the static prefix on the line. String-array widgets are rendered by
 * pi's Text component with one cell of left and right padding, so reserve both
 * cells here; otherwise a final word can wrap onto an unexpected extra line.
 */
const WIDGET_HORIZONTAL_MARGIN = 2;

/**
 * v0.39.46 (audit item 2): fold card facts WITHOUT letting the terminal clip
 * them mid-fact. The final layout pass truncates every line to the content
 * width, so a state chip can be clipped if it is appended without measuring.
 *
 * Facts are packed onto as few rows as fit; when they do not all fit they
 * spill onto `│  ` continuation rows instead of being truncated, because a
 * half-rendered state chip is worse than an extra row. Each
 * fact is atomic: it either appears whole or moves to the next row.
 */
function appendFactsToCard(
  lines: string[],
  lastIndex: number,
  lastLine: string,
  prefix: string,
  facts: string[],
  theme: DisplayTheme | undefined,
  width: number | undefined,
): void {
  const dim = (text: string) => paint(theme, 'dim', uiSafeText(text));
  const sep = ` ${paint(theme, 'dim', '·')} `;
  const sepWidth = 3;
  const contentWidth = width !== undefined && width > 0
    ? Math.max(1, width - WIDGET_HORIZONTAL_MARGIN)
    : Number.MAX_SAFE_INTEGER;
  const rowPrefixWidth = 3; // `├─ ` / `└─ ` / `│  `
  const bodyWidth = Math.max(1, contentWidth - rowPrefixWidth);
  // Rows carry a `cont` flag: a row that continues the previous fact renders
  // with the `│  ` indent so the tree does not claim a new sibling item.
  const rows: Array<{ text: string; cont: boolean }> = [];
  // The closer is normalized after folding, so any final tree row is eligible.
  const canAppend = prefix === '└─ ' || prefix === '├─ ' || prefix === '│  ' || prefix === '│ ';
  let used = canAppend ? tuiVisibleWidth(stripAnsi(lastLine)) + sepWidth : rowPrefixWidth;
  let cur = '';
  let curCont = false;
  const flush = () => {
    if (cur.length > 0) rows.push({ text: cur, cont: curCont });
    cur = '';
    curCont = false;
    used = rowPrefixWidth;
  };
  // Greedy word wrap of ONE fact into bodyWidth-sized pieces. A word wider
  // than the whole body is the only case that is cut, and it is marked so the
  // reader knows it was truncated rather than complete.
  const wrapFact = (fact: string): string[] => {
    const out: string[] = [];
    let line = '';
    for (const word of fact.split(' ')) {
      const candidate = line ? `${line} ${word}` : word;
      if (tuiVisibleWidth(candidate) <= bodyWidth) { line = candidate; continue; }
      if (line) { out.push(line); line = ''; }
      if (tuiVisibleWidth(word) <= bodyWidth) { line = word; continue; }
      let chunk = '';
      for (const ch of word) {
        if (tuiVisibleWidth(chunk + ch) > bodyWidth - 1) break;
        chunk += ch;
      }
      out.push(`${chunk}…`);
    }
    if (line) out.push(line);
    return out.length > 0 ? out : [fact];
  };
  for (const fact of facts) {
    // Fits on the current row with a separator?
    const joining = cur.length > 0;
    const fitsHere = used + (joining ? sepWidth : 0) + tuiVisibleWidth(fact) <= contentWidth;
    if (fitsHere) {
      cur = joining ? `${cur}${sep}${fact}` : fact;
      used += (joining ? sepWidth : 0) + tuiVisibleWidth(fact);
      continue;
    }
    flush();
    const singleFits = rowPrefixWidth + tuiVisibleWidth(fact) <= contentWidth;
    if (singleFits) {
      cur = fact;
      used = rowPrefixWidth + tuiVisibleWidth(fact);
      continue;
    }
    // Too long for one row: wrap it across rows instead of clipping it.
    const parts = wrapFact(fact);
    cur = parts[0]!;
    used = rowPrefixWidth + tuiVisibleWidth(cur);
    for (const part of parts.slice(1)) {
      flush();
      cur = part;
      curCont = true;
      used = rowPrefixWidth + tuiVisibleWidth(cur);
    }
  }
  flush();
  if (rows.length === 0) return;
  const emit = (row: { text: string; cont: boolean }, glyph: string) =>
    lines.push(`${paint(theme, 'dim', glyph)}${dim(row.text)}`);
  // v0.39.49 (field Screenshot_20261024_103546): some card bodies indent their
  // rows with plain spaces and use NO tree glyphs at all (judgment/plaque rows
  // on the durable-vs-defer card). Emitting `└─ v0.39.47` after such a body
  // produced a closer that closes nothing — it read as a broken, truncated
  // card. Match the body's own style: if no row in the card uses a tree glyph,
  // the fact becomes a plain indented row like its siblings.
  const bodyUsesTreeGlyphs = lines.some((line) => /^[│├└]/.test(stripAnsi(line)));
  if (!bodyUsesTreeGlyphs && !canAppend) {
    const indent = /^ +\S/.test(stripAnsi(lines[lines.length - 1] ?? ""))
      ? (stripAnsi(lines[lines.length - 1]!).match(/^( +)/)?.[1] ?? "  ")
      : "  ";
    rows.forEach((row) => lines.push(`${indent}${dim(row.text)}`));
    return;
  }
  if (canAppend) {
    lines[lastIndex] = `${lastLine}${sep}${dim(rows[0]!.text)}`;
    rows.slice(1).forEach((row, i, rest) => {
      emit(row, row.cont ? '│  ' : (i === rest.length - 1 ? '└─ ' : '├─ '));
    });
    return;
  }
  rows.forEach((row, i) => {
    const last = i === rows.length - 1;
    emit(row, row.cont && i > 0 ? '│  ' : (last ? '└─ ' : '├─ '));
  });
}

function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, '');
}

// v0.38.55: WORKER_TEXT_SPACER retired — the NBSP "breathing room" row
// rendered as a stray blank line in the card (Screenshot 20260914). The
// tree glyphs already structure observations → closing line; no spacer.

function budgetFor(width: number | undefined, prefixCols: number, floor: number): number {
  if (!width || width <= 0) return floor;
  // v0.38.30 audit: clamp to the available width (narrow terminals used to
  // get the floor, so the inner truncate no-opped and the outer hard-cut
  // sliced mid-token). Floor applies only when width is unknown; otherwise
  // the available width wins with a small absolute minimum to avoid junk.
  return Math.max(10, width - WIDGET_HORIZONTAL_MARGIN - prefixCols);
}

function uniqueModelRefs(refs: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of refs ?? []) {
    if (typeof value !== "string") continue;
    const ref = value.trim();
    if (!ref || seen.has(ref.toLowerCase())) continue;
    seen.add(ref.toLowerCase());
    out.push(ref);
  }
  return out;
}

/**
 * Keep model selection provenance on the same always-visible card as the
 * goal. These are projections of observed/configured refs, not a guess from
 * elapsed time: the primary source is explicit, forbidden refs stay visible
 * as skipped, and the handled refs are separate from the configured order.
 */
function modelSourceLabel(source: string): string {
  const key = source.trim().toLowerCase();
  if (key === "setting" || key === "pinned" || key === "auditor-pin") return "pinned";
  if (key === "session" || key === "session-fallback") return "inherited from session";
  if (key.includes("fallback")) return "fallback";
  return source.trim();
}

function compactMainModelRecoveryLine(recovery: MainModelRecovery | undefined, configuredBackups: string[] = [], now = Date.now(), width?: number, selectedRef?: string): string | undefined {
  if (!recovery || !recovery.primary.trim()) return undefined;
  // v0.38.30 audit: width-aware inner budgets (fixed 48/56 silently dropped
  // the attempts/skipped tail at narrow widths when the outer hard-cut ran).
  const primary = recovery.primary.trim();
  const current = selectedRef?.trim() || recovery.active?.trim() || primary;
  const backups = uniqueModelRefs(configuredBackups).slice(0, 10);
  const chain = [primary, ...backups];
  const currentIndex = chain.findIndex((ref) => ref.toLowerCase() === current.toLowerCase());
  const selected = currentIndex === 0
    ? "primary"
    : currentIndex > 0
      ? `backup ${currentIndex}/${backups.length}`
      : "fallback";
  const retryMs = recovery.retryAt ? Date.parse(recovery.retryAt) - now : Number.NaN;
  const probeMs = recovery.primaryProbeAt ? Date.parse(recovery.primaryProbeAt) - now : Number.NaN;
  const phase = recovery.manualResumeRequired
    ? "manual hold"
    : recovery.pendingModelSwitch
      ? `switching → ${truncate(recovery.pendingModelSwitch, budgetFor(width, 20, 48))}`
      : Number.isFinite(retryMs)
        ? retryMs <= 0 ? "retry overdue; execution unconfirmed" : `retry scheduled in ${fmtElapsed(retryMs)}`
        : recovery.primaryProbeInFlight
          ? "primary probe pending"
          : Number.isFinite(probeMs)
            ? probeMs <= 0 ? "primary probe overdue; execution unconfirmed" : `primary probe scheduled in ${fmtElapsed(probeMs)}`
            : `${selected} selected`;
  const attempted = recovery.attempted?.length ?? 0;
  const skipped = recovery.skipped?.length ?? 0;
  const hasEpisode = !!recovery.manualResumeRequired
    || !!recovery.pendingModelSwitch
    || Number.isFinite(retryMs)
    || Number.isFinite(probeMs)
    || !!recovery.primaryProbeInFlight
    || recovery.attempts > 0
    || attempted > 1
    || skipped > 0
    || currentIndex !== 0;
  // A recovery object can briefly survive the successful primary selection.
  // Do not label that normal state as an incident, but keep the selected model
  // on the card when no separate provenance row is available.
  if (!hasEpisode) return `model: ${truncate(current, budgetFor(width, 12, 56))} · primary`;
  const history = [
    recovery.attempts > 0 ? `attempts ${recovery.attempts}` : "",
    skipped > 0 ? `skipped ${skipped}` : "",
  ].filter(Boolean);
  return `recovery: ${phase} · ${selected} ${truncate(current, budgetFor(width, 20, 48))}${history.length > 0 ? ` · ${history.join(" · ")}` : ""}`;
}

function modelProvenanceLines(provenance: ModelProvenanceDisplay | undefined, width?: number): string[] {
  if (!provenance) return [];
  const selected = provenance.selected?.trim();
  const primary = typeof provenance.primary === "string" ? provenance.primary.trim() : "";
  const showSelected = !!selected && provenance.primarySource !== "pinned" && selected.toLowerCase() !== primary.toLowerCase();
  const fallbacks = uniqueModelRefs(provenance.fallbackRefs);
  const skipped = uniqueModelRefs(provenance.skippedForbiddenRefs);
  const handledTurn = typeof provenance.handledTurn === "string" ? provenance.handledTurn.trim() : "";
  const handledTurnNews = !!handledTurn && handledTurn.toLowerCase() !== (selected || primary).toLowerCase();
  const handledAudit = typeof provenance.handledAudit === "string" ? provenance.handledAudit.trim() : "";
  // The card sits just above pi's own status line, which already names the
  // session model. A lone `model: primary X · inherited from session` row
  // restates that indicator for zero new information while deepening the
  // tree (field 2026-09-08 220808). Show the block only when it carries
  // news: a pinned selection, fallbacks, skips, or a failover that
  // handled work. `/goal status` keeps the full chain regardless.
  if (!showSelected && primary && provenance.primarySource !== "pinned" && fallbacks.length === 0 && skipped.length === 0 && !handledTurnNews && !handledAudit) return [];
  const budget = budgetFor(width, 3, 60);
  const lines: string[] = [];
  if (showSelected) {
    lines.push(`model: current ${truncate(selected, budget)}`);
  } else if (primary) {
    const source = provenance.primarySource === "pinned" ? "pinned" : "inherited from session";
    lines.push(`model: primary ${truncate(primary, budget)} · ${source}`);
  }
  if (fallbacks.length > 0) lines.push(`fallbacks: ${truncate(fallbacks.join(" → "), budget)}`);
  if (skipped.length > 0) lines.push(`skipped forbidden: ${truncate(skipped.join(", "), budget)}`);
  // A normal turn is handled by the configured primary model. Repeating the
  // same ref immediately below it adds no information and, when it is the
  // last row, leaves a misleading continuation glyph in the card. Keep the
  // row only when a recovery/failover actually handled the turn.
  if (handledTurnNews) {
    lines.push(`handled turn: ${truncate(handledTurn, budget)}`);
  }
  if (handledAudit) {
    const source = provenance.handledAuditSource?.trim() ? modelSourceLabel(provenance.handledAuditSource) : "";
    const via = source ? ` · via ${truncate(source, 24)}` : "";
    lines.push(`handled audit: ${truncate(handledAudit, Math.max(16, budget - via.length))}${via}`);
  }
  return lines;
}

/**
 * Inspectable UI projection for the durable-vs-defer recommendation path.
 * This deliberately renders the semantic plaque order returned by the core
 * decision helper rather than searching policy prose for words. It is also
 * used by the active goal card when explicit recommendation facts are passed
 * through WidgetExtras, making the regression fixture exercise real UI code.
 */
export function buildDurableDeferDecisionLines(input: DurableDeferRecommendationInput, width?: number): string[] {
  const recommendation = buildDurableDeferRecommendation(input);
  const deferLabel = `${recommendation.deferCount} prior defer recommendation${recommendation.deferCount === 1 ? "" : "s"}`;
  return [
    `judgment: ${deferLabel} · durable action evaluated first`,
    ...recommendation.plaques.map((plaque, index) => {
      const prefix = `${index + 1}. ${plaque.title} — `;
      const marker = plaque.recommended ? " ◂ recommended" : "";
      // Reserve room for the recommendation marker and the outer tree prefix
      // so a normal 80-column production widget cannot truncate away the
      // fact that the durable plaque is the selected action.
      // Recommendation bodies are durable facts, but the glance card is not
      // the command's full report. A wide terminal used to turn these plaques
      // into sentence-length banners and crowd out the actual work state;
      // /goal status retains the complete text.
      const bodyCap = plaque.kind === "durable" ? 96 : 72;
      const bodyBudget = width && width > 0
        ? Math.max(8, Math.min(bodyCap, width - WIDGET_HORIZONTAL_MARGIN - 3 - visibleLen(prefix) - visibleLen(marker)))
        : Math.min(bodyCap, budgetFor(width, 3, 60));
      return `${prefix}${truncate(plaque.body, bodyBudget)}${marker}`;
    }),
    `selected: ${recommendation.choice}${recommendation.choice === "inline" ? " (durable fix)" : " (reversible workaround)"}`,
  ];
}

// ---- semantic colors (optional; tests call without a theme → plain strings) ----

export type DisplayColor = "accent" | "success" | "warning" | "error" | "text" | "muted" | "dim";
export interface DisplayTheme {
  fg(color: DisplayColor, text: string): string;
  bold?(text: string): string;
}
export const paint = (theme: DisplayTheme | undefined, color: DisplayColor, text: string): string => (theme ? theme.fg(color, text) : text);

/**
 * A live-work capsule is only rendered in the persistent status bar when the
 * host/worker supplied real activity evidence. It is deliberately not tied
 * to elapsed time alone: a durable active state can outlive a dead or merely
 * queued turn. The stream age beside it is the evidence freshness signal.
 *
 * The pulse is a liveness accent, not a progress meter. It is only reachable
 * after real stream/tool evidence has been observed, and it never claims a
 * completion percentage or remaining-work estimate.
 */
const LIVE_SIGNAL_FRAMES = [
  "▁▂▄▆█▆",
  "▂▄▆█▆▄",
  "▄▆█▆▄▂",
  "▆█▆▄▂▁",
  "█▆▄▂▁▂",
  "▆▄▂▁▂▄",
  "▄▂▁▂▄▆",
  "▂▁▂▄▆█",
] as const;
const LIVE_SIGNAL_FRAME_MS = 750;

function liveSignalFrame(now: number): string {
  const index = Math.floor(Math.max(0, now) / LIVE_SIGNAL_FRAME_MS) % LIVE_SIGNAL_FRAMES.length;
  return LIVE_SIGNAL_FRAMES[index]!;
}

function paintLiveSignal(frame: string, theme?: DisplayTheme): string {
  if (!theme) return frame;
  return Array.from(frame).map((cell) => {
    const color: DisplayColor = cell === "█" ? "success" : cell === "▁" ? "muted" : "accent";
    return paint(theme, color, cell);
  }).join("");
}

function activityBadge(label: string, now: number, theme?: DisplayTheme): string {
  const parts = label.split(" · ").map((part) => {
    const color: DisplayColor = part === "LIVE" ? "success" : part === "WORKING" ? "accent" : "accent";
    return paint(theme, color, part);
  });
  const separator = paint(theme, "dim", " · ");
  const signal = paintLiveSignal(liveSignalFrame(now), theme);
  return `${paint(theme, "dim", "[")}${signal}${paint(theme, "dim", " ")}${parts.join(separator)}${paint(theme, "dim", "]")}`;
}
function activityStateBadge(label: string, theme: DisplayTheme | undefined, color: DisplayColor): string {
  return paint(theme, color, `[${label}]`);
}

/** Shared state marker for host-bearing loop and goal projections. The LIVE
 * marker is reserved for fresh stream/tool evidence; every other label is a
 * static state so a stalled provider cannot look productive. */
function activityStatusMarker(activity: GoalDisplayActivity | undefined, now: number, theme?: DisplayTheme): string | undefined {
  switch (activity) {
    case "working": return activityBadge("LIVE · WORKING", now, theme);
    case "busy": return activityStateBadge("BUSY", theme, "warning");
    case "queued": return activityStateBadge("⏳ QUEUED", theme, "accent");
    case "monitoring": return activityStateBadge("👁 MONITORING", theme, "dim");
    case "idle": return activityStateBadge("IDLE", theme, "warning");
    case "awaiting-first-turn": return activityStateBadge("AWAITING FIRST TURN", theme, "warning");
    case "active": return activityStateBadge("ACTIVE", theme, "accent");
    default: return undefined;
  }
}

/** Pause reasons that mean "something broke", not "waiting on the user". */
const ERROR_PAUSE = /token limit|stalled|infra|auditor.*fail/i;
const pauseIsError = (g: Goal): boolean => ERROR_PAUSE.test(g.pauseReason ?? "");

/** v0.28.22: the rendering class of a pause — declared kind wins; legacy
 * pauses (no kind) fall back to the error-regex so old states still
 * classify sensibly. */
type PauseKind = "decision" | "error" | "wait" | "blocked" | "standby";
const pauseKind = (g: Goal): PauseKind | undefined => g.pauseKind ?? (pauseIsError(g) ? "error" : undefined);

/** 2026-09-16 truthful pause ownership: a wait is a GLLA-supervised retry
 * only when durable recovery evidence exists (a stored claim or a recovery
 * episode). A bare timed pause written by pause_goal is a DELIBERATE USER
 * WAIT — the user owns the resume; labeling it "auto-retrying / recovery
 * timer" claimed supervision that does not exist. Absent evidence stays
 * user-owned (absent stays absent). */
function isSupervisedWait(g: Goal): boolean {
  return !!g.pendingCompletion || !!g.recoveryEpisodeKey;
}

/** A released completion claim is infrastructure debt, not a semantic verdict.
 * Keep the MAIN/worker roles explicit so a dead detached auditor cannot make
 * the host look detached or leave the user staring at an indefinite wait. */
function isCompletionAuditNoVerdict(g: Goal): boolean {
  return g.status === "paused"
    && !!g.pendingCompletion
    && g.pendingCompletion.phase === "recovery-pending"
    && /audit|verdict/i.test(g.pauseReason ?? "");
}

/** Recovery display is intentionally generic. Pause-rendering classifies by
 * pauseKind (decision / error / wait / blocked) and uses one
 * `auto-retrying · next probe in X` surface for retry-class pauses. Bounded
 * diagnostics remain in durable state and the ledger; cards do not guess a
 * provider-side reason. */

/** Active goals can carry an operational warning while the agent is being
 * re-engaged. Do not render those as an ordinary green `active` card: a
 * failed detached auditor is not progress, and a missing turn-start proof is
 * not work. A disapproval or regression-shield rejection is different:
 * the claim WAS evaluated, so never call either one "no verdict". */
interface ActiveAttention {
  label: string;
  color: DisplayColor;
  detail: string;
  /** A concise, durable excerpt survives when the continuation turn never starts. */
  feedback?: string;
  rework?: ReturnType<typeof auditReworkOverview>;
}

interface LatestAuditFeedback {
  label: "completion review disapproved" | "regression shield";
  text: string;
  rework?: ReturnType<typeof auditReworkOverview>;
}

function latestAuditFeedback(g: Goal): LatestAuditFeedback | undefined {
  if (auditorSurfaceSuppressed(g.id)) return undefined;
  const verdict = [...(g.auditHistory ?? [])].reverse().find((entry) =>
    (entry.disapproved || (entry.approved && entry.regressionShieldPassed === false))
    && typeof entry.report === "string"
    && entry.report.trim().length > 0,
  );
  if (!verdict?.report) return undefined;
  // Keep the actionable tail when the report has one. Verdict markers alone
  // are not feedback; naming that explicitly is better than rendering a
  // blank-looking disapproval card.
  const safeReport = sanitizeProviderAuditReport(verdict.report);
  const requiredFixes = safeReport.match(/(?:^|\n)\s*(?:#{1,6}\s*)?required fixes\b[\s\S]*/i)?.[0];
  const report = sanitizeDisplayText(requiredFixes ?? safeReport.slice(-320))
    .replace(/<\/?(?:approved|disapproved|impossible)(?:\s[^>]*)?\s*\/?>(?:\s*)/gi, "")
    .trim();
  if (!report) return undefined;
  const rework = verdict.disapproved ? auditReworkOverview(safeReport) : undefined;
  return {
    label: verdict.disapproved ? "completion review disapproved" : "regression shield",
    // Dedicated interrupted/detailed renderers retain their required-fixes
    // excerpt. Only the compact live-work card uses the human projection.
    text: truncate(report, 320),
    rework,
  };
}

/** v0.38.7 (note.md Next: reload recovery + progress signal): durable
 * verdict tally — disapproval count + last-verdict age from auditHistory.
 * After a reload the in-memory auditor progress is gone; the stored
 * verdicts are what answers "are we progressing?". Classification goes
 * through auditVerdictLabel so a shield-blocked approval is never counted
 * as a disapproval and an infra error is never counted as a verdict. */
export interface AuditorVerdictTally {
  total: number;
  approvals: number;
  disapprovals: number;
  lastAt: number | null;
  lastLabel: string | null;
}
export function auditorVerdictTally(history: Goal["auditHistory"], now = Date.now()): AuditorVerdictTally {
  const entries = Array.isArray(history) ? history : [];
  let approvals = 0;
  let disapprovals = 0;
  for (const v of entries) {
    const label = auditVerdictLabel(v);
    if (label === "approved") approvals++;
    else if (label === "disapproved") disapprovals++;
  }
  const last = entries[entries.length - 1];
  const lastMs = last ? Date.parse(last.at) : Number.NaN;
  // v0.38.45 audit: `now` earns its parameter slot — a future lastAt
  // (clock skew) suppresses the age instead of printing "0s ago" via
  // fmtElapsed's clamp, matching auditorLastActivity's handling.
  const lastOk = last && Number.isFinite(lastMs) && (lastMs as number) <= now;
  return {
    total: entries.length,
    approvals,
    disapprovals,
    lastAt: lastOk ? (lastMs as number) : null,
    lastLabel: last ? auditVerdictLabel(last) : null,
  };
}
/** Compact tally segment for the always-on surfaces. "" when no verdicts. */
export function formatVerdictTallySegment(t: AuditorVerdictTally, now = Date.now()): string {
  if (t.total <= 0) return "";
  const dis = t.disapprovals > 0 ? ` · ${t.disapprovals} disapproved` : "";
  const age = t.lastAt !== null && t.lastLabel ? ` · last ${t.lastLabel} ${fmtElapsed(now - t.lastAt)} ago` : "";
  return `${t.total} review${t.total === 1 ? "" : "s"}${dis}${age}`;
}
/** v0.38.7: the load-hold recovery banner — objective + next task + verdict
 * tally + resume command, all from durable disk state (never transcript
 * memory, which is empty in exactly the sessions that need this). */
export interface LoadHoldRecoverySummary {
  objective?: string | null;
  status?: string;
  nextTask?: string | null;
  tally: AuditorVerdictTally;
  resumeCommand: string;
  listWaiting?: number;
  /** v0.38.10: emergency compactor handoff excerpt — appended when present. */
  briefExcerpt?: string;
}
/** v0.38.105: loop-aware field selection for the load-hold recovery banner.
 * Field 2026-09-29 (monster-minecraft): a loop-only state painted
 * "(no objective recorded)" after a model switch + reload — the old inline
 * selection ignored state.loop, so the user read a live loop as a lost
 * objective. The loop target is the objective; loop progress is the next
 * line. Pure — covered in tests/goal-loop-display.test.ts. */
export function selectLoadHoldRecoverySummary(
  state: Pick<State, "goal" | "list" | "loop">,
): LoadHoldRecoverySummary & { pendingCount: number } {
  const tasks = state.goal?.taskList?.tasks ?? [];
  const pendingTasks = tasks.filter((t) => t.status === "pending" || t.status === "in_progress");
  const listCount = state.list?.length ?? 0;
  return {
    objective: state.goal?.objective
      ?? (listCount > 0 ? `${listCount} queued list items` : state.loop?.target ?? null),
    status: state.goal?.status ?? (state.loop ? "loop" : "held"),
    nextTask: pendingTasks[0]?.title ?? (state.loop ? `loop iteration ${state.loop.iteration}` : null),
    tally: auditorVerdictTally(state.goal?.auditHistory),
    resumeCommand: state.goal
      ? (state.goal.policy === "list" ? "/list resume" : "/goal resume")
      : listCount > 0 ? "/list resume" : state.loop ? "/loop resume" : "/goal resume",
    listWaiting: state.goal?.policy === "list" ? undefined : listCount,
    pendingCount: pendingTasks.length,
  };
}
export function buildLoadHoldRecoveryLines(s: LoadHoldRecoverySummary, now = Date.now()): string[] {
  const lines = [
    `glla: recovered from disk — "${truncate((s.objective ?? "").trim() || "(no objective recorded)", 120)}" (${s.status ?? "held"})`,
  ];
  lines.push(s.nextTask ? `next: ${truncate(s.nextTask, 100)}` : `next: no pending tasks recorded`);
  const tally = formatVerdictTallySegment(s.tally, now);
  lines.push(tally ? `audits: ${tally}` : `audits: none yet`);
  if ((s.listWaiting ?? 0) > 0) lines.push(`list: ${s.listWaiting} waiting — /list to manage`);
  if (s.briefExcerpt?.trim()) lines.push(`handoff: ${truncate(s.briefExcerpt.trim(), 300)}`);
  lines.push(`run ${s.resumeCommand} to continue`);
  return lines;
}
function activeAttention(g: Goal): ActiveAttention | undefined {
  if (g.status !== "active" || !g.pauseReason) return undefined;
  if (/regression shield/i.test(g.pauseReason)) {
    return {
      label: "regression shield — evidence gap",
      color: "error",
      detail: "completion audit approved; regression shield found missing evidence",
      feedback: latestAuditFeedback(g)?.text,
    };
  }
  if (/auditor disapproved/i.test(g.pauseReason)) {
    const feedback = latestAuditFeedback(g);
    return {
      label: "completion review disapproved — fix the gap",
      color: "error",
      detail: "completion review: disapproved",
      feedback: feedback?.text,
      rework: feedback?.rework,
    };
  }
  if (/auditor|completion audit/i.test(g.pauseReason)) {
    return {
      label: "completion audit blocked — no review recorded",
      color: "error",
      detail: "completion claim was not evaluated",
    };
  }
  return {
    label: "attention needed",
    color: pauseIsError(g) ? "error" : "warning",
    detail: "the active work needs attention",
  };
}

/** v0.34.27: an accepted dispatch with no start proof is a trigger/queue
 * failure, not proof that the host session disappeared. Keep the red
 * interrupted presentation, but tell the user which recovery is safe. */
function interruptedForNoStart(g: Goal): boolean {
  return /continuation start acknowledgement timed out/i.test(g.interruptedReason ?? "");
}

/** A pending claim without the new `running` marker is a legacy or
 * replacement-interrupted audit. It must never render as an active auditor. */
function auditRecoveryPending(g: Goal): boolean {
  // v0.38.99: ask the durable lifecycle, not a hardcoded phase string. An
  // attempt-owning claim (`starting`/`running`/`settling`) is live; a parked
  // one (`recovery-pending`/`retry-waiting`) is not. Previously ANY phase that
  // was not literally "running" — including a legacy claim with no phase at
  // all, and a settling approval — rendered as "recovery pending".
  return g.status === "auditing" && !!g.pendingCompletion && !auditPhaseOwnsAttempt(g.pendingCompletion.phase);
}

// ---- status line (one-liner, always-on) ----

export interface AuditDisplayProgress {
  /** Identity stamped by the owning progress callback, never by rendering. */
  ownerKey?: string;
  generation?: number;
  attemptId?: string;
  /** Persistent verification pass, independent of thinking/tool/report phase. */
  round?: 1 | 2;
  /** Model reference selected for the currently running detached attempt. */
  model?: string;
  /** Candidate provenance: pinned setting, ordered fallback, or session fallback. */
  via?: string;
  currentTool?: string;
  /** JSON-safe tool arguments from the detached worker; display only a safe target summary. */
  currentToolArgs?: string;
  currentToolStartedAt?: number;
  label?: string;
  phase?: "starting" | "running" | "thinking" | "tool_executing" | "producing_report" | "challenging" | "tool_cancelled" | "continuing" | "complete";
  elapsedMs?: number;
  /** Inferred start epoch for a live elapsed counter between worker events. */
  startedAt?: number;
  /** Latest non-verdict text observed from the worker's report stream. */
  recentOutput?: string[];
  /** Completed auditor tool calls retained by the worker for live context. */
  toolCalls?: Array<{ name: string; argsPrefix: string; finishedAt: number }>;
  /** v0.34.56: explicit counts of unmatched tool start/end telemetry facts
   * (events that provably never paired). Shown honestly — never hidden, and
   * never silently re-paired into the paired toolCalls list. */
  unmatchedToolStarts?: number;
  unmatchedToolEnds?: number;
  /** Parent-observed progress-file change; useful for legacy callers. */
  lastEventAt?: number;
  /** Worker-side activity, excluding parent polls and UI refreshes. */
  lastActivityAt?: number;
  /** v0.34.86: monotonic report-stream byte count (text_delta chars) — the
   * silent-mode progress evidence that never reveals prose. */
  reportBytes?: number;
  /** v0.37.0: dispatch fact — effective per-tool budget for this attempt
   * (after adaptive escalation). Lets the card render "tool: X · 4m /
   * 20m budget" and exempts an in-budget long tool from the quiet phase. */
  toolTimeoutMs?: number;
  /** v0.38.3: live-inspection session file the auditor's pi writes inside
   * the job dir (undefined = the original --no-session spawn). Lets the
   * card point at the resumable session: tail -f it live, or attach with
   * `pi --session <path>` / `pi --fork <path>` after the audit. */
  sessionPath?: string;
}

type AuditorDisplayPhase = "queued" | "running" | "quiet" | "stalled" | "blocked" | "awaiting-verdict";
/** v0.35.15: exported — the parent-side quiet watcher (goal-ui ticker) uses
 * the same threshold for the one-shot proactive notify so the notification
 * and the status chip can never disagree about when "quiet" begins. */
export const AUDITOR_QUIET_MS = 3 * 60_000;
/** v0.39.22 (field 2026-10-10: seo goal quiet 15 days, worker dead):
 * quiet past this bound with no worker activity and no in-budget tool is
 * a dead worker, not a slow one. An hour of total silence exceeds any
 * legitimate inter-tool gap; the stalled presentation names the death and
 * offers the retry (/goal resume) instead of only the discard. */
export const AUDITOR_STALLED_MS = 60 * 60_000;
/** v0.35.15: how long the "silent Xm then resumed" fact stays in the
 * detailed auditor card after a quiet stretch ends — long enough to be seen,
 * short enough not to become permanent noise. */
const QUIET_STRETCH_VISIBLE_MS = 10 * 60_000;
const LIVE_ACTIVITY_MS = 15_000;

/** Use worker activity for liveness. Fall back to the parent event timestamp
 * for older callers/tests that only know when a progress file was observed. */
function auditorActivityAge(audit: AuditDisplayProgress | null | undefined, now: number): number | undefined {
  if (!audit) return undefined;
  // A detached progress record with a phase but no worker timestamp is the
  // pre-RPC/startup state. Do not turn the parent's poll time into fake
  // evidence that the worker has already done work. Keep the lastEventAt
  // fallback only for legacy callers that never supplied a phase.
  const at = audit.lastActivityAt ?? (audit.phase === undefined && audit.label !== "queued" ? audit.lastEventAt : undefined);
  if (at === undefined || !Number.isFinite(at)) return undefined;
  return Math.max(0, now - at);
}

function auditorLastActivity(audit: AuditDisplayProgress | null | undefined, now: number): string {
  if (!audit?.lastActivityAt || !Number.isFinite(audit.lastActivityAt)) return "";
  // v0.34.57 (H-code fix — DETACHED-WORKER-HUD-RECONCILIATION-2026-08-05):
  // a future timestamp (worker clock ahead / skew) is NOT a fresh heartbeat.
  // Returning "" suppresses the misleading "0s ago" suffix the old
  // `Math.max(0, ...)` clamp produced. The companion gate in
  // `auditorHasLiveEvidence` also rejects future timestamps so the LIVE
  // badge does not render.
  if (audit.lastActivityAt > now) return "";
  return ` · worker activity ${fmtElapsed(now - audit.lastActivityAt)} ago`;
}

/** Keep the always-on status line useful even when the widget is hidden:
 * elapsed wall time, evidence freshness, and the next lifecycle transition
 * are display facts, not claims that the host is paused or that a verdict has
 * already landed. */
function auditorElapsedMs(audit: AuditDisplayProgress | null | undefined, now: number): number | undefined {
  const elapsed = audit?.elapsedMs;
  if (elapsed === undefined || !Number.isFinite(elapsed) || elapsed < 0) return undefined;
  const startedAt = audit?.startedAt;
  if (startedAt !== undefined && Number.isFinite(startedAt) && startedAt <= now) {
    return Math.max(elapsed, now - startedAt);
  }
  return elapsed;
}

// v0.38.55: auditorNextTransition retired with the footer dedupe — the
// per-phase "next:" hint duplicated the card; the footer is liveness-only.

/** Summarize evidence without exposing the worker's report prose or think
 * blocks. Tool names, call counts, report byte counts, and the existence of a
 * final report are safe telemetry; the report itself remains behind the
 * existing silent/final-only gate. */
function auditorEvidenceSummary(audit: AuditDisplayProgress | null | undefined, phase: AuditorDisplayPhase): string | undefined {
  if (!audit) return undefined;
  const parts: string[] = [];
  if ((audit.recentOutput?.length ?? 0) > 0) {
    parts.push(phase === "awaiting-verdict" ? "final report" : "report stream observed");
  }
  if (typeof audit.reportBytes === "number" && Number.isFinite(audit.reportBytes) && audit.reportBytes > 0) {
    parts.push(`${fmtByteCount(audit.reportBytes)} report`);
  }
  const calls = audit.toolCalls?.length ?? 0;
  if (calls > 0) parts.push(`${calls} audit call${calls === 1 ? "" : "s"}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Project the detached worker's raw progress into the five user-facing
 * phases. A durable running claim without an observed progress event is not
 * green proof of work: it is explicitly waiting for a verdict.
 * v0.35.15: exported for the parent-side quiet watcher — one phase
 * projection, shared by the renderer and the notifier, so both surfaces
 * always agree on the current phase. */
export function auditorDisplayPhase(g: Goal, audit: AuditDisplayProgress | null | undefined, now: number): AuditorDisplayPhase {
  const label = audit?.label?.toLowerCase() ?? "";
  if (label === "queued") return "queued";
  if (/infra|error|failed|blocked|no verdict/.test(label)) return "blocked";
  // v0.38.19 (track 3, auditor-required): awaiting-verdict is a LIVE claim
  // — a worker done, its verdict not yet applied. A closed goal (complete /
  // aborted, or anything past auditing) can never be waiting: the verdict
  // landed or the claim died with the archive. A stale progress object
  // handed in for a closed goal must not resurrect the wait (junk-runner:
  // session narrating "waiting on the auditor's verdict" after
  // goal_archived complete). Stale timestamps fall through to the quiet
  // gate below, which is true — no worker will ever speak again.
  if (audit?.phase === "complete" && g.status === "auditing") return "awaiting-verdict";
  const age = auditorActivityAge(audit, now);
  if (age !== undefined && age > AUDITOR_QUIET_MS) {
    // v0.37.0: progress-aware quiet gate. A tool that is still running INSIDE
    // its (possibly escalated) per-tool budget is making legitimate progress
    // — a slow local model or a long bounded verification command — not a
    // stuck worker. Silence only means "quiet" once the tool itself has
    // outlived its budget (the watchdog owns that termination).
    const toolAgeMs =
      audit?.currentToolStartedAt !== undefined &&
      Number.isFinite(audit.currentToolStartedAt)
        ? Math.max(0, now - audit.currentToolStartedAt)
        : undefined;
    if (
      audit?.currentTool &&
      toolAgeMs !== undefined &&
      typeof audit.toolTimeoutMs === "number" &&
      audit.toolTimeoutMs > 0 &&
      toolAgeMs < audit.toolTimeoutMs
    )
      return "running";
    if (age > AUDITOR_STALLED_MS) return "stalled";
    return "quiet";
  }
  // Same lifecycle scope as above: a stale goal snapshot that still
  // carries an attempt-owning claim must not project a wait either.
  // (The archive strips pendingCompletion; this guards pre-archive
  // snapshots read after the close.)
  // v0.38.99: the durable lifecycle decides, not a hardcoded "running".
  // `starting` is still a live attempt (it has not reported yet), and
  // `settling` is a claim whose approval is durable and awaiting its
  // archive — reporting either as "quiet" would misread a real settlement
  // window after a restart.
  const durable = auditLifecycleProjection(g.pendingCompletion, { now });
  if (!audit && g.status === "auditing" && durable && (durable.phase === "running" || durable.phase === "starting" || durable.phase === "settling")) return "awaiting-verdict";
  if (!audit && durable?.phase === "running") return "quiet";
  return "running";
}

/** v0.34.86: objective-vocabulary phase label for the silent-mode progress
 * signals. The coarse labels stay for everything else; these two are the
 * ones the audit note names ("reading source…" / "writing report…") and the
 * ones a long silent pass lingers on. Gated by auditorProgressSignals and
 * only applied while the coarse phase is running (quiet/blocked/awaiting
 * verdict keep their single state label). */
function auditorProgressPhaseLabel(audit: AuditDisplayProgress | null | undefined): string | undefined {
  if (audit?.round === 2 && !["tool_cancelled", "continuing", "complete"].includes(audit.phase ?? "")) return "second audit pass…";
  switch (audit?.phase) {
    case "thinking": return "thinking…";
    case "producing_report": return "writing report…";
    case "challenging": return "challenging report…";
    case "tool_cancelled": return "cancelling slow tool…";
    case "continuing": return "resuming audit…";
    default: return undefined;
  }
}

/** v0.34.86: humanize a byte/char count for the report byte-counter. */
function fmtByteCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function auditorPhaseLabel(phase: AuditorDisplayPhase): string {
  switch (phase) {
    case "queued": return "queued";
    case "running": return "running";
    case "quiet": return "quiet";
    case "stalled": return "stalled";
    case "blocked": return "blocked";
    case "awaiting-verdict": return "awaiting completion review";
  }
}

/** v0.35.15: at-a-glance glyph per auditor phase — the status footer is
 * dense text, and a distinct leading glyph lets a glance answer "is the
 * audit alive?" without reading the sentence. Kept in one map so the
 * renderer and tests share the exact vocabulary. */
export function auditorPhaseGlyph(phase: AuditorDisplayPhase): string {
  switch (phase) {
    case "queued": return "⋯";      // waiting to start
    case "running": return "▶";     // worker alive
    case "quiet": return "◌";       // silent — possibly stuck
    case "stalled": return "✖";      // silent past the death bound — worker dead
    case "blocked": return "⛔";    // infra failure / needs intervention
    case "awaiting-verdict": return "✓"; // worker done, verdict pending
  }
}

/** v0.35.15: compact activity meter for the auditing footer — recency of
 * the last worker event as ▰▱ cells. Full = fresh evidence, draining as
 * the silence grows, empty at/after AUDITOR_QUIET_MS. Gives the same
 * "bar is draining" readability the loop's stall meter already has. */
function auditorActivityMeter(audit: AuditDisplayProgress | null | undefined, phase: AuditorDisplayPhase, now: number): string {
  const age = auditorActivityAge(audit, now);
  if (age === undefined) return meter(0);
  if (phase === "awaiting-verdict") return meter(1); // finished — full, not draining
  return meter(Math.max(0, Math.min(1, 1 - age / AUDITOR_QUIET_MS)));
}

/** Keep the broad liveness phase for compatibility, but expose the worker's
 * observed sub-phase so `running` does not look like a frozen icon/timer. */
function auditorObservedPhase(audit: AuditDisplayProgress | null | undefined, phase: AuditorDisplayPhase): string {
  if (phase !== "running") return auditorPhaseLabel(phase);
  if (audit?.round === 2 && !["tool_cancelled", "continuing", "complete"].includes(audit.phase ?? "")) return `second audit pass${audit.phase === "tool_executing" ? " · tool executing" : audit.phase === "producing_report" ? " · writing report" : ""}`;
  switch (audit?.phase) {
    case "starting": return "starting";
    case "thinking": return "thinking";
    case "tool_executing": return "tool executing";
    case "producing_report": return "producing report";
    case "challenging": return "challenging report";
    case "tool_cancelled": return "cancelling slow tool";
    case "continuing": return "resuming audit";
    case "complete": return "awaiting completion review";
    default: return "running";
  }
}

/** An unfinished tool is a wait, not fresh evidence of forward progress.
 * Retain its observed clock while it is inside the dispatched timeout. */
function auditorToolWait(audit: AuditDisplayProgress | null | undefined, phase: AuditorDisplayPhase, now: number): boolean {
  return phase === "running" && !!audit?.currentTool
    && (audit.phase === "running" || audit.phase === "tool_executing" || audit.phase === undefined)
    && typeof audit.currentToolStartedAt === "number" && Number.isFinite(audit.currentToolStartedAt)
    && audit.currentToolStartedAt <= now
    && (audit.lastActivityAt === undefined || Number.isFinite(audit.lastActivityAt) && audit.lastActivityAt <= now)
    && typeof audit.toolTimeoutMs === "number" && Number.isFinite(audit.toolTimeoutMs) && audit.toolTimeoutMs > 0
    && now - audit.currentToolStartedAt < audit.toolTimeoutMs;
}

function auditorPhaseForDisplay(audit: AuditDisplayProgress | null | undefined, phase: AuditorDisplayPhase, live: boolean, now: number): string {
  if (!live && auditorToolWait(audit, phase, now)) return `waiting on ${sanitizeDisplayText(audit!.currentTool!)}`;
  // Once a worker timestamp exists, a stale tool snapshot is historical
  // context, not a claim that the detached process is still in that call.
  if (!live && phase === "running" && audit?.lastActivityAt !== undefined && audit.currentTool) {
    return "last observed tool";
  }
  return auditorObservedPhase(audit, phase);
}

/** v0.38.99: which surface names the state when the durable claim and the
 * in-process progress DISAGREE.
 *
 * Compatibility, not blanket precedence: a real progress object speaks for
 * itself UNLESS it positively contradicts the durable claim.
 *  - `settling` always wins. The review already happened and the archive is
 *    owed; a live progress object (including a worker-complete snapshot) must
 *    never rename that as "awaiting completion review", which is materially
 *    false.
 *  - No progress object at all (the restart case): the durable claim is the
 *    only evidence, so it names the state.
 *  - `starting` + a worker-complete snapshot: a finished worker contradicts
 *    "never started", so the snapshot cannot belong to this attempt's
 *    lifecycle and the durable claim stands.
 * Everything else is compatible: `queued` (pre-spawn), `starting` (booting),
 * `blocked`/error (a real worker outcome), quiet-with-activity, a live
 * tool, or a `complete` snapshot landing a `running` attempt (the verdict
 * application genuinely is pending). Stomping any of those with the durable
 * phase would deny fresher evidence the progress itself reports.
 */
function durablePhaseOverride(
  claim: PendingCompletion | undefined,
  audit: AuditDisplayProgress | null | undefined,
  now: number,
): string | undefined {
  const phase = claim?.phase;
  if (claim?.preAuditCompaction === true) return 'waiting for safe compaction boundary';
  if (phase === "settling") return "settling";
  if (!audit) return durablePhaseLabel(claim, now);
  if (phase === "starting" && audit.phase === "complete") return durablePhaseLabel(claim, now);
  return undefined;
}

/** v0.38.99: a claim whose approval is durable and whose archive is owed is
 * SETTLING, not "awaiting completion review" — the review already happened.
 * With no live worker (the restart case) the durable phase is the only
 * evidence, and mislabeling it hid a real settlement window behind a worker
 * that no longer exists. */
function durablePhaseLabel(claim: PendingCompletion | undefined, now: number): string | undefined {
  if (claim?.preAuditCompaction === true) return 'waiting for safe compaction boundary';
  const phase = claim?.phase;
  if (phase === "settling") return "settling";
  if (phase === "starting" && claim) {
    const projection = auditLifecycleProjection(claim, { now });
    return projection?.stale ? "starting · no worker event" : "starting";
  }
  if (phase === "running") {
    return "running · no worker event yet";
  }
  return undefined;
}

function auditorHasLiveEvidence(audit: AuditDisplayProgress | null | undefined, phase: AuditorDisplayPhase, now: number): boolean {
  if (phase !== "running" || audit?.lastActivityAt === undefined || !Number.isFinite(audit.lastActivityAt)) return false;
  // v0.34.57 (H-code fix): reject future timestamps. A lastActivityAt in the
  // future is clock-skew or a stuck worker, NOT a fresh heartbeat. The old
  // comparison `now - lastActivityAt <= LIVE_ACTIVITY_MS` treated any
  // non-positive age as live, so a future timestamp rendered LIVE + "0s ago"
  // forever.
  if (audit.lastActivityAt > now) return false;
  return now - audit.lastActivityAt <= LIVE_ACTIVITY_MS;
}

/** The worker's JSON argument prefix may contain a full command or path. Only
 * expose a basename-like target in the TUI; never dump arbitrary arguments. */
function auditorToolTarget(args: string | undefined): string | undefined {
  if (!args) return undefined;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    const value = parsed.path ?? parsed.file_path;
    if (typeof value !== "string" || value.trim().length === 0) return undefined;
    const clean = compactDisplayText(value);
    const target = clean.split(/[\\/]/).filter(Boolean).at(-1);
    return target ? truncate(target, 32) : undefined;
  } catch {
    return undefined;
  }
}

/** Return one safe, compact report-stream line. Think blocks and verdict-only
 * markers are intentionally omitted: this is activity telemetry, not a
 * second verdict surface. Join the retained fragments before stripping so an
 * unterminated streamed `<think>` block suppresses its later fragments too. */
function latestAuditorOutput(audit: AuditDisplayProgress | null | undefined): string | undefined {
  // recentOutput is detached-worker telemetry, not durable diagnostics, but
  // it can still contain the provider's raw 403/429/Token Plan payload while
  // the worker is live or waiting for the verdict. Apply the same whole-report
  // projection used by audit history before selecting the latest line.
  const stream = sanitizeProviderAuditReport(stripThinkBlocks((audit?.recentOutput ?? []).join("\n")))
    .replace(/<\/?(?:approved|disapproved|impossible)(?:\s[^>]*)?\/?>(?:\s*)/gi, "");
  for (const entry of stream.split("\n").reverse()) {
    const clean = compactDisplayText(sanitizeDisplayText(entry)).trim();
    if (clean) return truncate(clean, 180);
  }
  return undefined;
}

/** A stamped worker snapshot cannot migrate to another claim or host. Legacy
 * un-stamped snapshots retain compatibility rendering but cannot provide an
 * attributed latest-action row. This is presentation, never dispatch consent. */
function scopedAuditProgress(state: State, audit: AuditDisplayProgress | null | undefined,
  extras?: WidgetExtras): AuditDisplayProgress | null | undefined {
  if (!audit || (audit.ownerKey === undefined && audit.attemptId === undefined && audit.generation === undefined)) return audit;
  const g = state.goal, context = extras?.uiStatusContext;
  if (!g || g.status !== 'auditing' || audit.ownerKey !== `goal:${g.id}`
    || !g.pendingCompletion?.attemptId || audit.attemptId !== g.pendingCompletion.attemptId
    || context?.generation === undefined || audit.generation !== context.generation
    || context.evidence?.ownerKey !== audit.ownerKey || context.evidence.generation !== audit.generation
    || context.evidence.session !== 'open') return null;
  return audit;
}

/** Tool completion is concrete progress evidence; neither an activity poll
 * nor a UI clock updates this timestamp. Command strings are never displayed. */
export function auditorLatestAction(g: Goal, audit: AuditDisplayProgress | null | undefined, now: number, width?: number): string | undefined {
  if (!audit || g.status !== 'auditing' || audit.ownerKey !== `goal:${g.id}`
    || !g.pendingCompletion?.attemptId || audit.attemptId !== g.pendingCompletion.attemptId
    || audit.generation === undefined) return undefined;
  const latest = audit.toolCalls?.filter(call => Number.isFinite(call.finishedAt)
    && call.finishedAt >= 0 && call.finishedAt <= now)
    .reduce<typeof audit.toolCalls[number] | undefined>((best, call) => !best || call.finishedAt > best.finishedAt ? call : best, undefined);
  if (!latest) return 'latest action: not observed';
  const narrow = width !== undefined && width < 80;
  const name = truncate(sanitizeDisplayText(latest.name), narrow ? 10 : 24);
  const age = `${fmtElapsed(now - latest.finishedAt)} ago`;
  const prefix = narrow ? 'last' : 'last action';
  const base = `${prefix}: ${name} · ${age}`;
  const target = auditorToolTarget(latest.argsPrefix);
  const room = narrow ? Math.max(0, width! - 3 - tuiVisibleWidth(base) - 3) : 32;
  const safeTarget = target && room >= 4 ? tuiTruncateToWidth(target, room, '…') : undefined;
  return `${prefix}: ${name}${safeTarget ? ` → ${safeTarget}` : ''} · ${age}`;
}

function lastAuditorTool(audit: AuditDisplayProgress | null | undefined): string | undefined {
  const name = audit?.toolCalls?.at(-1)?.name;
  return typeof name === "string" && name.trim() ? truncate(name, 30) : undefined;
}

/** Watching folds into QUEUED on every surface: producers attest
 * queued/working/busy, never external watching — objective keywords and an
 * accepted turn never prove a monitor exists. The goal head and the loop
 * status line share this one mapping (D2). */
function foldWatchingActivity(activity: GoalDisplayActivity | undefined): GoalDisplayActivity | undefined {
  return activity === "monitoring" ? "queued" : activity;
}

function goalDisplayActivity(g: Goal, extras?: WidgetExtras, now = Date.now()): GoalDisplayActivity {
  if (g.status !== "active") return "active";
  const activity = extras?.activity ?? "active";
  return foldWatchingActivity(activity) ?? "active";
}

/** Paused-state lifecycle projection. Pausing is durable, but it is not a
 * blank state: users need to know who owns recovery, whether queue work is
 * parked safely, when the host last made progress, and what happens next.
 * These helpers are display-only; they never infer or mutate lifecycle state. */
/** Live recovery evidence: a retry timer, an in-flight model switch, or an
 * explicit manual hold. A recovery REMNANT (object present, none of these)
 * is stale state, not an owner — the gate mirrors the two recovery banners
 * in the paused card body, so owner and banner can never contradict. */
function hasLiveMainModelRecovery(state: State): boolean {
  const recovery = state.mainModelRecovery;
  if (!recovery) return false;
  return Number.isFinite(Date.parse(recovery.retryAt ?? ""))
    || !!recovery.pendingModelSwitch
    || recovery.manualResumeRequired === true;
}

function pausedRecoveryOwner(g: Goal, state: State): string {
  if (isCompletionAuditNoVerdict(g)) return "detached auditor recovery";
  if (hasLiveMainModelRecovery(state)) {
    return "main-model recovery";
  }
  // 2026-09-16: a bare timed wait without recovery evidence is the user's
  // pause — the timer is theirs, not a GLLA recovery episode.
  if (pauseKind(g) === "wait" && !isSupervisedWait(g)) {
    return Number.isFinite(Date.parse(g.pauseResumeAt ?? "")) ? "scheduled wait" : "user action";
  }
  switch (pauseKind(g)) {
    case "decision": return "user decision";
    case "error": return "user action";
    case "wait": return "glla recovery timer";
    case "blocked": return "manual action";
    // v0.38.64 (021655): a standby pause waits on a background subagent
    // whose native completion wakes the goal — no manual action exists,
    // so the owner must never read "manual action".
    case "standby": return "background agent";
    default: return "manual resume";
  }
}

function pausedLastActivity(g: Goal, extras: WidgetExtras | undefined, now: number): string {
  const at = extras?.lastActivityAt;
  if (at !== undefined && Number.isFinite(at) && at > 0 && at <= now) {
    return `last host activity ${fmtElapsed(now - at)} ago`;
  }
  const hasEvidence = !!g.telemetry || (g.usage?.tokensUsed ?? 0) > 0 || (g.auditHistory?.length ?? 0) > 0;
  return hasEvidence ? "last host activity not available" : "last host activity not observed";
}

/** The goal's total wall-clock age. This intentionally includes parked,
 * recovery, and auditor time; it is not a claim about active model compute. */
function goalTotalText(g: Goal, now: number): string {
  // Audit 2026-09-07: the elapsed rides the shared bucket grain (5s/15s/30s),
  // not wall-clock seconds. A per-second `total` changed the status/widget
  // key on every render tick, refiring setWidget into the shared belowEditor
  // stack for no new information (the v0.37.1 jumping lesson). Floored, so
  // the readout never over-claims elapsed; per-second precision was a
  // liveness signal back when `total` owned one — the head `stream {age}`
  // owns liveness now.
  const startedAt = Date.parse(g.createdAt);
  return Number.isFinite(startedAt) ? `total ${fmtElapsed(bucketSilentMs(Math.max(0, now - startedAt)))}` : "";
}

/** v0.38.31 (field 2026-09-08 180721): "resuming now" is a transient
 * truth, not a state. A wait-pause whose retry time passed an hour ago on
 * a held/idle host is overdue — claiming an imminent resume forever while
 * the card also says "safely parked" is the same contradiction class as
 * f8d1c2f. Past the grace window the transition falls through to the
 * pause-kind label ("recovery timer" for waits) instead. */
export const PAUSED_RESUME_GRACE_MS = 90_000;

function legacyManualPrerequisite(g: Goal, state: State): boolean {
  return !hasLiveMainModelRecovery(state) && hasManualPausePrerequisite(g);
}

function pausedNextTransition(g: Goal, state: State, now: number): string {
  const resume = g.policy === "list" ? "/list resume" : "/goal resume";
  const retryAt = state.mainModelRecovery?.retryAt ? Date.parse(state.mainModelRecovery.retryAt) : Number.NaN;
  if (Number.isFinite(retryAt) || state.mainModelRecovery?.pendingModelSwitch) {
    // Never claim a provider-side reset at a particular time. The :00:30
    // hourly retry is only an extra attempt, and the next transition is an
    // automatic retry.
    // The parked head remains authoritative while recovery state is still
    // present, including after retryAt has passed but before the recovery
    // dispatch clears/unparks the goal. Do not claim "resuming now" on the
    // same line that says the goal is still parked in recovery.
    return "retry scheduled (unconfirmed)";
  }
  const resumeAt = g.pauseResumeAt ? Date.parse(g.pauseResumeAt) : Number.NaN;
  if (Number.isFinite(resumeAt)) {
    if (resumeAt > now) return `${isSupervisedWait(g) ? "auto-retry" : "auto-continue"} in ${fmtElapsed(resumeAt - now)}`;
    // Inside the grace window the retry is genuinely imminent. Past it the
    // timer never fired (held host, idle session) — fall through to the
    // kind label below instead of promising "resuming now" forever.
    if (now - resumeAt < PAUSED_RESUME_GRACE_MS) return "resuming now";
  }
  if (isCompletionAuditNoVerdict(g)) {
    const retryAt = g.pendingCompletion?.recoveryRetryAt
      ? Date.parse(g.pendingCompletion.recoveryRetryAt)
      : g.pauseResumeAt ? Date.parse(g.pauseResumeAt) : Number.NaN;
    if (Number.isFinite(retryAt)) {
      return retryAt <= now ? "automatic auditor retry due now" : `automatic auditor retry in ${fmtElapsed(retryAt - now)}`;
    }
    return `${resume} starts a fresh auditor`;
  }
  if (legacyManualPrerequisite(g, state)) return "resolve the prerequisite (see card)";
  switch (pauseKind(g)) {
    case "decision": return `user decision → ${g.pauseOptions?.length ? "/goal decide" : resume}`;
    case "error": return `manual action → ${resume}`;
    case "blocked": return resume;
    case "wait": return isSupervisedWait(g) ? "recovery timer" : resume;
    // v0.38.64 (021655): standby resumes itself on native completion —
    // the next transition is the wake, never a manual resume command.
    case "standby": return "background-agent completion wakes automatically";
    default: return resume;
  }
}

/** v0.38.70 (field 20260920_152744): close a paused action card with its
 * deferred history. The pause body already ended on a `└─` closer; reopen
 * it to `├─` and hang the tally/provenance/collapsed-judgment rows after
 * the action, closing on the last history row. Empty history is a no-op,
 * so cards with nothing deferred keep their exact shape. */
function closePausedWithHistory(lines: string[], history: string[], theme?: DisplayTheme): string[] {
  if (history.length === 0) return lines;
  const tail = lines[lines.length - 1];
  if (tail !== undefined) lines[lines.length - 1] = tail.replace(/^└─/, "├─");
  history.forEach((h, i) => {
    lines.push(`${i === history.length - 1 ? "└─" : "├─"} ${paint(theme, "dim", h)}`);
  });
  return lines;
}

function pausedLifecycleLines(g: Goal, state: State, extras: WidgetExtras | undefined, now: number): [string, string] {
  const queued = state.list?.length ?? 0;
  return [
    `lifecycle: safely parked · owner: ${pausedRecoveryOwner(g, state)} · ${queued > 0 ? `${queued} queued` : "queue empty"}`,
    `${pausedLastActivity(g, extras, now)} · next: ${pausedNextTransition(g, state, now)}`,
  ];
}

function pausedStatusSuffix(g: Goal, state: State, extras: WidgetExtras | undefined, now: number, queueFirst = false, attentionFirst = false): string {
  const [lifecycle, transition] = pausedLifecycleLines(g, state, extras, now);
  const queueLabel = (state.list?.length ?? 0) > 0 ? `${state.list!.length} queued` : "queue empty";
  const lifecycleText = lifecycle.replace(/^lifecycle: /, "");
  const repair = g.repairTarget ? ` · replan required: ${truncate(g.repairTarget.objective.replace(/\s+/g, " "), 100)}` : "";
  // v0.38.8: parked goals carry their verdict tally — a paused session
  // with 2 disapprovals reads as "waiting with history", not dead.
  const tallyText = formatVerdictTallySegment(auditorVerdictTally(g.auditHistory, now), now);
  const verdict = tallyText ? ` · ${tallyText}` : "";
  if (queueFirst) {
    return ` · ${queueLabel} · ${lifecycleText.replace(` · ${queueLabel}`, "")} · ${transition}${repair}${verdict}`;
  }
  // Attention states (decision/error/blocked) lead with the next action:
  // narrow terminals truncate the status tail, so the resume command must
  // survive truncation while lifecycle/activity/tally (all duplicated on
  // the card) are what gets cut. Waits keep lifecycle-first order —
  // nobody's move is on nobody's glance path.
  if (attentionFirst) {
    return ` · next: ${pausedNextTransition(g, state, now)} · ${lifecycleText} · ${pausedLastActivity(g, extras, now)}${repair}${verdict}`;
  }
  return ` · ${lifecycleText} · ${transition}${repair}${verdict}`;
}

/**
 * One-line status for ctx.ui.setStatus("pi-glla", …).
 * Returns undefined when nothing is being supervised (clears the segment).
 */
/** v0.35.15: the exported status line. When `/glla pause` has frozen the
 * supervisor, EVERY state gets a leading ⏸ supervisor chip — the user must
 * be able to see at a glance that automatic machinery is off, in every
 * lifecycle branch (active/auditing/paused/loop/recovery). The chip is
 * injected after the literal `glla:` prefix so no per-branch edit can
 * forget it and a future branch inherits it for free. */
function observedWorkActivity(extras: WidgetExtras | undefined, now: number): WorkActivity {
  if (extras?.activity !== "working" && extras?.activity !== "busy") return "unknown";
  const recent = extras.recent?.filter(item => item.ok && item.at !== undefined && now - item.at >= 0 && now - item.at < 15_000).at(-1);
  if (recent?.name === "read") return "researching";
  if (recent?.name === "edit" || recent?.name === "write") return "implementing";
  return "unknown";
}

export function buildWorkLifecycleSummary(state: State, extras?: WidgetExtras, now = Date.now()): string {
  const view = stateWorkView(state, observedWorkActivity(extras, now));
  return `Lifecycle: ${view.lifecycle} · Activity: ${view.activity}`;
}

function backgroundDisplay(state: State): { view: WorkView; surface: string; target: string; command: string } | undefined {
  const view = stateWorkView(state);
  const loopOwned = !!state.loop && (state.loop.active || !state.goal);
  const goal = loopOwned ? undefined : state.goal;
  if (!view.wait && !(goal?.status === "paused" && goal.pauseKind === "standby")) return undefined;
  if (view.lifecycle !== "waiting" && view.lifecycle !== "paused") return undefined;
  return { view, surface: loopOwned ? state.loop?.builder ? "project" : "loop" : goal?.policy === "list" ? "list item" : "goal",
    target: loopOwned ? state.loop!.target : goal!.objective, command: loopOwned ? "/loop" : goal?.policy === "list" ? "/list" : "/goal" };
}

function backgroundOwnerName(view: WorkView, state: State): string {
  if (view.wait && !view.wait.legacy) return "background agent";
  if (view.wait?.legacy) return "background agent (legacy ownership unverified)";
  if (view.lifecycle === "paused") return typeof state.supervisorPausedAt === "number" ? "supervisor" : "operator";
  return "background agent";
}

function backgroundNextAction(state: State, view: WorkView, command: string): string {
  if (view.lifecycle === "paused") return `automatic continuation frozen · ${typeof state.supervisorPausedAt === "number" ? "/glla resume" : `${command} resume`}`;
  return view.wait && !view.wait.legacy
    ? `waiting on background agent · completion → parent assessment · ${command} status`
    : `waiting on background agent (legacy ownership unverified) → bounded assessment on eligible contact · ${command} status`;
}

export function backgroundStatus(state: State, theme?: DisplayTheme): string | undefined {
  const data = backgroundDisplay(state);
  if (!data) return undefined;
  const { view, surface, command } = data;
  const deps = view.wait?.dependencies;
  const evidence = deps?.length ? `${deps.filter(dep => dep.outcome === "pending").length}/${deps.length} dependencies pending` : "legacy ownership unverified";
  const ownerText = view.wait && !view.wait.legacy ? "background agent" : view.wait?.legacy ? "background agent (legacy)" : "background agent";
  return `glla: ${paint(theme, view.lifecycle === "paused" ? "warning" : "accent", `${view.lifecycle === "paused" ? "⏸" : "⏳"} ${view.lifecycle}`)} · ${surface} · waiting on ${ownerText} · ${evidence} · ${command} status`;
}

function backgroundWidget(state: State, theme?: DisplayTheme, width?: number): string[] | undefined {
  const data = backgroundDisplay(state);
  if (!data) return undefined;
  const { view, surface, target, command } = data;
  const deps = view.wait?.dependencies ?? [];
  const color = view.lifecycle === "paused" ? "warning" : "accent";
  const lines = [`${paint(theme, color, `${view.lifecycle === "paused" ? "⏸" : "⏳"} ${surface} · ${view.lifecycle}`)}`];
  for (const row of wrap(sanitizeDisplayText(target), budgetFor(width, 3, 60), 2)) lines.push(`├─ ${row}`);
  lines.push(`├─ ${buildWorkLifecycleSummary(state)}`);
  lines.push(`├─ owner: ${paint(theme, "dim", backgroundOwnerName(view, state))}`);
  if (!deps.length) lines.push("├─ legacy standby · ownership unverified; no automatic worker wake promised");
  else deps.slice(0, 6).forEach(dep => lines.push(`├─ dependency ${sanitizeDisplayText(dep.runId)} · ${dep.outcome}`));
  if (deps.length > 6) lines.push(`├─ +${deps.length - 6} dependencies · inspect ${command} status`);
  const reason = view.wait?.reason ?? state.goal?.pauseReason;
  if (reason) wrap(sanitizeDisplayText(reason), budgetFor(width, 3, 60), 2).forEach(row => lines.push(`│  ${paint(theme, "dim", row)}`));
  lines.push(`└─ ${paint(theme, color, backgroundNextAction(state, view, command))}`);
  return lines;
}

const UI_HEALTH_LABEL: Record<UiStatus['execution'], string> = {
  idle: 'IDLE', complete: 'COMPLETE', cancelled: 'CANCELLED', running: 'RUNNING',
  'tool-wait': 'TOOL WAIT', 'retry-armed': 'RETRY ARMED', waiting: 'WAITING', queued: 'QUEUED',
  blocked: 'BLOCKED', dormant: 'DORMANT', unconfirmed: 'EXECUTION UNCONFIRMED',
};
// Execution-tone semantics (matches the established card/footer vocabulary):
// success = live or terminal-ok (running, complete); warning = needs the
// user (blocked, dormant, unconfirmed inspection); accent = informational
// in-flight progress (tool-wait, queued); dim = automatic background or
// settled/terminal-neutral (retry-armed, idle, cancelled). Glyph AND text
// always carry the state — color never does alone.
function uiStatusTone(status: UiStatus): DisplayColor {
  if (status.auditPhase === 'stopped') return 'warning';
  if (status.auditPhase) return status.execution === 'tool-wait' ? 'accent' : auditorPhaseTone(status.auditPhase, !!status.auditLive);
  switch (status.execution) {
    case 'running':
    case 'complete': return 'success';
    case 'blocked':
    case 'dormant':
    case 'unconfirmed': return 'warning';
    case 'tool-wait':
    case 'waiting':
    case 'queued': return 'accent';
    default: return 'dim';
  }
}
function uiExecutionLabel(status: UiStatus): string {
  if (status.auditPhase === 'stopped') return 'AUDIT STOPPED';
  if (status.auditPhase === 'stalled') return 'AUDIT STALLED';
  if (status.auditPhase === 'quiet') return 'AUDIT QUIET';
  if (status.auditPhase === 'blocked') return 'AUDIT BLOCKED';
  if (status.auditPhase === 'awaiting-verdict') return 'AUDIT REVIEW PENDING';
  return UI_HEALTH_LABEL[status.execution];
}
/** Detached activity must not inherit a busy parent host's RUNNING badge. */
function projectDisplayStatus(state: State, audit: AuditDisplayProgress | null | undefined, context: UiStatusContext, scope?: RespecAuditLiveScope): UiStatus {
  const status = projectUiStatus(state, context);
  const goal = state.goal;
  if (status.mode === 'project' && state.loop && projectExplicitlyStopped(state.loop) && status.blocker === state.loop.stopReason) {
    return { ...status, auditPhase: state.loop.builder?.phase === 'auditing' ? 'stopped' : undefined,
      nextAction: '/loop status inspects stopped work; /loop respec starts a new project' };
  }
  if (status.execution === 'blocked' || status.execution === 'dormant') return status;
  if (status.mode === 'project' && state.loop?.builder?.phase === 'auditing') {
    const observed = respecAuditObservation(state.loop.builder, context.now, scope);
    return { ...status, execution: observed.toolWait ? 'tool-wait' : observed.live ? 'running' : 'unconfirmed',
      lastActivityAt: observed.age !== undefined ? context.now - observed.age : undefined,
      auditPhase: observed.phase, auditLive: observed.live,
      actionability: !observed.live && !observed.toolWait && observed.phase !== 'queued' ? 'inspect' : 'automatic',
      nextAction: '/loop status for audit activity and recovery details' };
  }
  if ((status.mode === 'goal' || status.mode === 'list') && goal?.status === 'active'
    && /auditor disapproved/i.test(goal.pauseReason ?? '') && !auditorSurfaceSuppressed(goal.id)
    && status.execution === 'unconfirmed') {
    // A saved retry is not a running repair. Give the person a concrete
    // re-engagement action, without asking them to perform the agent's fixes.
    return { ...status, actionability: 'user', nextAction: 'Send "continue" here' };
  }
  if (status.mode !== 'goal' && status.mode !== 'list' || goal?.status !== 'auditing') return status;
  if (!audit || auditRecoveryPending(goal) || durablePhaseOverride(goal.pendingCompletion, audit, context.now)) {
    const savedActivity = Date.parse(goal.pendingCompletion?.lastActivityAt ?? '');
    return { ...status, execution: 'unconfirmed', provenance: 'saved',
      lastActivityAt: Number.isFinite(savedActivity) && savedActivity <= context.now ? savedActivity : undefined,
      actionability: 'inspect', nextAction: '/glla status to inspect the saved audit' };
  }
  const phase = auditorDisplayPhase(goal, audit, context.now);
  const live = auditorHasLiveEvidence(audit, phase, context.now);
  const toolWait = !!auditorToolWait(audit, phase, context.now);
  const execution = phase === 'blocked' ? 'blocked' : toolWait ? 'tool-wait'
    : phase === 'queued' ? 'queued' : phase === 'running' && live ? 'running' : 'unconfirmed';
  return { ...status, execution, auditPhase: phase, auditLive: live,
    lastActivityAt: audit.lastActivityAt !== undefined && audit.lastActivityAt <= context.now ? audit.lastActivityAt : undefined,
    actionability: phase === 'blocked' || phase === 'stalled' ? 'user' : phase === 'quiet' || execution === 'unconfirmed' && phase === 'running' ? 'inspect' : 'automatic',
    nextAction: execution === 'unconfirmed' && phase === 'running' ? '/glla status to inspect unconfirmed audit execution' : auditorNextAction(phase) };
}
function uiSafeText(value: string, prose = false): string {
  const safe = prose ? sanitizePauseProse(value) : sanitizeProviderDisplayText(sanitizeDisplayText(value));
  return compactDisplayText(safe.length > 4000 ? `${safe.slice(0, 3999)}…` : safe);
}
function workflowLabel(status: UiStatus): string {
  if (status.checkAt) return 'scheduled wait';
  if (status.wakeOwner && status.workflow === 'working') return 'background wait';
  if (status.workflow === 'working' && status.execution === 'unconfirmed') return 'work saved';
  if (status.workflow !== 'paused') return status.workflow;
  return status.pauseSource === 'agent' ? 'paused by agent'
    : status.pauseSource === 'user' ? 'paused by you'
    : status.pauseSource === 'system' ? 'paused by GLLA' : 'paused (source unknown)';
}
export function buildUiStatusFooter(status: UiStatus, now: number, theme?: DisplayTheme, width?: number): string {
  // v0.39.31 (incident Screenshot_20261012_110844/111046): a settling
  // claim is settled — the verdict is durable, the archive is owed. The
  // footer must name the state prominently instead of reading as
  // "BLOCKED". The upstream fence in retryStoredCompletionAudit
  // prevents re-audit; this branch makes the settled-but-parked state
  // visible to the user. The phrasing preserves the existing
  // audit-lifecycle surface test which expects "settling", "the
  // terminal archive is owed", and "/goal resume finishes it" — all
  // three facts are still on the surface.
  if (status.workflow === 'settling') {
    return `${paint(theme, 'dim', 'glla:')} ${paint(theme, 'accent', 'settled')} ${paint(theme, 'dim', `· ${status.mode === 'list' ? 'list item' : 'goal'} settling`)} ${paint(theme, 'dim', '· verdict applied · the terminal archive is owed')}${status.nextAction ? ` ${paint(theme, 'dim', '·')} ${paint(theme, 'accent', uiSafeText(status.nextAction))}` : ''}`;
  }
  const tone = uiStatusTone(status);
  const action = status.actionability === 'user' ? 'needs your action'
    : status.actionability === 'inspect' ? 'inspect execution' : status.actionability === 'automatic' ? 'automatic' : 'no action';
  const modeLabel = status.mode === 'project' ? 'loop / project' : status.mode === 'list' ? 'list item' : status.mode;
  const phase = status.workflow.toUpperCase() === uiExecutionLabel(status) ? modeLabel : `${modeLabel} ${uiSafeText(workflowLabel(status))}`;
  // Segmented like every legacy footer: only the execution word (and, when
  // the user must act, the required action) carries the tone. Mode, phase
  // and filler stay dim so a blocked footer doesn't wash the whole line.
  const head = `${paint(theme, 'dim', 'glla:')} ${paint(theme, tone, uiExecutionLabel(status))} ${paint(theme, 'dim', `· ${phase}`)}`;
  // v0.35.61 queue depth and the saved-recovery honesty note ride the
  // footer as dim segments — durable context, never tone claims.
  const queueSeg = status.queueDepth ? ` ${paint(theme, 'dim', `· ${status.queueDepth} queued`)}` : '';
  const recoverySeg = status.recoveryNote ? ` ${paint(theme, 'dim', `· ${uiSafeText(status.recoveryNote)}`)}` : '';
  const actionLead = status.prerequisite === 'reason' ? status.blocker ?? status.nextAction : status.nextAction;
  const nextAction = uiSafeText(status.prerequisite === 'action'
    ? frameTweakSuggestion(actionLead) ?? actionLead : actionLead, !!status.prerequisite);
  const tail = status.actionability === 'user'
    ? `${paint(theme, 'dim', '·')} ${paint(theme, tone, nextAction)}`
    : `${paint(theme, 'dim', `· ${action}`)}`;
  const compaction = status.compaction;
  const compactionSeg = compaction?.tokens !== undefined && compaction.tokens >= compaction.threshold
    ? ` ${paint(theme, 'dim', `· compact: ${compaction.reason}`)}` : '';
  const text = status.recoveryNote && status.execution === 'unconfirmed'
    ? `${paint(theme, 'dim', 'glla:')} ${paint(theme, tone, uiExecutionLabel(status))}${recoverySeg} ${paint(theme, 'dim', `· ${phase}`)}${queueSeg} ${tail}${compactionSeg}`
    : `${head}${queueSeg}${recoverySeg} ${tail}${compactionSeg}`;
  // Required actions outrank secondary context when the full footer cannot
  // fit. Commands can follow prerequisite prose (e.g. repair storage, then
  // /glla status for details). Reserve the complete command first without
  // treating inspection as satisfying the prerequisite. A manual blocker
  // is different: a slash command inside its instructions is not necessarily
  // the first step (especially a trailing resume command).
  const command = status.prerequisite ? undefined : nextAction.match(/\/(?:glla|goal|list|loop|review)(?:\s+[a-z][a-z-]*)?\b/i)?.[0];
  const actionText = /^run\s+\//i.test(nextAction) ? nextAction.replace(/^run\s+/i, '') : nextAction;
  const compactAction = command && !actionText.startsWith(command)
    ? `${command} · ${actionText}` : actionText;
  const pauseContext = `· ${uiExecutionLabel(status)} · ${phase}`;
  // Pi's status bar is shared with other extensions: the terminal width is
  // not GLLA's segment budget. Keep this glance self-bounded and leave the
  // complete action to the card and /glla status.
  const segmentWidth = Math.min(width ?? 96, 96);
  const actionBudget = Math.max(1, segmentWidth - visibleLen(pauseContext) - 7);
  const fittedAction = segmentWidth >= 80 && status.workflow === 'paused'
    ? tuiTruncateToWidth(compactAction, actionBudget, '…') : compactAction;
  const fitted = status.actionability === 'user' && visibleLen(text) > segmentWidth
    ? `${paint(theme, 'dim', 'glla:')} ${paint(theme, tone, fittedAction)} ${paint(theme, 'dim', pauseContext)}${queueSeg}${recoverySeg}`
    : text;
  return tuiTruncateToWidth(fitted, Math.max(1, segmentWidth), '…');
}
function uiStatusCardHead(state: State, status: UiStatus, now: number, theme?: DisplayTheme, width = 80) {
  const terminal = status.execution === 'complete' || status.execution === 'cancelled';
  const tone = uiStatusTone(status);
  const clipped = (value: string): string => tuiTruncateToWidth(value, Math.max(1, width), '…');
  const loop = status.mode === 'project' || status.mode === 'loop' ? state.loop : undefined;
  const coverage = loop?.builder ? respecCoverage(loop.builder) : undefined;
  const progress = coverage ? `${coverage.verified}/${coverage.total} requirements verified${coverage.blocked ? ` · ${coverage.blocked} requirements blocked` : ''}`
    : state.goal?.taskList ? buildTaskProgressText(state.goal) : loop ? `iteration ${loop.iteration}` : '';
  const phase = status.workflow.toUpperCase() === uiExecutionLabel(status) ? '' : `${status.workflow} · `;
  const metrics = !terminal && width >= 80 && (status.mode === 'goal' || status.mode === 'list') && state.goal
    ? [state.goal.agentRole ? `${state.goal.agentRole} role` : '',
      Number.isFinite(Date.parse(state.goal.createdAt)) ? `age ${fmtElapsed(now - Date.parse(state.goal.createdAt))}` : '',
      state.goal.usage?.tokensUsed ? `${fmtTokens(state.goal.usage.tokensUsed)} tok` : ''].filter(Boolean).join(' · ') : '';
  // Segmented header: icon + execution word carry the tone, mode/phase and
  // saved metrics stay dim. Painting the whole header in the tone washed
  // every blocked card orange (field 2026-10-10 125409).
  const execWord = paint(theme, tone, uiExecutionLabel(status));
  // v0.24.7: a list item is named as such — the widget called it "active"
  // and hinted "/goal status", reading as a standalone goal. The blank-
  // restart contract pins the "list item" wording.
  const modeWord = paint(theme, 'dim', status.mode === 'list' ? 'list item' : status.mode === 'project' ? 'LOOP / PROJECT' : status.mode.toUpperCase());
  const flowWord = phase ? paint(theme, 'dim', workflowLabel(status)) : '';
  const sep = paint(theme, 'dim', ' · ');
  const headerText = width < 60
    ? `${execWord}${sep}${modeWord}${flowWord ? ` ${flowWord}` : ''}`
    : `${modeWord}${flowWord ? `${sep}${flowWord}` : ''}${sep}${execWord}`;
  const progressWord = progress && !terminal ? `${sep}${paint(theme, 'dim', uiSafeText(progress))}` : '';
  const metricsWord = metrics ? `${sep}${paint(theme, 'dim', uiSafeText(metrics))}` : '';
  const rows = [clipped(`${paint(theme, tone, terminal ? '✓ ' : '● ')}${headerText}${progressWord}${metricsWord}`)];
  // Objective is plain body text (legacy heads never painted it accent).
  if (status.objective) rows.push(clipped(`${paint(theme, 'dim', '│  ')}${uiSafeText(status.objective)}`));
  return { rows, terminal, tone, progress, loop };
}
export function buildUiStatusCard(state: State, status: UiStatus, now: number, theme?: DisplayTheme, width = 80, compact = true, extras?: WidgetExtras, audit?: AuditDisplayProgress | null): string[] {
  const { rows, terminal, tone, progress, loop } = uiStatusCardHead(state, status, now, theme, width);
  const clipped = (value: string): string => tuiTruncateToWidth(value, Math.max(1, width), '…');
  const row = (prefix: string, value: string, color: DisplayColor = 'dim', prose = false): string =>
    clipped(`${paint(theme, 'dim', prefix)}${paint(theme, color, uiSafeText(value, prose))}`);
  const g = state.goal && !loop ? state.goal : undefined;
  // Live audit objects own phase/recovery rows: embed the same compact
  // glance the legacy card renders (v0.34.22 "Audit starting"). Without an
  // object the generic unconfirmed rail below stays (saved-claim contract).
  const auditingLive = g && g.status === 'auditing' && audit && compact && status.execution !== 'blocked' && status.execution !== 'dormant'
    ? compactAuditingCardRows(g, audit, auditingCardBlock(g, audit, now, theme, extras, width), now, theme, extras, width).map(line => line.replace(/^└─/, '├─'))
    : undefined;
  if (auditingLive) rows.push(...auditingLive.map(line => clipped(line)));
  // Active attention (disapproval/shield/blocked-claim) owns detail +
  // durable-feedback rows on the glance card — the user must not rely on a
  // turn that may never start to see the required fixes.
  const attention = g && g.status === 'active' ? activeAttention(g) : undefined;
  if (compact && attention?.rework && status.execution !== 'blocked' && status.execution !== 'dormant') {
    const rework = attention.rework;
    const queued = status.execution === 'queued';
    const review = queued ? 'changes requested · saved; waiting for turn' : 'changes requested';
    rows.push(row('├─ ', `review: ${review}${rework.count ? ` · ${rework.count} corrections` : ''}`, 'warning'));
    const budget = Math.max(1, width - WIDGET_HORIZONTAL_MARGIN - 3);
    const task = rework.items.join(' · ') || `Read the saved report before resubmitting${rework.redacted ? ' (provider diagnostic redacted)' : ''}`;
    wrap(`agent: ${task}`, budget, 2).forEach((line, i) => rows.push(row(i ? '│  ' : '├─ ', line, 'dim', true)));
    const action = status.execution === 'unconfirmed' ? 'send "continue" here'
      : queued ? 'no action needed; waiting for queued turn'
      : 'no action needed; agent owns rework';
    wrap(`you: ${action}`, budget, 2).forEach((line, i) => rows.push(row(i ? '│  ' : '├─ ', line, 'dim', true)));
    rows.push(row('└─ ', 'details: /glla status'));
    return rows;
  }
  if (attention) {
    const budget = budgetFor(width, 3, 60);
    rows.push(row('├─ ', attention.detail, attention.color));
    if (attention.feedback) wrap(`latest audit feedback: ${attention.feedback}`, budget, 3).forEach((w) => {
      rows.push(row('│  ', w, attention.color));
    });
  }
  // Recovery-parked waits own their lifecycle/transition rows: owner +
  // next-transition name the durable facts the generic rail compresses.
  // Scoped to recovery waits — basic pauses keep the 6-line glance shape.
  if (g && g.status === 'paused' && pauseKind(g) === 'wait' && state.mainModelRecovery) {
    const recovery = state.mainModelRecovery;
    if (recovery.kind === 'goal' && status.actionability !== 'user' && !recovery.manualResumeRequired && (!recovery.owner || (recovery.owner.kind === 'goal' && recovery.owner.id === g.id))) {
      const budget = extras?.mainModelSameModelRetries;
      const candidate = (extras?.mainModelFallbacks ?? []).find(ref => ref.toLowerCase() !== (recovery.active ?? recovery.primary).toLowerCase()
        && !recovery.attempted.some(tried => tried.toLowerCase() === ref.toLowerCase())
        && !(extras?.modelProvenance?.skippedForbiddenRefs ?? []).some(skipped => skipped.toLowerCase() === ref.toLowerCase()));
      const deadline = sameModelRetryDeadline(recovery);
      rows.push(row('├─ ', `retry: same model ${recovery.sameModelRetries ?? 0}${budget !== undefined ? `/${budget}` : ''} · ${recovery.active ?? recovery.primary}`));
      const spent = budget !== undefined && (recovery.sameModelRetries ?? 0) >= budget;
      const eligible = spent || (deadline !== undefined && now >= deadline) ? 'eligible now'
        : deadline !== undefined ? `in ${fmtElapsed(deadline - now)} or retry cap` : 'after retry budget';
      rows.push(row('├─ ', candidate ? `fallback: ${eligible}` : extras?.mainModelFallbacks ? 'fallback: no untried permitted candidate' : 'fallback: configuration not supplied to this view'));
      if (candidate) wrap(uiSafeText(candidate), Math.max(1, width - WIDGET_HORIZONTAL_MARGIN - 3 - 11), 32)
        .forEach((line, index) => rows.push(row(index === 0 ? '├─ ' : '│  ', index === 0 ? `candidate: ${line}` : line, 'dim', true)));
    }
    const [lifecycle, transition] = pausedLifecycleLines(g, state, extras, now);
    const observedTransition = status.execution === 'retry-armed'
      ? `${pausedLastActivity(g, extras, now)} · next: ${status.retryKind === 'hourly' ? 'hourly recovery probe armed' : `recovery timer armed${status.retryAt ? ` · ${Date.parse(status.retryAt) > now ? `in ${fmtElapsed(Date.parse(status.retryAt) - now)}` : 'deadline due'}` : ''}`}` : transition;
    // v0.40.1: while pi has no conversation loaded, nothing is scheduled to
    // run — a lifecycle row promising "next: retry scheduled" would compete
    // with the one real next action (load the conversation).
    if (!extras?.uiStatusContext?.loadPending) {
      rows.push(row('├─ ', lifecycle));
      rows.push(row('│  ', observedTransition));
    }
  }
  // Durable-vs-defer judgment plaques render durable-first on every card
  // (production refreshUI contract) — same builder as the legacy card.
  if (extras?.durableDeferRecommendation && !(compact && status.actionability === 'user')) {
    buildDurableDeferDecisionLines(extras.durableDeferRecommendation, width).forEach((line) => rows.push(row('├─ ', line)));
  }
  // The rail is one visual unit, not a dump of independent labeled lines.
  // User prerequisites precede diagnostics; automatic-work actions close it.
  // Prerequisites are prose, not single-line diagnostics. Redact the full
  // value before previewing or wrapping it. Detailed status offers a larger
  // bounded view; the compact card links to it.
  const prose = (label: 'next' | 'why' | 'resume', value: string, color: DisplayColor): void => {
    const safe = uiSafeText(value, true);
    const compactValue = compact && label === 'next'
      ? humanTextPreview(safe, Math.max(80, width * 2 - 24))
      : compact && label === 'why' && status.prerequisite !== 'reason'
        ? humanTextPreview(safe, width >= 200 ? Math.max(160, width * 2 - 24) : Math.max(80, width - 16))
        : safe;
    const maxRows = compact ? (label === 'why' && status.prerequisite !== 'reason' && width < 200 ? 1 : 2) : 32;
    wrap(`${label}: ${compactValue}`, Math.max(1, width - WIDGET_HORIZONTAL_MARGIN - 3), maxRows)
      .forEach((line, index) => rows.push(row(index === 0 ? '├─ ' : '│  ', line, color, true)));
  };
  if (status.checkAt && !compact) rows.push(row('├─ ', `check: ${humanCheckTime(status.checkAt)}`, 'accent'));
  if (status.wakeOwner && !(compact && status.checkAt)) {
    wrap(`wake: ${status.wakeOwner}`, Math.max(1, width - WIDGET_HORIZONTAL_MARGIN - 3), 3)
      .forEach((line, index) => rows.push(row(index === 0 ? '├─ ' : '│  ', line, 'dim', true)));
  }
  if (status.prerequisite === 'reason' && status.blocker) prose('why', status.blocker, 'warning');
  if (status.actionability === 'user' || status.wakeOwner) {
    const action = status.prerequisite === 'action' ? frameTweakSuggestion(status.nextAction) ?? status.nextAction : status.nextAction;
    prose('next', action, status.prerequisite === 'action' ? 'warning' : 'dim');
  }
  if (status.blocker && status.prerequisite !== 'reason') prose('why', status.blocker, status.prerequisite === 'action' ? 'text' : 'warning');
  else if (compact && status.checkAt && g?.pauseReason) prose('why', g.pauseReason, 'dim');
  // Admission holds own the action rail; the saved claim still needs its
  // parked/no-verdict meaning without implying an auditor is running.
  if (g && isCompletionAuditNoVerdict(g) && (status.execution === 'blocked' || status.execution === 'dormant')) {
    rows.push(row('├─ ', 'completion audit: parked — no review recorded', 'warning'));
    rows.push(row('│  ', 'the stored completion claim was not evaluated — the audit waits while the item is paused'));
    // Field 2026-11-09: the card never named WHY the claim was parked, so the
    // only diagnosis on screen was the action line's guess. Show the recorded
    // cause instead of letting the reader infer an auditor fault.
    rows.push(row('│  ', `why: ${formatCompletionAuditParkCause(g.pendingCompletion?.recoveryReason)}`, 'dim'));
  }
  // A blocked glance card is for the person's prerequisite, not the agent's
  // internal durable/defer taxonomy. Detailed status retains the judgment.
  if (status.resumeAction) {
    const resumeCmd = status.resumeAction.match(/\/(?:goal|list) resume\b/)?.[0];
    const resumeText = compact && resumeCmd ? `after that, ${resumeCmd}` : status.resumeAction;
    prose('resume', resumeText, 'dim');
  }
  if (status.workflowIssue) rows.push(row('├─ ', `workflow: ${status.workflowIssue}`, 'warning'));
  if (terminal && progress) rows.push(row('├─ ', progress));
  // Live audit rows already carry phase evidence + the user action — the
  // generic unconfirmed rail would contradict them on the same card.
  if (!terminal && status.execution !== 'blocked' && !auditingLive && (!compact || rows.length < 5)) {
    const activity = status.workflow === 'settling' ? 'approval recorded · settlement owed'
      : status.lastActivityAt !== undefined ? `last progress ${fmtElapsed(now - status.lastActivityAt)} ago · ${status.provenance}`
      : status.execution === 'running' ? 'current-owner turn observed'
      : status.execution === 'waiting' ? 'wake registered · activity unknown/stale'
      : status.execution === 'tool-wait' ? 'current-owner tool within budget'
      : status.execution === 'queued' ? 'turn queued · execution not yet observed' : 'execution unconfirmed · saved work retained';
    const retry = status.retryKind === 'hourly' ? 'hourly recovery probe armed'
      : status.retryAt ? `${status.execution === 'retry-armed' ? 'recovery timer armed' : 'retry schedule saved, not confirmed'} · ${Date.parse(status.retryAt) > now ? `in ${fmtElapsed(Date.parse(status.retryAt) - now)}` : 'deadline due'}` : activity;
    rows.push(row('├─ ', retry));
  }
  if (!terminal && status.compaction && !(compact && status.actionability === 'user') && (!compact || (status.compaction.tokens !== undefined
    && status.compaction.tokens >= status.compaction.threshold))) {
    rows.push(row('├─ ', compactionStatusText(status.compaction)));
  }
  const provenance = terminal ? [] : modelProvenanceLines(extras?.modelProvenance, width);
  // Detailed status retains all model/owner facts. In the glance card these
  // give way to actionable blockers, never the other way round.
  const tail = status.actionability === 'user' || (g?.status === 'paused' && pauseKind(g) === 'wait' && state.mainModelRecovery)
    ? 'details: /glla status' : status.wakeOwner ? 'details: /glla status' : `next: ${status.nextAction}`;
  const modelBudget = compact ? Math.max(0, 5 - rows.length) : provenance.length;
  provenance.slice(0, modelBudget).forEach(value => rows.push(row('├─ ', value)));
  if (!compact) {
    // v0.28.24: no work id in user-facing text — owner keys and attempt
    // ids are internal plumbing. The phase alone is the durable fact.
    rows.push(row('├─ ', `provenance: ${status.provenance}`));
    if (state.goal?.pendingCompletion) rows.push(row('├─ ', `saved audit phase: ${state.goal.pendingCompletion.phase ?? 'legacy'}`));
  }
  // Closer stays dim like every legacy card tail; the rail position already
  // says "this is the action", color must not shout it twice.
  rows.push(row('└─ ', tail, 'dim'));
  return rows;
}
function buildTaskProgressText(goal: Goal): string {
  const total = countTotal(goal), done = countDone(goal);
  return `${done}/${total} ${meter(total > 0 ? done / total : 0)} tasks`;
}

export function buildStatusText(state: State, audit?: AuditDisplayProgress | null, now = Date.now(), theme?: DisplayTheme, extras?: WidgetExtras, width?: number): string | undefined {
  audit = scopedAuditProgress(state, audit, extras);
  const shared = extras?.uiStatusContext ? projectDisplayStatus(state, audit, { ...extras.uiStatusContext, now }, extras.respecAuditLiveScope) : undefined;
  // Adapter boundary: background waits, waiting-only queues, live audit
  // objects and stale-handle interruptions keep their exact legacy lines
  // (behavioral pins) — disjoint states, so the renderers never contradict.
  // Everything else rides the shared projection footer.
  const waitingOnly = (!state.goal && (state.list?.length ?? 0) > 0) ? waitingListStatus(state, now, theme, width) : undefined;
  const auditingLive = (state.goal?.status === "auditing" && audit && shared?.execution !== 'blocked' && shared?.execution !== 'dormant') ? auditingStatusText(state, state.goal, audit, now, theme, extras, width) : undefined;
  const interruptedActive = (state.goal?.status === "active" && state.goal.interruptedAt)
    ? interruptedActiveStatus(state.goal, theme, heldLoop(state) ? paint(theme, "warning", " · loop⏸held") : "") : undefined;
  const base = shared
    ? shared.execution === 'blocked' || shared.execution === 'dormant' ? buildUiStatusFooter(shared, now, theme, width)
      : backgroundStatus(state, theme) ?? waitingOnly ?? auditingLive ?? interruptedActive ?? buildUiStatusFooter(shared, now, theme, width)
    : backgroundStatus(state, theme) ?? buildStatusTextBase(state, audit, now, theme, extras, width);
  // Audit 2026-09-07: the worker summary rides the status on EVERY branch
  // including auditing — suppressing it there hid hung/aborting children
  // behind the audit (HUNG is never silent). The auditor stays a distinct
  // block inside the card; the one-segment summary does not merge them.
  const withAgentSummary = base && extras?.agents?.line
    ? `${base} · ${extras.agents.line.replace(/^●\s*/, "")}`
    : base;
  // v0.38.73: run-to-done is a consent state the user must see at a glance
  // — an auto-running goal must never look supervised.
  const view = stateWorkView(state, observedWorkActivity(extras, now));
  // The status line already names lifecycle via the icon + word (active/paused/etc.)
  // and activity via recent tool evidence. Only append a separate segment when
  // the projection disambiguates a state the visible badge does not already
  // expose (an owned background wait, not a supervised retry) or names a
  // non-trivial activity. Supervised-recovery waits use the ⏳ auto-retrying
  // badge and must not gain a duplicate "lifecycle: waiting" segment.
  const ownedBackgroundWait = !!view.wait && !view.wait.legacy;
  const lifecycleAddsInfo = !shared && !backgroundDisplay(state) && (ownedBackgroundWait
    || (view.lifecycle === "running" && view.activity !== "unknown" && view.activity !== "auditing"));
  const withActivity = withAgentSummary && lifecycleAddsInfo
    ? `${withAgentSummary} · lifecycle: ${view.lifecycle} · activity: ${view.activity}`
    : withAgentSummary;
  const withMode = withActivity && state.goal?.runToDone === true
    ? `${withActivity} · run to done`
    : withActivity;
  // v0.38.44 (field 20260909_161057): the running version rides the tail
  // of EVERY branch — a stale session must be visible at a glance, not
  // discoverable via a command. The update nudge appears only when the
  // sidecar cache proves the registry is ahead; render never touches the
  // network (refresh rides the command-contact gate).
  const versionTail = extras?.versionTail ? ` ${extras.versionTail}` : "";
  const withVersion = withMode && versionTail ? `${withMode}${versionTail}` : withMode;
  if (shared || !withVersion || typeof state.supervisorPausedAt !== "number") return truncateStatusToWidth(withVersion, width);
  return truncateStatusToWidth(withVersion.replace(/^glla:/, `glla: ${paint(theme, "warning", "⏸ supervisor")} ·`), width);
}

/** Status-line width budget — the auditing/paused/loop branches concatenate
 * meter, tally, badges, verdict age, and the worst-child summary with no
 * truncation, so a narrow terminal wrapped the trailing segment into a
 * stray next line. Cell/ANSI-aware via pi-tui (CJK-safe); width omitted
 * keeps the legacy untruncated line for headless/test callers. */
function truncateStatusToWidth(line: string | undefined, width?: number): string | undefined {
  if (!line || width === undefined) return line;
  return tuiTruncateToWidth(line, Math.max(0, width), "…");
}

/** v0.38.105 (note.md Next: "looks frozen"): the loop's cadence countdown.
 * Between iterations the scheduler honors minimumIterationIntervalMs after
 * lastIterationCompletedAt — up to minutes of intentional quiet that used to
 * render as a bare QUEUED with no next-tick signal, so users (and the loop
 * agent itself) read a healthy cadence gap as a wedge. Mirrors the
 * scheduleLoopTickWithUrgency gap computation; /loop status already shows
 * the same countdown, this puts it on the always-visible surfaces. */
export function loopCadenceCountdown(l: { minimumIterationIntervalMs?: number; lastIterationCompletedAt?: string }, now = Date.now()): string | undefined {
  const intervalMs = l.minimumIterationIntervalMs;
  const completedAt = l.lastIterationCompletedAt ? Date.parse(l.lastIterationCompletedAt) : Number.NaN;
  if (intervalMs === undefined || !Number.isFinite(completedAt)) return undefined;
  const remaining = completedAt + intervalMs - now;
  return remaining > 0 ? `next tick in ${fmtElapsed(remaining)}` : undefined;
}

// A stale-handle interrupt keeps the goal ACTIVE but outranks every other
// operational note — one implementation for the legacy base path and the
// shared-projection path (v0.28.1 S1/S2).
function interruptedActiveStatus(g: Goal, theme?: DisplayTheme, heldSuffix = ""): string {
  const label = interruptedForNoStart(g)
    ? "⚠ turn start not observed — automatic retry held"
    : "⚠ interrupted — stale handle · /new (or a fresh session_start) rebinds";
  return `glla: ${paint(theme, "error", label)}${heldSuffix}`;
}
function auditingStatusText(state: State, g: Goal, audit: AuditDisplayProgress | null | undefined, now: number, theme?: DisplayTheme, extras?: WidgetExtras, width?: number): string {
  const held = heldLoop(state);
  const heldSuffix = held ? paint(theme, "warning", " · loop⏸held") : "";
  {
    const host = paint(theme, "accent", MAIN_HOST_LABEL);
    if (auditRecoveryPending(g)) {
      return `glla: ${host} · ${paint(theme, "warning", "audit recovery pending")}${heldSuffix}`;
    }
    const phase = auditorDisplayPhase(g, audit, now);
    const live = auditorHasLiveEvidence(audit, phase, now);
    // v0.34.86: objective-vocabulary phase label when progress signals are
    // on — "auditor reading source…" names the work the coarse "thinking"
    // label hid. Opt-out via auditorProgressSignals.
    const signals = extras?.auditorProgressSignals !== false;
    // v0.38.99: same precedence as the card — see durablePhaseOverride:
    // settling, workerless, and contradicted-starting claims are named by
    // their durable phase; any other real progress object speaks for itself.
    const durableLabel = durablePhaseOverride(g.pendingCompletion, audit, now);
    const toolWait = auditorToolWait(audit, phase, now);
    const unconfirmed = phase === 'running' && !live && !toolWait;
    const observed = durableLabel
      ?? (toolWait ? `waiting on ${sanitizeDisplayText(audit!.currentTool!)}` : undefined)
      ?? (unconfirmed ? 'execution unconfirmed' : undefined)
      ?? (signals && phase === "running" && live
        ? (auditorProgressPhaseLabel(audit) ?? auditorPhaseForDisplay(audit, phase, live, now))
        : auditorPhaseForDisplay(audit, phase, live, now));
    // v0.35.15: leading phase glyph + draining activity meter — a glance
    // answers "is the audit alive?" without reading the sentence.
    const phaseText = `auditor ${unconfirmed ? '?' : auditorPhaseGlyph(phase)} ${observed}`;
    const color = toolWait ? 'accent' : auditorPhaseTone(phase, live);
    const activityMeter = auditorActivityMeter(audit, phase, now);
    const label = live
      ? `${paint(theme, color, phaseText)} ${paint(theme, "accent", activityMeter)} ${activityBadge("AUDITOR · DETACHED · LIVE", now, theme)}`
      : `${paint(theme, color, phaseText)} ${paint(theme, color === "warning" || color === "error" ? color : "dim", activityMeter)}`;
    // The persistent footer is the liveness surface only: host, phase, and
    // freshness. The auditor card above already owns the transition hint
    // ("next:"), the worker attribution ("detached worker"), and the
    // verdict tally ("audits: …") — repeating them here doubled every fact
    // on screen (Screenshot 20260914). One surface per fact.
    const quietAge = phase === "quiet" ? auditorActivityAge(audit, now) : undefined;
    const quietSuffix = quietAge !== undefined ? ` · silent ${fmtElapsed(quietAge)}` : "";
    // Execution evidence leads every layout's footer, before host decoration,
    // so a narrow detailed footer cannot hide a quiet/stalled/unknown worker.
    const compactPrefix = `${paint(theme, color, durableLabel ?? (toolWait ? `AUDIT TOOL WAIT · ${sanitizeDisplayText(audit!.currentTool!)} ${fmtElapsed(now - audit!.currentToolStartedAt!)} / ${fmtElapsed(audit!.toolTimeoutMs!)}` : phase === "running" ? live ? "AUDIT RUNNING" : "AUDIT UNCONFIRMED" : phase === "quiet" ? "AUDIT QUIET — may be stuck" : phase === "stalled" ? "AUDIT STALLED — no worker responds" : phase === "blocked" ? "AUDIT BLOCKED" : phase === "queued" ? "AUDIT STARTING" : "AUDIT REVIEW"))} · `;
    const activityAge = auditorActivityAge(audit, now);
    const freshness = extras?.compactAuditCard && phase !== "quiet" && !toolWait
      ? `${activityAge !== undefined ? `activity ${fmtElapsed(activityAge)} ago` : "no worker activity yet"} · `
      : "";
    const latestAction = auditorLatestAction(g, audit, now, width);
    return `glla: ${compactPrefix}${unconfirmed ? `${g.policy === 'list' ? '/list show' : '/goal status'} · ` : ''}${freshness}${latestAction ? `${latestAction} · ` : ''}${host} · ${label}${quietSuffix}${heldSuffix}`;
  }
}

function buildStatusTextBase(state: State, audit?: AuditDisplayProgress | null, now = Date.now(), theme?: DisplayTheme, extras?: WidgetExtras, width?: number): string | undefined {
  if (state.loop?.builder && state.loop.builder.phase !== "complete" && (state.loop.active || !state.goal)) {
    const l = state.loop, builder = l.builder!, coverage = respecCoverage(builder);
    const stopped = projectExplicitlyStopped(l);
    const retry = builder.audit?.infrastructureRetry;
    if (l.active && builder.phase === "auditing" && retry?.pendingEpisode) return `glla: project no verdict · ${safeDiagnostic(retry.diagnostic) ?? retry.failureClass} · retry ${new Date(retry.nextRetryAt).toISOString()}`;
    return `glla: project ${paint(theme, builder.phase === "complete" ? "success" : !l.active ? "warning" : "accent", !l.active && builder.phase === "auditing" ? stopped ? "audit stopped — /loop status" : "audit held — /loop resume" : builder.phase)}${l.active || builder.phase === "complete" || builder.phase === "auditing" ? "" : stopped ? " · stopped" : " · held"} · increment ${builder.cycle} · verified ${coverage.verified}/${coverage.total} · remaining ${coverage.remaining} · blocked ${coverage.blocked}${l.active && builder.phase === "auditing" ? ` · ${respecAuditStatus(builder, now, extras?.respecAuditLiveScope)}` : ""}`;
  }
  if (state.loop?.active) {
    const l = state.loop;
    if (l.infrastructureRetry) return `glla: loop no verdict · ${l.infrastructureRetry.failureClass} · ${safeDiagnostic(l.infrastructureRetry.diagnostic) ?? "No diagnostic recorded"} · retry ${new Date(l.infrastructureRetry.nextRetryAt).toISOString()}`;
    // v0.26.1: surface the refire streak — a spinning supervisor is the
    // zombie signature (hegemon incident: 619 refires, 0 turns).
    const stallSuffix = (extras?.stalls ?? 0) > 0 ? ` · ${paint(theme, "warning", `stalls:${extras!.stalls}`)}` : "";
    const cadence = loopCadenceCountdown(l, now);
    const cadenceSuffix = cadence ? ` · ${paint(theme, "dim", cadence)}` : "";
    // v0.36.1: loop-only supervision now receives the same evidence-backed
    // state marker as goals. Without this, a loop's iteration counter moved
    // while the user still had to infer whether pi was working or waiting.
    const activityMarker = activityStatusMarker(foldWatchingActivity(extras?.activity), now, theme);
    const activityPrefix = activityMarker ? `${activityMarker} ${paint(theme, "dim", "·")} ` : "";
    // v0.23.0: metricless spec loop — no arrow/best/stall, no plateau.
    if (!l.measureCmd) {
      return `glla: ${activityPrefix}loop ${paint(theme, "accent", "∞")} iter ${l.iteration}${l.maxIterations > 0 ? `/${l.maxIterations}` : ""} · metricless${stallSuffix}${cadenceSuffix}`;
    }
    const arrow = paint(theme, "accent", l.direction === "min" ? "↓" : "↑");
    const stallText = `stall ${l.stallCount}/${l.plateauWindow}`;
    const stall = l.stallCount >= l.plateauWindow - 1 ? paint(theme, "warning", stallText) : stallText;
    return `glla: ${activityPrefix}loop ${arrow} iter ${l.iteration}/${l.maxIterations > 0 ? l.maxIterations : "∞"} · best ${l.bestValue ?? "n/a"} · ${stall}${stallSuffix}${cadenceSuffix}`;
  }
  const g = state.goal;
  const held = heldLoop(state);
  if (state.loop && !state.loop.active && state.mainModelRecovery?.kind === "loop") {
    const summary = formatMainModelRecoveryStatus(state.mainModelRecovery, extras?.mainModelFallbacks, now, extras?.mainModelRecoveryRuntime);
    return `glla: ${paint(theme, "warning", "⏳ loop recovery")}${summary.map((line) => ` · ${line.replace(/^Main-model recovery: /, "")}`).join("")}`;
  }
  // v0.28.17: a held loop rides every goal state as a compact suffix.
  const heldSuffix = held ? paint(theme, "warning", " · loop⏸held") : "";
  if (!g) {
    if (state.mainModelRecovery) {
      const summary = formatMainModelRecoveryStatus(state.mainModelRecovery, extras?.mainModelFallbacks, now, extras?.mainModelRecoveryRuntime);
      return `glla: ${paint(theme, "warning", "⏳ main-model recovery")}${summary.map((line) => ` · ${line.replace(/^Main-model recovery: /, "")}`).join("")}`;
    }
    if (held) return `glla: loop ${paint(theme, "warning", "⏸ held")} · iter ${held.iteration} — /loop to resume`;
    if ((state.list?.length ?? 0) > 0) return waitingListStatus(state, now, theme, width);
    return undefined;
  }
// The auditing footer is the liveness surface for a live audit object — one
// implementation shared by the legacy base path and the shared-projection
// path (which routes here when an audit object is present). Saved/stale
// claims without an object stay on the projection footer (unconfirmed).
  if (g.status === "auditing") {
    return auditingStatusText(state, g, audit, now, theme, extras, width);
  }
  if (g.status === "paused") {
    // v0.28.22: the status line names the ACTIONABILITY, not the reason —
    // "decision needed" / "action needed" / "waiting" tell you at a glance
    // whether the session needs you. Legacy pauses keep the reason dump.
    // v0.34.1: the policy word leaves the status line — the widget's head
    // chip already names the type ("list item"), so "glla: list ⏸ …" doubled
    // it. Status line = state/actionability only.
    if (isCompletionAuditNoVerdict(g)) {
      // v0.34.87: surface separation — a paused item is NOT host-bearing.
      // The old line claimed "MAIN HOST · SUPERVISING" while the card read
      // "paused · 1h 31m": two contradictory surfaces (note.md Screenshots
      // 161659/161718). The MAIN host is not supervising anything while the
      // item is parked; the status line leads with the pause (goal state)
      // and names the resume action — glla's "session idle, awaiting
      // /list resume". The v0.34.57 MAIN_HOST_LABEL guard still covers
      // host-bearing states (auditing); this paused state is deliberately
      // not host-bearing anymore.
      const resume = g.policy === "list" ? "/list resume" : "/goal resume";
      const retryAt = g.pendingCompletion?.recoveryRetryAt
        ? Date.parse(g.pendingCompletion.recoveryRetryAt)
        : g.pauseResumeAt ? Date.parse(g.pauseResumeAt) : Number.NaN;
      const retry = Number.isFinite(retryAt)
        ? retryAt <= now ? "auto-retry due now" : `auto-retry in ${fmtElapsed(retryAt - now)}`
        : resume;
      return `glla: ${paint(theme, "warning", "⏸ paused")} · ${paint(theme, "dim", "completion audit parked — no review recorded")} · ${retry}${pausedStatusSuffix(g, state, extras, now, true)}${heldSuffix}`;
    }
    const kind = pauseKind(g);
    if (kind === "decision") return `glla: ${paint(theme, "accent", "⏸ decision needed")}${pausedStatusSuffix(g, state, extras, now, false, true)}${heldSuffix}`;
    if (kind === "error" && isCompactionRecoveryHold(g)) {
      // Reserve the scarce footer segment for the real action, not a reason
      // followed by a duplicated lifecycle/owner/queue report that Pi clips.
      const resume = g.policy === "list" ? "/list resume" : "/goal resume";
      return `glla: ${paint(theme, "warning", resume)} · compaction stopped`;
    }
    // v0.39.31 (incident Screenshot_20261012_110844/111046): a settling
    // claim is settled — the verdict is durable, the archive is owed. Name
    // the state on the footer so the user does not read a parked
    // settlement as "auto-retry" / "action needed". A retry that races
    // the archive is fenced upstream in retryStoredCompletionAudit; this
    // branch names the durable fact for the surface. Phrasing preserves
    // the existing audit-lifecycle surface test which expects "settling",
    // "the terminal archive is owed", and "/goal resume finishes it" —
    // the next action names the obligation, not a generic resume.
    if (isSettlingClaim(g.pendingCompletion)) {
      const resume = g.policy === "list" ? "/list resume" : "/goal resume";
      return `glla: ${paint(theme, "accent", "⏸ settled")} · ${paint(theme, "dim", "settling · verdict applied · the terminal archive is owed")} · ${paint(theme, "accent", `${resume} finishes it`)}${pausedStatusSuffix(g, state, extras, now, true)}${heldSuffix}`;
    }
    if (kind === "error") return `glla: ${paint(theme, "error", `⏸ action needed — ${truncate(displayPauseReason(g.pauseReason ?? ""), 30)}`)}${pausedStatusSuffix(g, state, extras, now, false, true)}${heldSuffix}`;
    // v0.38.64 (021655): standby joins this gate so its waiting label
    // renders here instead of falling through to the generic paused line.
    if (kind === "wait" || kind === "blocked" || kind === "standby") {
      // v0.34.12: live countdown (the UI ticker keeps rendering through a
      // timed wait) — "auto-retry in 23m" beats a static clock time, and a
      // freshly-passed resumeAt says "resuming…" instead of lying about the
      // past. v0.38.31: "resuming…" shares the transition grace window — a
      // retry time long past with no dispatch reads "retry overdue".
      // Every retry-class pause renders the same ⏳ auto-retrying… line +
      // countdown; blocked pauses without a recovery timer render as
      // ⏸ action needed. A main-model manual hold names its recovery owner.
      // 2026-09-16: a bare timed pause with NO durable recovery evidence is
      // a deliberate user wait — "⏸ waiting for you", never "auto-retrying".
      const rms = g.pauseResumeAt ? Date.parse(g.pauseResumeAt) - now : Number.NaN;
      const supervised = isSupervisedWait(g);
      const when = !Number.isFinite(rms) ? ""
        : rms > 0 ? ` · ${supervised ? "auto-retry" : "auto-continue"} in ${fmtElapsed(rms)}`
        : -rms >= PAUSED_RESUME_GRACE_MS ? ` · ${supervised ? "retry" : "auto-continue"} overdue` : " · resuming…";
      if (kind === "blocked") {
        // A pending timer means no action is needed — "action needed ·
        // auto-retry in Xs" contradicts itself on one chip. Name the
        // timer alone; without a timer the next-action suffix distinguishes
        // a saved prerequisite from a plain resume.
        const label = state.mainModelRecovery?.manualResumeRequired === true
          ? "⏸ manual recovery hold"
          : when
            ? `⏸${when.replace(/^ · /, " ")}`
            : "⏸ action needed";
        return `glla: ${paint(theme, "warning", label)}${pausedStatusSuffix(g, state, extras, now, false, true)}${heldSuffix}`;
      }
      // v0.38.64 (021655): standby waits on a background agent — dim
      // waiting label, never the warning "action needed".
      if (kind === "standby") {
        return `glla: ${paint(theme, "dim", "⏸ waiting on background agent")}${pausedStatusSuffix(g, state, extras, now)}${heldSuffix}`;
      }
      // v0.34.102 (field: dracon-platform 2026-08-08 091828 "pi did not
      // start a turn"): a wait-pause parked on mainModelRecovery must name
      // the blocker, not promise a live retry. "auto-retrying · auto-retry
      // in 42m" read as pi actively starting turns; in fact NO turn starts
      // while the goal is parked in recovery. Mirror the queued-envelope
      // wording so both surfaces agree. Do not promise a provider-side reset
      // time; the hourly retry is only an extra retry.
      const parked = state.mainModelRecovery?.retryAt ? Date.parse(state.mainModelRecovery.retryAt) : Number.NaN;
      if (Number.isFinite(parked) || state.mainModelRecovery?.pendingModelSwitch) {
        // v0.39.19 (field 2026-10-09 — "seemingly we gave up"): a bare
        // "retry scheduled" next to a 300m countdown reads as abandoned.
        // Name the attempt count, the absolute probe time, and the fact
        // that no action is needed — all three are durable facts, not
        // promises (the probe time is ours; provider reset is not claimed).
        const attempts = state.mainModelRecovery?.attempts;
        const attemptSeg = typeof attempts === "number" && Number.isFinite(attempts) && attempts > 0
          ? ` · attempt ${attempts}` : "";
        const whenSeg = Number.isFinite(parked)
          ? parked > now
            ? ` · next probe ${new Date(parked).toISOString().slice(11, 16)}Z (in ${fmtElapsed(parked - now)})`
            : " · probe due — dispatching"
          : "";
        const label = `⏳ main-model recovery — automatic retry scheduled${attemptSeg}${whenSeg} · no action needed`;
        return `glla: ${paint(theme, "dim", label)}${pausedStatusSuffix(g, state, extras, now)}${heldSuffix}`;
      }
      if (!supervised) {
        return `glla: ${paint(theme, "dim", `⏸ ${Number.isFinite(rms) ? "scheduled wait" : "waiting for you"}${when}`)}${pausedStatusSuffix(g, state, extras, now)}${heldSuffix}`;
      }
      return `glla: ${paint(theme, "dim", `⏳ auto-retrying${when}`)}${pausedStatusSuffix(g, state, extras, now)}${heldSuffix}`;
    }
    // v0.38.99 (closure): a paused goal can still owe an audit outcome — most
    // visibly an APPROVED settlement whose terminal archive never landed. The
    // status line used to fall through to the generic legacy pause chip here,
    // so the owed state and the command that finishes it were absent while
    // `/glla status` named both. It sits AFTER the pause-class branches on
    // purpose: a decision/error/timed-retry pause already names its own
    // action, and an armed retry must keep its countdown (151113).
    const owedPauseKind = pauseKind(g);
    if (g.pendingCompletion && owedPauseKind !== "decision" && owedPauseKind !== "error" && !Number.isFinite(g.pauseResumeAt ? Date.parse(g.pauseResumeAt) : Number.NaN)) {
      const owed = auditLifecycleProjection(g.pendingCompletion, { now, resumeCommand: g.policy === "list" ? "/list resume" : "/goal resume" });
      if (owed && !owed.terminal) {
        return `glla: ${paint(theme, "warning", `⏸ ${owed.label}`)} · ${paint(theme, "dim", owed.nextAction)}${pausedStatusSuffix(g, state, extras, now, true)}${heldSuffix}`;
      }
    }
    const label = `paused ⏸ ${truncate(displayPauseReason(g.pauseReason ?? ""), 40)}`;
    return `glla: ${paint(theme, pauseIsError(g) ? "error" : "warning", label)}${pausedStatusSuffix(g, state, extras, now)}${heldSuffix}`;
  }
  if (g.status === "active") {
    // The footer is a glance/liveness surface. Recovery details belong to the
    // card (and the full /goal status report), not a second horizontally
    // concatenated copy here. This keeps exceptions readable without making
    // a healthy WORKING line look like an incident.
    // v0.28.1 (S1/S2): a stale-handle interrupt keeps the goal ACTIVE.
    // It outranks any older operational note on the same state snapshot.
    if (g.interruptedAt) {
      return interruptedActiveStatus(g, theme, heldSuffix);
    }
    const attention = activeAttention(g);
    if (attention) {
      return `glla: ${paint(theme, attention.color, `⚠ ${attention.label}`)}${heldSuffix}`;
    }
    const activity = goalDisplayActivity(g, extras, now);
    // v0.34.97: while the post-compaction grace window is open, surface
    // "compacting…" so the user knows the session just shrank. The chip
    // survives reload because lastCompactionAt is persisted on State.
    const compactAgeMs = state.lastCompactionAt ? now - state.lastCompactionAt : Number.POSITIVE_INFINITY;
    const compacting = Number.isFinite(compactAgeMs) && compactAgeMs >= 0 && compactAgeMs < 180_000; // COMPACTION_GRACE_MS = 3 min
    if (compacting) {
      return `glla: ${paint(theme, "warning", `⏳ compacting… (${fmtElapsed(compactAgeMs)} ago)`)}${heldSuffix}`;
    }
    if (activity === "awaiting-first-turn") {
      return `glla: ${activityStateBadge("AWAITING FIRST TURN", theme, "warning")}${heldSuffix}`;
    }
    if (activity === "idle") {
      // Audit 2026-09-07 (DECIDED: head owns liveness): the status keeps
      // state + counts only. Freshness tails (`last host activity`,
      // `last stream`) duplicated the card-head `stream {age}` readout —
      // one surface owns liveness so the two can never disagree.
      // v0.38.38 (field 20260909_002132): the elapsed `total …` duplicated
      // the card head too (other sessions' tab strips showed
      // `glla: [WORKING] total …` under a card already reading it) — the
      // card owns the timer now; the status line keeps state + counts.
      const idleDetails = [
        (state.list?.length ?? 0) > 0 ? `${state.list!.length} queued` : "",
      ].filter(Boolean);
      return `glla: ${activityStateBadge("IDLE", theme, "warning")}${idleDetails.length > 0 ? ` ${idleDetails.join(" · ")}` : ""}${heldSuffix}`;
    }
    // v0.34.39: distinguish durable state from evidence of a live host turn.
    // A spinner is reserved for recent stream/tool evidence; BUSY without
    // that evidence is deliberately static so a hung provider cannot look
    // like progress. Queued work is neither idle nor currently executing.
    if (activity === "busy") {
      const busyDetails = [
        g.taskList ? `${countDone(g)}/${countTotal(g)} tasks` : "",
        (state.list?.length ?? 0) > 0 ? `${state.list!.length} queued` : "",
      ].filter(Boolean);
      return `glla: ${activityStateBadge("BUSY", theme, "warning")}${busyDetails.length > 0 ? ` ${busyDetails.join(" · ")}` : ""}${heldSuffix}`;
    }
    // v0.34.16: a fresh session_start owns the handoff. A cold boot still
    // follows the global autoResume setting, so the widget names the actual
    // lifecycle rather than promising terminal keystroke recovery.
    // v0.24.7: list policy gets its own wording — a queue item is not a goal.
    // v0.28.11 (U10): goal policy joins it — "list 29" read as a command
    // fragment; "29 queued" says what the number IS. Both policies now
    // render "… · N queued".
    const n = state.list?.length ?? 0;
    const live = activity === "working";
    const queued = activity === "queued";
    const monitoring = activity === "monitoring";
    // Audit 2026-09-07 (DECIDED: head owns liveness): WORKING is a static
    // state badge now — the animated LIVE capsule duplicated the head
    // lifesign on the same evidence. The evidence gate stays upstream in
    // goalDisplayActivity: this badge only renders on real activity.
    const marker = live
      ? activityStateBadge("WORKING", theme, "accent")
      : monitoring
        ? activityStateBadge("👁 MONITORING", theme, "dim")
        : queued
          ? activityStateBadge("⏳ QUEUED", theme, "accent")
          : activityStateBadge("ACTIVE", theme, "accent");
    // When recovery parks a queued goal, name the blocker — `[QUEUED] 12m
    // 26s` reads as a stalled queue with no WHY. State.mainModelRecovery is
    // the bounded envelope's parked state; the status line says what is
    // blocking without adding chat spam or a guessed reset time.
    const recovery = state.mainModelRecovery;
    const blockedByRecovery = queued && recovery && recovery.retryAt;
    const recoverySuffix = blockedByRecovery ? ` · parked on provider recovery` : "";
    // Keep the screenshot-proven order: state, then queue/task context.
    // It scans like a compact instrument readout and remains useful when
    // the above-editor card is hidden or scrolled away. Elapsed `total …`
    // lives on the card head only (v0.38.38, field 20260909_002132).
    const details = [
      g.taskList ? `${countDone(g)}/${countTotal(g)} tasks` : "",
      // v0.34.124: the QUEUED "why" — an accepted dispatch that pi has not
      // started. (The last-activity age that used to ride here moved to the
      // card head's `stream {age}` readout per the 2026-09-07 liveness
      // decision; note.md 221249's ticking-timer complaint is answered
      // there, not here.)
      queued && extras?.turnPending ? "awaiting pi turn" : "",
      monitoring ? "next check" : "",
      n > 0 ? `${n} queued` : "",
    ].filter(Boolean);
    return `glla: ${marker}${details.length > 0 ? ` ${details.join(" · ")}` : ""}${recoverySuffix}${heldSuffix}`;
  }
  // v0.34.65: a terminal goal names its outcome + wall duration instead of
  // clearing the segment (note.md 2026-08-07: "this seems weak for a complete
  // goal"). A held loop without a goal still outranks on its own.
  if (g.status === "complete" || g.status === "aborted") {
    const done = g.status === "complete";
    // v0.34.89: one-line dim SUMMARY, not a loud status claim. The full
    // verdict/reason lives in the archive + /goal status; the status bar
    // names the outcome + wall duration like history (Screenshot_20260807
    // _231205/231236 — the completed goal read as still-active work).
    return `glla: ${paint(theme, "dim", `${done ? "✓ done" : "✗ aborted"} · ${fmtElapsed(goalDurationMs(g, now))}`)}${heldSuffix}`;
  }
  if (held) return `glla: loop ${paint(theme, "warning", "⏸ held")} · iter ${held.iteration} — /loop to resume`;
  return undefined;
}

function countDone(g: Goal): number {
  let n = 0;
  const countAllDescendants = (ts?: any[]): number => {
    if (!ts) return 0;
    let c = 0;
    for (const s of ts) c += 1 + countAllDescendants(s.subtasks);
    return c;
  };
  const walk = (ts: Array<{ status: string; subtasks?: any[] }>) => {
    for (const t of ts) {
      if (t.status === "complete") {
        // Ported from Bjynt's PR #45: a closed parent covers its subtasks
        // (field: 2 closed parents with pending subtasks displayed "2/24"
        // for 6 real tasks). Mid-flight parents still count done subtasks
        // independently via the walk below.
        // v0.38.30 audit: count ALL descendants, not just direct children
        // (a closed parent with nested grandchildren under-read done).
        n += 1 + countAllDescendants(t.subtasks);
      } else if (t.subtasks) {
        walk(t.subtasks);
      }
    }
  };
  walk(g.taskList?.tasks ?? []);
  return n;
}

function countTotal(g: Goal): number {
  let n = 0;
  const walk = (ts: Array<{ subtasks?: any[] }>) => {
    for (const t of ts) {
      n++;
      if (t.subtasks) walk(t.subtasks);
    }
  };
  walk(g.taskList?.tasks ?? []);
  return n;
}

// ---- above-editor widget (multi-line panel) ----

/**
 * Widget lines for ctx.ui.setWidget("pi-glla", lines).
 * Returns undefined when nothing is worth showing.
 */
// Adapter boundary for the glance card: states with exact legacy pins
// keep their dedicated renderers (disjoint from the projection card, so no
// surface contradicts another). Everything else rides the shared card.
function needsLegacyWidget(state: State, audit?: AuditDisplayProgress | null, compactAuditCard = true): boolean {
  const g = state.goal;
  // No goal: waiting-only queues, parked recoveries and held loops each
  // have their own exact renderer (v0.35.61, v0.28.17).
  if (!g) return true;
  // A stale-handle interrupt owns a banner + durable-feedback closer.
  if (g.interruptedAt) return true;
  // A live audit object on the detailed card keeps the full legacy card.
  // The compact glance embeds the same rows under the projection header.
  if (g.status === "auditing" && audit && compactAuditCard === false) return true;
  // Parked no-verdict claims and durable disapproval tails are exact.
  if (g.status === "paused" && (isCompletionAuditNoVerdict(g) || latestAuditFeedback(g))) return true;
  return false;
}
export function widgetHeightBudget(rows: number): number {
  return Number.isFinite(rows) && rows > 0 ? Math.max(1, Math.min(12, Math.floor(rows / 3))) : 8;
}

/** Width/height are read on every paint, including resize, not cached at the
 * last agent event. This component is observational and owns no timers. */
export function responsiveWidget(renderRows: (width: number, maxRows: number) => string[] | undefined, terminalRows: () => number) {
  return {
    render(width: number): string[] {
      const max = widgetHeightBudget(terminalRows());
      return (renderRows(width, max) ?? []).slice(0, max)
        .map(line => tuiTruncateToWidth(line, Math.max(0, width), '…'));
    },
    invalidate(): void {},
  };
}

export function buildWidgetLines(state: State, audit?: AuditDisplayProgress | null, now = Date.now(), theme?: DisplayTheme, width?: number, extras?: WidgetExtras): string[] | undefined {
  audit = scopedAuditProgress(state, audit, extras);
  const shared = extras?.uiStatusContext ? projectDisplayStatus(state, audit, { ...extras.uiStatusContext, now }, extras.respecAuditLiveScope) : undefined;
  const background = shared?.execution === 'blocked' || shared?.execution === 'dormant' ? undefined : backgroundWidget(state, theme, width);
  const compact = extras?.compactAuditCard !== false;
  // Admission/storage stops outrank legacy parked claims too; an ordinary
  // paused no-verdict claim still keeps its exact parked renderer.
  const admissionHold = shared && (shared.execution === 'dormant'
    || (shared.execution === 'blocked' && (!!extras?.uiStatusContext?.persistenceHold
      || typeof state.loadHoldAt === 'number' || typeof state.supervisorPausedAt === 'number'
      || (shared.provenance === 'runtime' && shared.blocker === extras?.uiStatusContext?.evidence?.recovery?.hold))));
  const rawInner = background
    ?? (shared && (admissionHold || (state.goal?.status === 'auditing' && shared.execution === 'blocked') || !needsLegacyWidget(state, audit, compact))
      ? buildUiStatusCard(state, shared, now, theme, width, compact, extras, audit)
      : buildWidgetLinesInner(state, audit, now, theme, width, extras));
  const view = stateWorkView(state, observedWorkActivity(extras, now));
  // The widget is activity-first; lifecycle/activity projection lives on the
  // status line and on the dedicated background-wait card. Avoid injecting
  // a duplicate row that pushes activity-first cards past their budget.
  const inner = rawInner;
  const detailedAgents = extras?.agents?.lines ?? (extras?.agents?.line ? [extras.agents.line] : []);
  let withAgents: string[] | undefined = inner;
  if (detailedAgents.length > 0) {
    // Audit 2026-09-07: rows render bare and glyph-first (the approved
    // Option-2 shape — `├─ ▶ worker · art batch · quiet 31m`). The `agent: `
    // prefix burned ~7 cells before narrow-terminal truncation and told the
    // reader nothing the card context doesn't already say. Continuation
    // lines still trim their indent so wrapped detail aligns under the row.
    const agentLines = detailedAgents.map((line, index) => {
      const continuation = line.startsWith("  ");
      const text = continuation ? line.trimStart() : line;
      return `${index === 0 ? "├─" : "│ "} ${text}`;
    });
    if (inner) {
      // Keep the card footer last while making worker rows part of the same
      // detailed widget rather than appending a disconnected second footer.
      // Audit 2026-09-07: on the auditing card the worker rows used to land
      // between the auditor observations and the auditor `└─` footer,
      // visually attaching workers to the verifier block. Insert before the
      // auditor block instead so its observations + footer stay contiguous.
      const auditorAt = inner.findIndex((line) => line.includes("├─ auditor: "));
      const footerFromEnd = [...inner].reverse().findIndex((line) => line.startsWith("└─"));
      const insertAt = auditorAt >= 0
        ? auditorAt
        : footerFromEnd >= 0 ? inner.length - 1 - footerFromEnd : inner.length;
      withAgents = [...inner.slice(0, insertAt), ...agentLines, ...inner.slice(insertAt)];
    } else {
      // A worker can remain tracked while the parent card is temporarily
      // absent. Keep that activity visible instead of hiding it with the
      // rest of the empty state. v0.38.23: no command-hint footer —
      // extension meta is noise; the rows carry the information. Audit
      // 2026-09-07: no invented `● active workers` header either (headers
      // died in v0.38.23) — the count line leads when present, else the
      // bare rows stand alone.
      const orphanHead = extras?.agents?.line;
      withAgents = orphanHead ? [orphanHead, ...agentLines] : [...agentLines];
    }
  }
  // Retain operational facts from the retired status strip on the card.
  // A compact trim that drops the closer can re-attach them.
  let cardFoldFacts: string[] = [];
  if (withAgents && withAgents.length > 0) {
    const supervisorPaused = typeof state.supervisorPausedAt === 'number';
    const foldFacts = [
      supervisorPaused ? 'supervisor paused' : '',
      // v0.39.46: queue depth rode only the retired strip. A waiting list is
      // durable context the user must still see at a glance.
      // Queue depth is durable context that rode only the retired strip. Read
      // it from state so the fold works on every render path (the shared
      // projection is only built when a uiStatusContext exists).
      ((shared?.queueDepth ?? state.list?.length ?? 0) > 0) ? `${shared?.queueDepth ?? state.list?.length} queued` : '',
    ].filter(Boolean);
    if (foldFacts.length > 0) {
      const lastIndex = withAgents.length - 1;
      const lastLine = withAgents[lastIndex]!;
      const prefixMatch = lastLine.match(/^(└─ |├─ |│  |│ )/);
      // One surface per fact: a fact the card ALREADY carries must not be
      // appended a second time (the queue-depth row and the closer can name
      // the same count). Compare against the whole rendered card, ANSI-free.
      const plainCard = withAgents.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
      const uniqueFacts = foldFacts.filter((fact) => !plainCard.includes(fact));
      cardFoldFacts = uniqueFacts;
      if (uniqueFacts.length === 0) {
        // nothing to fold — the card is already complete
      } else {
        appendFactsToCard(withAgents, lastIndex, lastLine, prefixMatch?.[1] ?? "", uniqueFacts, theme, width);
      }
    }
  }
  // The card always reads as a finished block: a final `├─`/`│` row
  // promises continuation rows that never come (field 2026-09-08 220808 —
  // the active card ended on its action row, reading as cut off). Close
  // the tail whatever built it; rows that already close (`└─`, the head,
  // the spacer) are untouched. Tree prefixes are literal — paint wraps
  // content, never the glyph — so this holds themed too.
  if (withAgents && withAgents.length > 0) {
    const tailIndex = withAgents.length - 1;
    const tail = withAgents[tailIndex]!;
    const m = tail.match(/^(├─ |│  |│ )/);
    const prefix = m?.[1] ?? "";
    if (prefix) withAgents[tailIndex] = `└─ ${tail.slice(prefix.length)}`;
  }
  // v0.28.6 (E1): a persistence failure outranks everything — first line,
  // on every render, until a write lands again.
  let lines: string[] | undefined = withAgents;
  if (withAgents && isPersistenceDegraded()) {
    const err = lastPersistenceFailure();
    lines = [paint(theme, "error", `⚠ persistence degraded — .pi-glla writes failing (${truncate(err?.error ?? "disk error", 40)}); state in RAM`), ...withAgents];
  }
  // String-array widgets are wrapped by pi-tui's Text component, whose
  // paddingX=1 consumes one cell on each side. Keep every emitted line inside
  // that content width so long detail/status strings never wrap a trailing
  // segment (for example, `50s`) into a stray next line.
  if (lines) {
    const limit = extras?.maxWidgetLines;
    const max = typeof limit === 'number' && Number.isFinite(limit)
      ? Math.max(1, Math.min(32, Math.floor(limit))) : shared
        ? (compact ? (state.goal && auditorLatestAction(state.goal, audit, now) ? 10 : 8) : 32)
        : Number.MAX_SAFE_INTEGER;
    if (lines.length > max) {
      // Keep the headline and explicit inspection path even on tiny screens.
      // In larger budgets reserve field starts before wrapped continuations,
      // judgment history, worker rows or secondary runtime diagnostics.
      const footer = paint(theme, 'dim', width !== undefined && width < 24 ? '└─ /glla status' : '└─ more: /glla status');
      if (max === 1) lines = [lines[0]!];
      else {
        const priority = [0];
        const reasonFirst = shared?.prerequisite === 'reason' || (!shared && state.goal?.status === 'paused'
          && legacyManualPrerequisite(state.goal, state) && isResumeOnlyAction(state.goal.pauseSuggestedAction));
        for (const label of [...(reasonFirst ? ['why:', 'next:', 'you:'] : ['next:', 'you:', 'why:']), 'resume:', 'agent:', 'workflow:', 'retry:', 'fallback:', 'candidate:']) {
          const at = lines.findIndex(line => sanitizeDisplayText(line).startsWith(`├─ ${label}`));
          if (at >= 0) priority.push(at);
        }
        // A configured candidate must survive as a complete wrapped field
        // before optional objective/history rows when the geometry permits.
        const candidate = lines.findIndex(line => sanitizeDisplayText(line).startsWith('├─ candidate:'));
        if (candidate >= 0) for (let i = candidate + 1; i < lines.length - 1 && sanitizeDisplayText(lines[i]!).startsWith('│  '); i++) priority.push(i);
        priority.push(1);
        for (let i = 2; i < lines.length - 1; i++) priority.push(i);
        const selected = [...new Set(priority)].filter(i => i < lines!.length - 1).slice(0, max - 1).sort((a, b) => a - b);
        const kept = new Set(selected);
        const omitted = new Set<number>();
        for (let start = 0; start < lines.length - 1; start++) {
          // A reserved field that lost its wrapped continuation must SAY so.
          // The compact card's "agent:" field carries the required
          // corrections, so a silently dropped continuation presented a
          // mid-sentence fragment as the complete list of objections.
          if (!/^├─ (?:next|why|resume|candidate|agent|you):/.test(sanitizeDisplayText(lines[start]!))) continue;
          let end = start + 1;
          while (end < lines.length - 1 && sanitizeDisplayText(lines[end]!).startsWith('│  ')) end++;
          const range = selected.filter(index => index >= start && index < end);
          if (range.length && Array.from({ length: end - start }, (_, offset) => start + offset).some(index => !kept.has(index))) omitted.add(range[range.length - 1]!);
        }
        const keptLines = selected.map(i => omitted.has(i) ? tuiTruncateToWidth(`${lines![i]} …`, Math.max(1, (width ?? 120) - WIDGET_HORIZONTAL_MARGIN), '…') : lines![i]!);
        // Re-attach any folded fact no kept row still shows.
        const keptPlain = keptLines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
        const lostFacts = cardFoldFacts.filter((fact) => !keptPlain.includes(fact));
        const footerWithFacts = lostFacts.length > 0
          ? `${footer}${paint(theme, 'dim', ` · ${lostFacts.join(' · ')}`)}`
          : footer;
        lines = [...keptLines, footerWithFacts];
      }
    }
  }
  // Tree structure is decoration, not an independent liveness signal.
  // Normalize legacy plain prefixes after layout decisions, leaving already
  // styled semantic text intact and ANSI-aware width handling unchanged.
  lines = lines?.map(line => line.replace(/^([├└]─ |│\s*)/, prefix => paint(theme, 'dim', prefix)));
  const version = extras?.cardVersionTail?.replace(/^[·•‧\s|]+/, '').trimEnd();
  if (lines?.length && version) {
    const lastIndex = lines.length - 1;
    const last = lines[lastIndex]!;
    const withVersion = `${last}${paint(theme, 'dim', ` · ${uiSafeText(version)}`)}`;
    if (stripAnsi(last).trim() && (width === undefined || tuiVisibleWidth(withVersion) <= width - WIDGET_HORIZONTAL_MARGIN)) {
      lines[lastIndex] = withVersion;
    }
  }
  if (lines && width !== undefined) {
    const contentWidth = Math.max(0, width - WIDGET_HORIZONTAL_MARGIN);
    return lines.map((line) => tuiTruncateToWidth(line, contentWidth, "…"));
  }
  return lines;
}

function waitingListStatus(state: State, _now: number, theme?: DisplayTheme, width?: number): string {
  const queue = state.list ?? [];
  const head = queue[0];
  const objective = head?.objective?.trim() ? displayObjective(head.objective) : "unnamed queued item";
  const hold = typeof state.loadHoldAt === "number" ? " · held on restore" : "";
  // Audit 2026-09-06: the width budget truncates the END of the status
  // line — the `/glla resume` action must survive, so the OBJECTIVE takes
  // the cut, not the action. Budget the objective against the fixed
  // prefix/suffix instead of a flat 72.
  const suffix = ` · /glla resume${hold}`;
  const prefix = `glla: ${paint(theme, "accent", "LIST QUEUED")} · ${queue.length} waiting · next: `;
  const objectiveBudget = width && width > 0
    ? Math.max(12, width - visibleLen(prefix) - visibleLen(suffix) - 1)
    : 72;
  return `${prefix}${truncate(objective, objectiveBudget)}${suffix}`;
}

function waitingListLines(state: State, theme?: DisplayTheme, width?: number): string[] {
  const queue = state.list ?? [];
  const head = queue[0];
  const objective = head?.objective?.trim() ? displayObjective(head.objective) : "unnamed queued item";
  const objectiveBudget = budgetFor(width, visibleLen("├─ up next: "), 56);
  const action = typeof state.loadHoldAt === "number"
    ? "held on restore · /glla resume starts the queue · /list next skips/chooses"
    : "/glla resume starts the queue · /list next skips/chooses · /list show to inspect";
  return [
    `${paint(theme, "accent", "↻")} ${paint(theme, "accent", "list queued")} · ${queue.length} waiting`,
    `├─ up next: ${truncate(objective, objectiveBudget)}`,
    `└─ ${paint(theme, "warning", action)}`,
  ];
}

function buildWidgetLinesInner(state: State, audit?: AuditDisplayProgress | null, now = Date.now(), theme?: DisplayTheme, width?: number, extras?: WidgetExtras): string[] | undefined {
  if (state.loop?.builder && state.loop.builder.phase !== "complete" && (state.loop.active || !state.goal)) return respecBuilderLines(state.loop, now, theme, width, extras?.respecAuditLiveScope);
  if (state.loop?.active) return loopLines(state.loop, now, theme, width, extras);
  if (state.loop && !state.loop.active && state.mainModelRecovery?.kind === "loop") return parkedLoopRecoveryLines(state.loop, state.mainModelRecovery, now, theme, width, extras?.mainModelFallbacks, extras?.mainModelRecoveryRuntime);
  if (!state.goal && state.mainModelRecovery && extras?.recoveryHasLiveOwner === true) return standaloneRecoveryLines(state.mainModelRecovery, now, theme, width, extras?.mainModelFallbacks, extras?.mainModelRecoveryRuntime);
  const g = state.goal;
  const held = heldLoop(state);
  if (!g) {
    // v0.28.17: no visible goal — the held loop gets its own card.
    if (held) return heldLoopLines(held, now, theme, width);
    // v0.35.61: a waiting-only list is live durable work even without an
    // active list goal. Paint an actionable queue card instead of returning
    // undefined; otherwise carryover/sidecar work disappears until reload.
    if ((state.list?.length ?? 0) > 0) return waitingListLines(state, theme, width);
    // v0.35.72: terminal outcomes are already represented by the immutable
    // completion notification and the archive. Do not repaint a second
    // "done" row after the live goal slot is cleared; a legacy lastOutcome
    // from an older version is intentionally ignored.
    return undefined;
  }
  if (g.status === "complete" || g.status === "aborted") {
    // v0.34.65: terminal goals render instead of vanishing (a finished batch
    // left no trace — note.md 2026-08-07). v0.34.89: that render is now a
    // single dim SUMMARY line (`─ done · <objective> · took X`), not a full
    // card — the old card read like an active item (Screenshot_20260807_231205).
    const doneLines = completedGoalLines(g, now, theme, width);
    return doneLines;
  }
  const lines = goalLines(g, state, audit, now, theme, width, extras);
  // v0.28.17: a held loop rides the goal card as a trailing line.
  if (held) {
    lines.push(`${paint(theme, "warning", "⏸")} ${truncate(held.target, budgetFor(width, 3, 64))}`);
    lines.push(`└─ ${paint(theme, "dim", `loop held · iter ${held.iteration} — /loop to resume`)}`);
  }
  return lines;
}

/** Recovery card for a loop parked by the main-model wall. */
function parkedLoopRecoveryLines(loop: LoopState, recovery: MainModelRecovery, now: number, theme?: DisplayTheme, width?: number, configuredBackups: string[] = [], runtime?: WidgetExtras['mainModelRecoveryRuntime']): string[] {
  return [
    `${paint(theme, "warning", "⏳")} ${truncate(loop.target, budgetFor(width, 3, 56))} · loop parked · iter ${loop.iteration}`,
    ...formatMainModelRecoveryStatus(recovery, configuredBackups, now, runtime).map((line) => `├─ ${paint(theme, "dim", line)}`),
    `└─ ${paint(theme, "warning", "work is saved · /loop resume retries the recovery, /loop stop drops it")}`,
  ];
}

/** v0.28.17: standalone card for a restore-held loop (no goal visible). */
/**
 * v0.39.61 (note.md 2026-10-31): a recovery marker is only meaningful while
 * something is still waiting on it. The verdict comes from the SAME ownership
 * model that governs restore (`recoveryOwnership`), not from a second guess at
 * what "terminal" means — a marker whose owner is absent or terminal has nothing
 * to act on, and rendering the card for it was the recorded complaint (six hours
 * after the archive, told to "send 'continue' to retry this chat").
 *
 * This is the display-side backstop: settlement now clears the marker, but a
 * state file written by an older build can still hold one.
 */
function standaloneRecoveryLines(recovery: MainModelRecovery, now: number, theme?: DisplayTheme, width?: number, configuredBackups: string[] = [], runtime?: WidgetExtras['mainModelRecoveryRuntime']): string[] {
  const current = recovery.active ?? recovery.primary;
  const wall = "main-model recovery";
  const summary = formatMainModelRecoveryStatus(recovery, configuredBackups, now, runtime);
  return [
    `${paint(theme, "warning", "⏳")} ${paint(theme, "accent", wall)} · ${truncate(current, budgetFor(width, 3, 36))}`,
    ...summary.map((line) => `├─ ${paint(theme, "dim", line)}`),
    `└─ ${paint(theme, "dim", "no GLLA objective · send 'continue' to retry this chat; /glla resume clears the stale marker")}`,
  ];
}

/** v0.39.36: shared human label for the held-loop card — mirrors the
 * resumable-stop taxonomy so the multi-line card and the held-suffix
 * overlay describe the same stop class. Kept narrow: this only sets the
 * human line; the predicate that drives visibility is heldLoop above. */
function heldLoopReasonLabel(stopReason: string | undefined): string {
  if (stopReason === HELD_ON_RESTORE) return "held by the session-restore gate";
  if (stopReason?.startsWith("provider errors —")
    || stopReason?.startsWith("main model recovery —")) return "provider recovery stopped; saved work retained";
  if (stopReason?.startsWith("plateau —")) return "plateau stopped; saved work retained";
  if (stopReason?.startsWith("stuck —")) return "stuck stopped; saved work retained";
  if (stopReason?.startsWith("stalled:")) return "stalled brake fired; saved work retained";
  if (stopReason?.startsWith("metric never moved —")) return "metric never moved; saved work retained";
  if (stopReason?.startsWith("stopped: automatic zero-stream abort")) return "zero-stream abort; saved work retained";
  if (stopReason?.startsWith("paused by user (/loop pause)")) return "paused via /loop pause; saved work retained";
  if (stopReason?.startsWith("branch changed —")) return "branch change parked; saved work retained";
  if (stopReason?.startsWith("time bound reached")) return "time bound reached; saved work retained";
  if (stopReason?.startsWith("token budget exhausted")) return "token budget exhausted; saved work retained";
  if (stopReason?.startsWith("audit infrastructure:")) return "audit infrastructure held; saved work retained";
  if (stopReason?.startsWith("blocked project requirements:")) return "blocked project requirements; saved work retained";
  if (stopReason?.startsWith("stopped by user —")) return "stopped by user; saved work retained";
  if (stopReason === "summarization output limit:"
    || stopReason?.startsWith("context overflow:")
    || stopReason?.startsWith("compaction failure:")
    || stopReason?.startsWith("summarization output limit:")
    || stopReason?.startsWith("compaction:")) return "compaction stopped; saved work retained";
  return "resumable stop; saved work retained";
}

function heldLoopLines(l: LoopState, now: number, theme?: DisplayTheme, width?: number): string[] {
  const reason = heldLoopReasonLabel(l.stopReason);
  return [
    `${paint(theme, "warning", "⏸")} ${truncate(l.target, budgetFor(width, 3, 64))}`,
    `├─ loop held · iter ${l.iteration} · ${fmtElapsed(now - Date.parse(l.startedAt))} so far`,
    `└─ ${paint(theme, "dim", `${reason} — /loop resume to continue, /loop stop to drop`)}`,
  ];
}

/** Phase colour for the auditing card's lead row. Blocked/quiet are
 * warnings, stalled is an error; a verdict that landed or live worker evidence is success;
 * queued/running-without-evidence stay neutral accent — a hung provider
 * must never wear success (v0.34.39). Colour always pairs with the phase
 * words (paint wraps the label, never replaces it), so a themeless
 * renderer loses colour but never meaning. */
function auditorPhaseTone(phase: AuditorDisplayPhase, live: boolean, toolWait = false): DisplayColor {
  if (toolWait) return 'accent';
  if (phase === "stalled") return "error";
  if (phase === "blocked" || phase === "quiet") return "warning";
  if (phase === "awaiting-verdict" || (phase === "running" && live)) return "success";
  return phase === 'running' ? 'warning' : 'accent';
}

/** The model actually verifying the claim: live progress first, then the
 * claim's candidate cursor (which survives reload), never an invented
 * default. */
/**
 * Which model to name on the audit card.
 *
 * v0.39.61 (note.md 2026-10-31: "I often see the auditor as openai luna max even
 * though I use session"): this preferred the RETRY/configured candidate ref over
 * the model that actually ran, so a session-model audit was labelled with a
 * configured auditor candidate that was never dispatched.
 *
 * Precedence now follows "what ran, then what was recorded, then what was
 * configured":
 *   1. audit.model                — the live worker's own report
 *   2. claim.auditorSourceModel   — the model stamped at dispatch/resume
 *   3. configured candidate refs  — only when nothing recorded an executed model
 *
 * `isSessionModelTail` refs are rendered with an explicit "session model"
 * label, so a session audit says so instead of naming a configured pin.
 */
function auditorCardModelRef(audit: AuditDisplayProgress | null | undefined, claim: PendingCompletion | undefined): string | undefined {
  const executed = audit?.model ?? claim?.auditorSourceModel;
  const configured = claim?.auditorRetryCandidateRef
    ?? claim?.auditorCandidateRef
    ?? claim?.auditorCandidateRefs?.[0];
  const ref = executed ?? configured;
  if (!ref) return undefined;
  // Name the session model when the executed model is NOT one of the claim's
  // configured candidates: that is exactly the "I use session but the card names
  // a configured auditor pin" case. Derived from recorded refs, never guessed.
  const configuredRefs = [
    claim?.auditorRetryCandidateRef, claim?.auditorCandidateRef, ...(claim?.auditorCandidateRefs ?? []),
  ].filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.toLowerCase());
  const isSessionModel = executed !== undefined && configuredRefs.length > 0
    && !configuredRefs.includes(ref.toLowerCase());
  return truncate(isSessionModel ? `${ref} · session model` : ref, 56);
}

/** Next action per audit phase, sharing the closer vocabulary so the lead
 * row and the closing line can never name different actions. */
function auditorNextAction(phase: AuditorDisplayPhase): string {
  if (phase === "quiet") return "/goal cancel discards the claim";
  if (phase === "stalled") return "/goal resume retries the claim";
  if (phase === "blocked") return "/goal resume retries the claim";
  if (phase === "awaiting-verdict") return "completion review applying";
  if (phase === "queued") return "worker starting";
  return "completion review applies automatically";
}

/** Split the auditing card into activity-first rows: `lead` (phase,
 * last-progress age, current tool + time budget, effective model +
 * thinking, next action) renders immediately after the head; `tail`
 * (remaining observations + the phase closer) renders after the
 * historical rows. One shared phase interpretation feeds both, and the
 * same interpretation feeds the one-line footer — the three surfaces
 * agree on phase words by construction. */
function auditingCardBlock(g: Goal, audit: AuditDisplayProgress | null | undefined, now: number, theme?: DisplayTheme, extras?: WidgetExtras, width?: number): { lead: string[]; tail: string[] } {
  if (auditRecoveryPending(g)) {
    // v0.38.99: a parked claim names its OWN durable state and evidence
    // ("recovery needed · parked 5m 12s ago") instead of the one flat
    // "previous audit was interrupted" line that could not distinguish a
    // stale claim from a settling approval that merely lost its archive.
    const parked = auditLifecycleProjection(g.pendingCompletion, { now });
    const parkedLine = auditLifecycleLine(parked);
    return {
      lead: [
        `├─ auditor: ${paint(theme, "warning", parked?.label ?? "recovery needed")}`,
        `└─ ${paint(theme, "dim", `${parkedLine ? parkedLine.slice(parkedLine.indexOf(" · ") + 3) : "stored completion claim is safe; a fresh session will retry it"}${parked?.nextAction ? ` · ${parked.nextAction}` : ""}`)}`,
      ],
      tail: [],
    };
  }
  const claim = g.pendingCompletion;
  const phase = auditorDisplayPhase(g, audit, now);
  const phaseLive = auditorHasLiveEvidence(audit, phase, now);
  const toolWait = auditorToolWait(audit, phase, now);
  const unconfirmed = phase === 'running' && !phaseLive && !toolWait;
  const inspectCommand = g.policy === 'list' ? '/list show' : '/goal status';
  // v0.34.86: objective-vocabulary phase label when progress signals are
  // on ("reading source…" / "writing report…"); the coarse label otherwise.
  const signals = extras?.auditorProgressSignals !== false;
  const phaseLabel = unconfirmed ? 'execution unconfirmed' : signals && phase === "running"
    ? (auditorProgressPhaseLabel(audit) ?? auditorPhaseForDisplay(audit, phase, phaseLive, now))
    : auditorPhaseForDisplay(audit, phase, phaseLive, now);
  // v0.38.99: the durable lifecycle names the state whenever in-process
  // progress cannot (see durablePhaseOverride). The coarse display phase only
  // speaks for a claim a LIVE worker is driving.
  const durableLabel = durablePhaseOverride(g.pendingCompletion, audit, now);
  const effectivePhaseLabel = durableLabel ?? phaseLabel;
  const detail = !unconfirmed && audit?.label && audit.label !== "queued" && audit.label !== "running"
    ? ` · ${truncate(audit.label, 30)}`
    : "";
  // Lead row 1: phase + detached-worker identity + liveness age. The
  // `auditor: <phase> · detached worker` prefix is the worker-row anchor
  // (worker rows insert before it) and a long-standing test pin — the
  // activity facts ride AFTER it, never before.
  const activity = auditorActivityAge(audit, now);
  // v0.38.99: when this process has no in-process progress, the DURABLE
  // `lastActivityAt` is the only liveness evidence that exists — exactly the
  // restart case. It is read only when the worker actually reported (an
  // explicit stamp), never back-filled from the claim's own age, so "no
  // progress yet" still means no progress.
  const durableActivityMs = typeof g.pendingCompletion?.lastActivityAt === "string"
    && Number.isFinite(Date.parse(g.pendingCompletion.lastActivityAt))
    && Date.parse(g.pendingCompletion.lastActivityAt) <= now
    ? now - Date.parse(g.pendingCompletion.lastActivityAt)
    : undefined;
  const durable = auditLifecycleProjection(g.pendingCompletion, { now });
  const ageSeg = activity !== undefined
    ? `last progress ${fmtElapsed(activity)} ago`
    : durableActivityMs !== undefined
      ? `last progress ${fmtElapsed(durableActivityMs)} ago (durable)`
      : "last progress none yet";
  // A no-progress window on a claim this process owns is the durable signal
  // that the live watchdog would kill: name it instead of rendering a stale
  // age as if it were healthy.
  const staleSeg = activity === undefined && durable?.stale && durable.idleMs !== undefined
    ? ` · no progress ${fmtElapsed(durable.idleMs)}`
    : "";
  // v0.39.22: a stalled audit asserts no live worker — printing
  // "detached worker" would claim a process that has not spoken for over
  // an hour. The `auditor:` anchor stays; only the worker segment changes.
  const workerSeg = phase === "stalled" ? "no worker responds" : unconfirmed ? 'worker activity not confirmed' : "detached worker";
  const lead = [`├─ auditor: ${paint(theme, auditorPhaseTone(phase, phaseLive, !!auditorToolWait(audit, phase, now)), effectivePhaseLabel)}${detail} · ${workerSeg} · ${ageSeg}${staleSeg}`];
  // Lead row 2: current tool + time budget, effective model + thinking.
  // Absent facts are omitted, never invented. The tool observation lives
  // ONLY here (it moved out of the tail) so the card keeps its
  // one-current-observation rule.
  let toolSeg: string | undefined;
  let targetSeg: string | undefined;
  if (phase === "running" && (phaseLive || auditorToolWait(audit, phase, now)) && audit?.currentTool) {
    const target = auditorToolTarget(audit.currentToolArgs);
    const duration = audit.currentToolStartedAt !== undefined && Number.isFinite(audit.currentToolStartedAt) && audit.currentToolStartedAt <= now
      ? ` · ${fmtElapsed(now - audit.currentToolStartedAt)}`
      : "";
    // v0.37.0: show the budget next to the elapsed time so a long tool run
    // reads as "still inside its window", not "stuck".
    const budget =
      typeof audit.toolTimeoutMs === "number" && audit.toolTimeoutMs > 0
        ? ` / ${fmtElapsed(audit.toolTimeoutMs)} budget`
        : "";
    toolSeg = toolWait
      ? `tool: ${duration.slice(3)}${budget} · ${truncate(audit.currentTool, 12)}`
      : `tool: ${truncate(audit.currentTool, 30)}${target ? ` → ${target}` : ''}${duration}${budget}`;
    if (toolWait && target) targetSeg = `│ target: ${target}`;
  } else {
    const lastTool = lastAuditorTool(audit) ?? (audit?.currentTool ? truncate(audit.currentTool, 30) : undefined);
    if (lastTool) toolSeg = `last tool: ${lastTool}`;
  }
  const modelSeg = auditorCardModelRef(audit, claim);
  const thinkingSeg = claim?.auditorThinkingLevel ? `thinking ${truncate(claim.auditorThinkingLevel, 20)}` : undefined;
  const liveSegs = [toolSeg, modelSeg, thinkingSeg].filter(Boolean);
  if (liveSegs.length > 0) lead.push(`│ ${liveSegs.join(" · ")}`);
  // Lead row 3 (or 2 when nothing live is known): the next action always
  // renders, on its own short row so it survives narrow-terminal
  // truncation that may ellipsize the longer tool/model row above.
  const elapsed = auditorElapsedMs(audit, now) ?? (audit?.startedAt !== undefined && Number.isFinite(audit.startedAt) && audit.startedAt <= now
    ? now - audit.startedAt : undefined);
  if (elapsed !== undefined) lead.push(`│ audit elapsed ${fmtElapsed(elapsed)}`);
  lead.push(`│ last activity: ${activity !== undefined ? `${fmtElapsed(activity)} ago` : durableActivityMs !== undefined ? `${fmtElapsed(durableActivityMs)} ago (saved)` : 'unconfirmed'}`);
  const latestAction = auditorLatestAction(g, audit, now, width);
  if (latestAction) lead.push(`│ ${latestAction}`);
  const settlementNext = durable?.phase === "settling" ? `${g.policy === "list" ? "/list resume" : "/goal resume"} finishes approved settlement` : undefined;
  lead.push(`│ next: ${settlementNext ?? (unconfirmed ? `${inspectCommand} inspects unconfirmed execution` : auditorNextAction(phase))}`);
  if (latestAction) lead.push(`│ inspect: ${inspectCommand}`);
  if (targetSeg) lead.push(targetSeg);
  // Tail: the remaining observations (session, quiet stretch, report
  // tail, evidence, unmatched events) flow straight into the closing
  // line (v0.38.55 — no spacer row). Closers are byte-identical to the
  // pre-activity-first card.
  const observations: string[] = [];
  // v0.38.3: live inspection — the auditor's pi persists a resumable
  // session pinned inside the job dir. Point the user at it: tail -f it
  // read-only while the audit runs; attach interactively only after.
  if (audit?.sessionPath) {
    // D4: the worker-reported path is sanitized and bounded like every
    // other row — a raw unbounded path breaks narrow terminals and leaks
    // control bytes into the card.
    observations.push(`session: ${truncate(sanitizeDisplayText(audit.sessionPath), 80)} — tail -f it live`);
  }
  const stretch = extras?.auditorQuietStretch;
  if (stretch && Number.isFinite(stretch.ms) && stretch.ms >= AUDITOR_QUIET_MS
      && now - stretch.endedAt <= QUIET_STRETCH_VISIBLE_MS) {
    observations.push(`silent ${fmtElapsed(stretch.ms)} then resumed`);
  }
  const latest = latestAuditorOutput(audit);
  // v0.34.66: final-only default (note.md #4 — "auditor words one by
  // one", Screenshot_20260804_211341/211506). With auditorSilent on
  // (default) the live per-token tail is hidden while the worker
  // streams; the text surfaces only at awaiting-verdict, when the
  // report is FINAL. off restores the live tail.
  const silent = extras?.auditorSilent !== false;
  if (latest) {
    if (!silent || phase === "awaiting-verdict") observations.push(`latest: ${latest}`);
    // v0.34.86: silent-mode byte counter — progress evidence without prose.
    // "report stream muted — 12.4 KB written" beats a dead timer.
    else if (extras?.auditorProgressSignals !== false && typeof audit?.reportBytes === "number" && audit.reportBytes > 0)
      observations.push(`report stream muted — ${fmtByteCount(audit.reportBytes)} written · final text at completion review`);
    else observations.push("report stream muted — final text at completion review");
  }
  // A complete snapshot may have no current tool, so retain a compact,
  // protocol-safe evidence summary beside the last tool/final report facts.
  const evidence = auditorEvidenceSummary(audit, phase);
  if (evidence) observations.push(`evidence: ${evidence}`);
  const unmatchedStarts = audit?.unmatchedToolStarts ?? 0;
  const unmatchedEnds = audit?.unmatchedToolEnds ?? 0;
  if (unmatchedStarts + unmatchedEnds > 0) {
    observations.push(`unmatched tool events: ${unmatchedStarts} start / ${unmatchedEnds} end — explicitly unpaired, never falsely matched`);
  }
  const tail: string[] = [];
  observations.forEach((observation, i) => {
    tail.push(`${i === 0 ? "├─" : "│ "} ${paint(theme, "dim", observation)}`);
  });
  const last = auditorLastActivity(audit, now);
  if (phase === "stalled") {
    tail.push(`└─ ${paint(theme, "error", `auditor stalled ${fmtElapsed(activity ?? 0)} — no worker activity, claim durable; /goal resume retries, /goal cancel discards`)}`);
  } else if (phase === "quiet") {
    const quietMs = activity ?? 0;
    tail.push(`└─ ${paint(theme, "warning", `auditor quiet ${fmtElapsed(quietMs)}${last} — may be stuck; /goal cancel discards the claim`)}`);
  } else if (phase === "blocked") {
    tail.push(`└─ ${paint(theme, "warning", `auditor blocked${audit?.label ? ` — ${truncate(audit.label, 44)}` : ""}${last}`)}`);
  } else if (settlementNext) {
    tail.push(`└─ ${paint(theme, "dim", "approved — terminal archive owed")}`);
  } else if (phase === "awaiting-verdict") {
    tail.push(`└─ ${paint(theme, "dim", `waiting for completion review${last}`)}`);
  } else if (phase === "queued") {
    tail.push(`└─ ${paint(theme, "dim", "detached worker queued — completion claim is durable")}`);
  } else if (unconfirmed) {
    tail.push(`└─ ${paint(theme, 'dim', `worker execution unconfirmed — claim retained${audit?.lastActivityAt === undefined ? ' · waiting for first worker event' : ''}`)}`);
  } else {
    const detachedElapsed = auditorElapsedMs(audit, now);
    if (detachedElapsed !== undefined && detachedElapsed > 0) {
      const firstEvent = audit?.lastActivityAt === undefined ? " · waiting for first worker event" : "";
      tail.push(`└─ ${paint(theme, "dim", `${fmtElapsed(detachedElapsed)} in detached worker${firstEvent}${last}`)}`);
    } else {
      tail.push(`└─ ${paint(theme, "dim", `detached worker, audit tools${last || " · waiting for first worker event"}`)}`);
    }
  }
  return { lead, tail };
}

// Branch lines sit flush-left (pi-tasks convention): pi's widget renderer
// adds its own one-space gutter, so any indent here doubles up.
function compactAuditingCardRows(g: Goal, audit: AuditDisplayProgress | null | undefined, block: { lead: string[]; tail: string[] }, now: number, theme?: DisplayTheme, extras?: WidgetExtras, width?: number): string[] {
      const phase = auditorDisplayPhase(g, audit, now);
      const recoveryPending = auditRecoveryPending(g);
      const durable = auditLifecycleProjection(g.pendingCompletion, { now, resumeCommand: g.policy === 'list' ? '/list resume' : '/goal resume' });
      // v0.39.22: stalled needs recovery like quiet/blocked — without it
      // the glance path falls through to "Audit review pending · detached
      // worker" + "No action needed", preserving the can't-tell gap on
      // the production surface. With it, the glance reuses the detailed
      // lead (stalled · no worker responds) and its retry action row.
      const needsRecovery = auditRecoveryPending(g) || phase === "quiet" || phase === "stalled" || phase === "blocked" || durable?.phase === "settling";
      const elapsed = auditorElapsedMs(audit, now);
      const finished = audit?.toolCalls?.filter(call => call.finishedAt !== undefined).length;
      const age = auditorActivityAge(audit, now);
      const facts = [finished !== undefined ? `${finished} calls finished` : undefined,
        age !== undefined ? `activity ${fmtElapsed(age)} ago` : "no activity yet"].filter(Boolean);
      const toolWait = auditorToolWait(audit, phase, now);
      const live = auditorHasLiveEvidence(audit, phase, now);
      const unconfirmed = phase === 'running' && !toolWait && !live && !recoveryPending;
      const inspectCommand = g.policy === 'list' ? '/list show' : '/goal status';
      const action = block.lead.find(line => line.startsWith("│ next:"));
      // No history or model plaques in the glance card: Pi clips its tail.
      // Keep state, real evidence and the user action ahead of all details.
      const phaseLine = unconfirmed ? block.lead[0]! : toolWait ? `├─ ${paint(theme, "accent", `Waiting on ${sanitizeDisplayText(audit!.currentTool!)}${audit?.round === 2 ? " · second audit pass" : ""} · detached auditor`)}` : needsRecovery ? (phase === "quiet" ? `├─ ${paint(theme, "warning", "Audit quiet — may be stuck")}` : block.lead[0]!)
        : `├─ ${paint(theme, auditorPhaseTone(phase, live), phase === "running" ? `Audit running · ${(extras?.auditorProgressSignals !== false ? auditorProgressPhaseLabel(audit) : undefined) ?? auditorPhaseForDisplay(audit, phase, live, now)} · detached worker` : phase === "queued" ? "Audit starting · detached worker" : "Audit review pending · detached worker")}`;
      const toolLine = block.lead.find(line => /^│ (?:last )?tool:/.test(line));
      const latestAction = auditorLatestAction(g, audit, now, width);
      const modelRef = auditorCardModelRef(audit, g.pendingCompletion);
      const compactToolLine = modelRef ? toolLine?.split(` · ${modelRef}`)[0] : toolLine;
      return [phaseLine,
        ...(facts.length ? [`│ ${facts.join(" · ")}`] : []),
        ...(elapsed !== undefined ? [`│ audit elapsed ${fmtElapsed(elapsed)}`] : []),
        ...(compactToolLine && (compactToolLine.startsWith('│ tool:') || !latestAction)
          ? [compactToolLine.startsWith("│ tool:") ? compactToolLine : `│ last tool: ${lastAuditorTool(audit) ?? audit?.currentTool}`] : []),
        ...(latestAction ? [`│ ${latestAction}`] : []),
        ...(unconfirmed ? [`│ ${inspectCommand} inspects unconfirmed audit execution`] : recoveryPending ? [`│ next: ${durable?.nextAction ?? `${g.policy === 'list' ? '/list resume' : '/goal resume'} retries the stored claim`}`] : needsRecovery ? (action ? [action] : block.lead.slice(1)) : [toolWait ? `│ No tool completion yet — timeout handling is automatic` : `│ No action needed — review applies automatically`]),
        `└─ ${inspectCommand} for full audit details`];
}

function goalLines(g: Goal, state: State, audit: AuditDisplayProgress | null | undefined, now: number, theme?: DisplayTheme, width?: number, extras?: WidgetExtras): string[] {
  // Head glyph is ● (not ◆): U+25C6 renders as a color-emoji diamond in some
  // terminal fonts and ignores ANSI color; ● takes the paint everywhere.
  const interrupted = g.status === "active" && !!g.interruptedAt;
  const attention = activeAttention(g);
  // v0.34.102: a paused goal with a live mainModelRecovery park is
  // RECOVERING, not paused — the loop is actively probing/rearming in the
  // background while recovery holds (field: dracon-platform 2026-08-08
  // 090343 "working while displaying paused here"; the rearm storm streak
  // 19 was firing while the head chip said ⏸ paused). The status line already
  // renders ⏳ auto-retrying for these; the widget head must not contradict it.
  // v0.38.68 (relentless, field 151113): a supervised auditor wait with an
  // ARMED retry (retry-waiting claim + a finite retry time) is recovering
  // too — the card read "paused" while the glla recovery timer was
  // actively auto-retrying. A bare user wait with no retry evidence stays
  // paused (absent stays absent).
  const pendingRetryAt = g.pendingCompletion?.phase === "retry-waiting" && typeof g.pendingCompletion.recoveryRetryAt === "string"
    ? Date.parse(g.pendingCompletion.recoveryRetryAt)
    : Number.NaN;
  const waitResumeAt = typeof g.pauseResumeAt === "string" ? Date.parse(g.pauseResumeAt) : Number.NaN;
  const auditorRecovering = g.status === "paused"
    && pauseKind(g) === "wait"
    && !!g.pendingCompletion
    && (Number.isFinite(pendingRetryAt) || Number.isFinite(waitResumeAt));
  const recovering = (g.status === "paused" && !!state.mainModelRecovery && (!!state.mainModelRecovery.retryAt || !!state.mainModelRecovery.pendingModelSwitch))
    || auditorRecovering;
  const icon =
    interrupted
      ? paint(theme, "error", "⚠")
      : attention
        ? paint(theme, attention.color, "⚠")
        : recovering
          ? paint(theme, "dim", "⏳")
          : g.status === "paused"
            ? paint(theme, pauseIsError(g) ? "error" : "warning", "⏸")
            : g.status === "auditing"
              ? paint(theme, "accent", "⟡")
              : paint(theme, "success", "●");
  // v0.24.7: a list item is named as such and points at /list — before,
  // the widget called it "active" and hinted "/goal status", reading as if
  // queue work were a standalone goal.
  const isList = g.policy === "list";
  const statusWord = interrupted
    ? paint(theme, "error", "interrupted")
    : attention
      ? paint(theme, attention.color, attention.label)
      : recovering
        ? paint(theme, "dim", "recovering")
        : g.status === "active"
          ? paint(theme, "success", "active")
          : g.status;
  // v0.33.0: slim card — status folds INTO the head line as middot segments
  // (filter(Boolean).join, the universal CLI idiom). Line 2 is the live
  // "last action · next task" line; the footer stays the hint line.
  // v0.28.30: the type stays visible — v0.33.0 names it via the "list item"
  // header segment (list policy) and the distinct card icons (● goal,
  // ∞/↓/↑ loop, ⟡ auditing, ⏸ paused) + the type-named footer verbs.
  // Token segment only when a budget is set (v0.22.0): the guard is opt-in,
  // and "0/0 tok" carried no information when off.
  const tokenLimit = g.usage?.tokensLimit ?? 0;
  const headSegs: string[] = [];
  if (isList) headSegs.push("list item");
  if (g.agentRole) headSegs.push(`${g.agentRole} role`);
  headSegs.push(statusWord);
  const total = goalTotalText(g, now);
  if (total) headSegs.push(total);
  const taskTotal = countTotal(g);
  if (taskTotal > 0) headSegs.push(`${countDone(g)}/${taskTotal} ${paint(theme, "dim", meter(countDone(g) / taskTotal))}`);
  const tokUsed0 = g.usage?.tokensUsed ?? 0;
  if (tokenLimit > 0) headSegs.push(paint(theme, "dim", `${fmtTokens(tokUsed0)}/${fmtTokens(tokenLimit)} ${meter(tokUsed0 / tokenLimit)}`));
  else if (tokUsed0 > 0) headSegs.push(paint(theme, "dim", `${fmtTokens(tokUsed0)} tok`));
  // v0.38.23 lifesign: active-clear heads breathe on worker evidence and
  // carry the freshest-evidence age as the last segment. Any other status
  // keeps its own glyph language (⏸/⟡/⚠/⏳) — the lifesign never fights
  // the status semantics, and without tracked rows no readout is invented.
  // Host stream evidence for the head-lifesign fallback (main-model work
  // has no tracked rows). Freshest survivor wins; future timestamps are
  // clock skew, never evidence (matches the auditor tally's guard).
  const streamCandidates = [extras?.lastStreamActivityAt, extras?.lastActivityAt]
    .filter((t): t is number => t !== undefined && Number.isFinite(t) && t <= now);
  const streamSilentMs = streamCandidates.length > 0 ? now - Math.max(...streamCandidates) : undefined;
  const headLive = g.status === "active" && !interrupted && !attention && !recovering
    ? headLifesign(extras?.agentRows, streamSilentMs)
    : undefined;
  if (headLive) {
    // Audit 2026-09-07: the fresh age text rides the documented success
    // ramp (head glyph + age text + row glyphs are success <5m) — dim
    // belongs to idle surfaces, not live evidence.
    const ageColor = headLive.band === "fresh" ? "success" : headLive.band === "aging" ? "warning" : "error";
    headSegs.push(paint(theme, ageColor, `stream ${fmtDuration(bucketSilentMs(headLive.freshestMs))}`));
  }
  // v0.28.30: the type stays visible — v0.33.0 names it via the "list item"
  // header segment (list policy) and the distinct card icons (● goal,
  // ∞/↓/↑ loop, ⟡ auditing, ⏸ paused) + the type-named footer verbs.
  // Token segment only when a budget is set (v0.22.0): the guard is opt-in,
  // and "0/0 tok" carried no information when off.
  // v0.33.1: the head must FIT the terminal — the segments are fixed, so
  // the objective absorbs whatever room is left (was: objective budgeted
  // alone, segments appended unbudgeted → 140-col heads at width 100).
  const segsText = headSegs.join(` ${paint(theme, "dim", "·")} `);
  const objBudget = width && width > 0
    ? Math.max(16, width - WIDGET_HORIZONTAL_MARGIN - 2 - 3 - visibleLen(segsText))
    : 48;
  const headIcon = headLive
    ? paint(theme, headLive.band === "fresh" ? "success" : headLive.band === "aging" ? "warning" : "error", headLive.breath)
    : icon;
  const head = `${headIcon} ${truncateObjective(displayObjective(g.objective), objBudget)} ${paint(theme, "dim", "·")} ${segsText}`;
  const lines = g.status === 'auditing'
    ? uiStatusCardHead(state, projectDisplayStatus(state, audit, { ...extras?.uiStatusContext, now }, extras?.respecAuditLiveScope), now, theme, width).rows
    : [head];
  // Activity-first card: on an auditing goal the auditor's live state
  // (phase, last-progress age, tool/budget, model/thinking, next action)
  // leads immediately after the head — before verdict tally, repair,
  // recovery, provenance, and judgment history. The card and the one-line
  // footer share auditorDisplayPhase/auditorPhaseForDisplay, so the two
  // surfaces agree on phase words by construction.
// Compact auditing glance rows (no head): one implementation shared by the
// legacy card and the projection card. The projection card embeds these
// after its own segmented header, so both surfaces name the same live phase
// (v0.34.22: "Audit starting" before worker progress).
  let auditTail: string[] = [];
  if (g.status === "auditing") {
    const block = auditingCardBlock(g, audit, now, theme, extras, width);
    if (extras?.compactAuditCard) {
      return [...lines, ...compactAuditingCardRows(g, audit, block, now, theme, extras, width)];
    }
    lines.push(...block.lead);
    auditTail = block.tail;
  } else if (g.pendingCompletion && !isCompletionAuditNoVerdict(g)) {
    // v0.38.99 (closure): a PAUSED goal can still OWN an audit obligation —
    // an approved settlement whose terminal archive never landed, or a claim
    // parked under a pause that is not the parked-verdict case. The card said
    // nothing about either, while `/glla status` named it: the obligation (and
    // its real recovery action) was invisible exactly when it was owed. Same
    // projection, same vocabulary, same next action as the auditing card.
    const owed = auditLifecycleProjection(g.pendingCompletion, { now, resumeCommand: isList ? "/list resume" : "/goal resume" });
    if (owed) {
      const evidence = auditLifecycleLine(owed);
      const detail = evidence ? evidence.slice(evidence.indexOf(" · ") + 3) : "";
      lines.push(`├─ ${paint(theme, owed.terminal ? "success" : "warning", `auditor: ${owed.label}`)}`);
      lines.push(`│  ${paint(theme, "dim", [detail, owed.nextAction].filter(Boolean).join(" · "))}`);
    }
  }
  // v0.38.8: durable verdict tally as a first-class card row — the widget
  // is the glance surface, and stored verdicts are the progress evidence
  // when no auditor is live. Silent when history is empty.
  // v0.38.70 (field 20260920_152744): a paused action card must lead with
  // the action, not history. Pi core truncates the widget tail (~10 rows),
  // so judgment plaques above the blocked banner pushed the suggested action
  // below the cut — "... (widget truncated)" with no action visible.
  // Tally, provenance, and judgment ride AFTER the pause closer instead;
  // judgment rides collapsed (header + selection; full plaques stay in
  // /goal status). Interrupted/attention cards keep the existing order.
  const deferHistory = g.status === "paused" && !!g.pauseReason && !interrupted && !attention;
  const deferredHistory: string[] = [];
  const headTally = formatVerdictTallySegment(auditorVerdictTally(g.auditHistory, now), now);
  if (headTally) {
    const tallyRow = `audits: ${truncate(headTally, Math.max(20, (width ?? 80) - 12))}`;
    if (deferHistory) deferredHistory.push(tallyRow);
    else lines.push(`├─ ${paint(theme, "dim", tallyRow)}`);
  }
  if (g.repairTarget) {
    lines.push(`├─ ${paint(theme, "warning", `REPLAN REQUIRED · original target: ${truncate(g.repairTarget.objective.replace(/\s+/g, " "), Math.max(30, (width ?? 80) - 28))}`)}`);
    const repairStep = g.repairTarget.replanPromptedAt
      ? "/list resume retries one bounded replan turn"
      : "one bounded replan turn calls propose_task_list; confirm it to resume";
    lines.push(`├─ ${paint(theme, "dim", `Recovery: ${repairStep}`)}`);
  }
  // A model switch crosses an asynchronous boundary while the goal remains
  // active. Keep that fact visible, but do not print the full recovery report
  // into the glance card; it made the card taller than the space below the
  // editor. `/goal status` remains the detailed recovery surface.
  // v0.38.30 audit: goal card owns goal-kind episodes only (a kind:loop
  // episode beside an active goal used to misattribute loop recovery here
  // and hide the goal's own provenance; loop kinds keep the parked /
  // standalone cards). Fall back to provenance when the compact line is
  // undefined (blank-primary edge left no model fact at all).
  const goalRecovery = state.mainModelRecovery?.kind === "goal" ? state.mainModelRecovery : undefined;
  let recoveryLine: string | undefined;
  if (g.status === "active" && goalRecovery) {
    recoveryLine = compactMainModelRecoveryLine(goalRecovery, extras?.mainModelFallbacks, now, width, extras?.modelProvenance?.selected);
    if (recoveryLine) lines.push(`├─ ${paint(theme, "dim", recoveryLine)}`);
  }
  // Model provenance is a card fact, not a notification: keep it visible
  // across active, interrupted, auditing, and paused branches. During an
  // active recovery the compact recovery row owns the model fact, so do not
  // print a second primary/current row beside it. The full chain and skipped
  // refs remain available through `/goal status`.
  const provenance = recoveryLine
    ? []
    : modelProvenanceLines(extras?.modelProvenance, width);
  const provenanceStart = lines.length;
  if (deferHistory) {
    provenance.forEach((line) => deferredHistory.push(line));
  } else {
    provenance.forEach((line, i) => {
      lines.push(`${i === 0 ? "├─" : "│ "} ${paint(theme, "dim", line)}`);
    });
  }
  if (extras?.durableDeferRecommendation) {
    const judgment = buildDurableDeferDecisionLines(extras.durableDeferRecommendation, width);
    // Collapsed on action cards: header + selection only. Plaque bodies
    // stay in /goal status; the glance card must fit the action.
    const collapsed = deferHistory && judgment.length > 2
      ? [judgment[0]!, judgment[judgment.length - 1]!]
      : judgment;
    if (deferHistory) deferredHistory.push(...collapsed);
    else judgment.forEach((line) => lines.push(`├─ ${paint(theme, "dim", line)}`));
  }
  if (interrupted) {
    const resumeCmd = isList ? "/list resume" : "/goal resume";
    if (interruptedForNoStart(g)) {
      lines.push(`├─ ${paint(theme, "error", "continuation was accepted, but pi did not start a turn")}`);
    } else {
      lines.push(`├─ ${paint(theme, "error", "host session lost — waiting for fresh session_start")}`);
    }
    // Lifecycle interruption must not hide a semantic verdict that already
    // landed. The continuation may be gone, but auditHistory is durable and
    // its required-fixes excerpt is the work the user must act on next.
    const feedback = latestAuditFeedback(g);
    if (feedback) {
      const feedbackColor: DisplayColor = feedback.label === "completion review disapproved" ? "error" : "warning";
      lines.push(`├─ ${paint(theme, feedbackColor, `${feedback.label} — durable required fixes`)}`);
      wrap(`latest audit feedback: ${feedback.text}`, budgetFor(width, 3, 60), 3).forEach((w) => {
        lines.push(`│  ${paint(theme, feedbackColor, w)}`);
      });
    }
    const recovery = interruptedForNoStart(g)
      ? `automatic re-sends are stopped · ${resumeCmd} to retry once`
      : `/new to rebind · ${resumeCmd} if it does not resume`;
    lines.push(`└─ ${paint(theme, "warning", recovery)}`);
    return lines;
  }
  // Activity is intentionally a single-surface HUD: the persistent status
  // bar owns LIVE/BUSY/QUEUED/IDLE and stream age. The card stays about the
  // goal and its durable recent action, avoiding the duplicated live badge
  // that made the above-editor panel look noisy.
  // Activity is intentionally a single-surface HUD: the persistent status
  // bar owns LIVE/BUSY/QUEUED/IDLE and stream age. The card stays about the
  // goal and its durable recent action, avoiding the duplicated live badge
  // that made the above-editor panel look noisy. The auditing tail (detail
  // observations + closer) lands here, after the historical rows; the
  // activity-first lead already rendered right after the head above.
  if (g.status === "auditing") {
    lines.push(...auditTail);
    return lines;
  }
  if (g.status === "paused" && g.pauseReason) {
    if (isCompletionAuditNoVerdict(g)) {
      // v0.34.87: parked, not blocked — the item is paused, so the auditor
      // is NOT failing; it is parked with the stored claim. "blocked" next
      // to "⏸ paused" read as live failure ("auditor: blocked — no
      // verdict" while the session shows working…) — two contradictory
      // surfaces. Parked vocabulary names the goal state: the audit waits.
      const retryAt = g.pendingCompletion?.recoveryRetryAt
        ? Date.parse(g.pendingCompletion.recoveryRetryAt)
        : g.pauseResumeAt ? Date.parse(g.pauseResumeAt) : Number.NaN;
      const retryNote = Number.isFinite(retryAt)
        ? retryAt <= now ? " · bounded retry due now" : " · bounded retry scheduled"
        : "";
      lines.push(`├─ ${paint(theme, "warning", `completion audit: parked — no review recorded${retryNote}`)}`);
      lines.push(`├─ ${paint(theme, "dim", "the stored completion claim was not evaluated — the audit waits while the item is paused")}`);
      // Same as the glance card: name the recorded cause, not an inferred one.
      lines.push(`├─ ${paint(theme, "dim", `why: ${formatCompletionAuditParkCause(g.pendingCompletion?.recoveryReason)}`)}`);
      const [lifecycle, transition] = pausedLifecycleLines(g, state, extras, now);
      lines.push(`├─ ${paint(theme, "dim", lifecycle)}`);
      lines.push(`│  ${paint(theme, "dim", transition)}`);
      lines.push(`└─ ${paint(theme, "warning", sanitizeProviderDisplayText(g.pauseSuggestedAction ?? `The claim is safe; ${isList ? "/list resume" : "/goal resume"} starts exactly one fresh auditor.`))}`);
      return closePausedWithHistory(lines, deferredHistory, theme);
    }
    if (legacyManualPrerequisite(g, state)) {
      const budget = budgetFor(width, 3, 60);
      const action = sanitizePauseProse(g.pauseSuggestedAction ?? "");
      const resumeOnly = isResumeOnlyAction(action);
      const add = (text: string, color: DisplayColor, maxRows: number) => {
        wrap(text, budget, maxRows).forEach((line, i) => lines.push(`${i ? "│ " : "├─"} ${paint(theme, color, line)}`));
      };
      lines.push(`├─ ${paint(theme, "warning", BLOCKED_ACTION_HEADING)}`);
      const why = `why: ${sanitizePauseProse(g.pauseReason)}`;
      if (resumeOnly) add(why, "warning", 2);
      add(`next: ${resumeOnly ? MISSING_BLOCKED_ACTION : frameTweakSuggestion(action) ?? action}`, resumeOnly ? "dim" : "warning", 2);
      if (!resumeOnly) add(why, "text", 2);
      add(`resume: after that, ${isList ? "/list resume" : "/goal resume"}`, "dim", 2);
      lines.push(`├─ ${paint(theme, "dim", pausedLifecycleLines(g, state, extras, now)[0])}`);
      lines.push(`└─ ${paint(theme, "dim", "details: /glla status")}`);
      return closePausedWithHistory(lines, deferredHistory, theme);
    }
    const [lifecycle, transition] = pausedLifecycleLines(g, state, extras, now);
    lines.push(`├─ ${paint(theme, "dim", lifecycle)}`);
    lines.push(`│  ${paint(theme, "dim", transition)}`);
    const kind = pauseKind(g);
    const isErr = kind === "error";
    const budget = budgetFor(width, 3, 60);
    // v0.28.22: actionability banner — a decision pause, an operational
    // failure, and a time-gated wait must not look alike (user report:
    // "if something actionable is going on it can be hard to tell").
    // Every retry-class pause with a recovery timer renders the same uniform
    // "auto-retrying · next probe in X" line regardless of the underlying
    // provider wording. Manual-resume wording is removed; autoResume:true
    // honors "keep going" and recovery-cleared paths auto-unpark blocked
    // pauses whose retry state has resolved.
    const retryMs = (kind === "wait" || kind === "blocked") && g.pauseResumeAt
      ? Date.parse(g.pauseResumeAt) - now
      : Number.NaN;
    // v0.34.102: a paused goal parked on mainModelRecovery is recovering —
    // name the park in the card body too (field: dracon-platform
    // 2026-08-08 090343 "working while displaying paused"). The hourly
    // retry is an extra attempt, not a provider reset-time claim.
    const parkedAt = state.mainModelRecovery?.retryAt ? Date.parse(state.mainModelRecovery.retryAt) : Number.NaN;
    if (kind === "decision") lines.push(`├─ ${paint(theme, "accent", "decision needed — your call unblocks this")}`);
    else if (kind === "error") lines.push(`├─ ${paint(theme, "error", isCompactionRecoveryHold(g) ? "compaction stopped — resume retries saved work" : "action needed — this won't fix itself")}`);
    else if (Number.isFinite(parkedAt) || state.mainModelRecovery?.pendingModelSwitch) {
      const recoveryLabel = "main-model recovery — automatic retry scheduled";
      lines.push(`├─ ${paint(theme, "dim", recoveryLabel)}`);
      const recoverySummary = formatMainModelRecoveryStatus(state.mainModelRecovery, extras?.mainModelFallbacks, now, extras?.mainModelRecoveryRuntime);
      recoverySummary.forEach((line) => lines.push(`│  ${paint(theme, "dim", line.replace(/^Main-model recovery: /, ""))}`));
    }
    else if (Number.isFinite(retryMs)) {
      // v0.38.31: "now" shares the transition grace window — a retry time
      // that passed long ago with no dispatch is overdue, not imminent.
      // 2026-09-16: a bare timed pause is the user's wait — the countdown
      // renders as "auto-continue", never "auto-retrying".
      const overdue = -retryMs >= PAUSED_RESUME_GRACE_MS;
      const when = retryMs > 0 ? `next probe in ${fmtElapsed(retryMs)}`
        : overdue ? "overdue — waiting on recovery timer"
        : "now";
      const supervisedLine = `auto-retrying · ${when}`;
      const userWhen = retryMs > 0 ? `auto-continue in ${fmtElapsed(retryMs)}`
        : overdue ? "auto-continue overdue — resume manually"
        : "auto-continuing…";
      lines.push(`├─ ${paint(theme, "dim", isSupervisedWait(g) ? supervisedLine : `scheduled wait — ${userWhen}`)}`);
    } else if (kind === "blocked" && state.mainModelRecovery?.manualResumeRequired === true) {
      lines.push(`├─ ${paint(theme, "warning", "manual recovery hold — automatic probes stopped")}`);
    } else if (kind === "blocked") {
      // Plain hold/retry: a separate prerequisite, when known, already
      // owns the action-first card above.
      lines.push(`├─ ${paint(theme, "warning", "blocked — resume to continue")}`);
    // v0.38.64 (021655): standby is parked on a running background agent
    // — the card waits with it instead of inventing a manual action.
    } else if (kind === "standby") {
      lines.push(`├─ ${paint(theme, "dim", "standby — waiting on a background agent")}`);
    } else if (kind === "wait") {
      lines.push(`├─ ${paint(theme, "dim", isSupervisedWait(g) ? "paused — waiting on a recovery timer" : "paused — waiting for you")}`);
    }
    // v0.27.1: wrap reason + suggested action (see wrap()). v0.28.22:
    // decision/wait reasons cap at 2 lines — the options/countdown below
    // carry the actionable content; error reasons keep 3. v0.34.64: retry-
    // class pauses (the auto-retrying line above) suppress the reason dump
    // — the recovery timer is the actionable content; dumping raw 429 JSON
    // under it just confuses the card.
    // v0.38.90: standby reasons are monitoring narration, not calls to
    // action — they render dim like waits (never warning), capped at 2
    // lines like decisions/waits. A background-agent status dump in full
    // warning yellow made every standby card shout like an error.
    const reasonPaint = isErr ? "error" : kind === "wait" || kind === "standby" ? "dim" : "warning";
    if (!Number.isFinite(retryMs)) {
      wrap(displayPauseReason(g.pauseReason), budget, kind === "decision" || kind === "wait" || kind === "standby" ? 2 : 3).forEach((w, i) => {
        lines.push(`${i === 0 ? "├─" : "│ "} ${paint(theme, reasonPaint, w)}`);
      });
    }
    const decisionOptions = kind === "decision" && g.pauseOptions && g.pauseOptions.length > 0
      ? g.pauseOptions
      : undefined;
    // v0.28.22: wait countdown — moved into the auto-retrying line above
    // (v0.34.64). The old separate `resumes X — or /goal resume now` line
    // implied manual rescue was the path; autoResume + the recovery-cleared
    // path now own "keep going" instead. Drop the manual nudge.
    // v0.27.1: what survives the pause — the first question at a pause is
    // "did I lose the work?". Answer it on the card.
    // v0.27.9: when the goal has no telemetry yet (restored-in-fresh-session
    // before the first turn), render "awaiting first turn" instead of "saved"
    // — the latter was misleading because no work was ever "saved" before the
    // session ended.
    if (kind === "wait") {
      // v0.38.31 (field 2026-09-08 180721): a recovery-timer wait carries no
      // objective-specific tail — owner + next are already on the lifecycle /
      // transition / auto-retry rows, and the parked suggestedAction is stock
      // provider-failure boilerplate identical on every recovery wait. End
      // the card here, closing the previous row as the footer.
      const tail = lines[lines.length - 1];
      if (tail !== undefined) lines[lines.length - 1] = tail.replace(/^├─|^│\s*/, "└─ ");
      return closePausedWithHistory(lines, deferredHistory, theme);
    }
    const spent: string[] = [];
    const tokUsed = g.usage?.tokensUsed ?? 0;
    const audits = g.auditHistory?.length ?? 0;
    if (tokUsed > 0) spent.push(`${fmtTokens(tokUsed)} tok spent`);
    if (audits > 0) spent.push(`${audits} audit${audits === 1 ? "" : "s"}`);
    const hasTelemetry = spent.length > 0;
    const savedLine = hasTelemetry
      ? `saved — ${spent.join(" · ")} · resumes exactly here`
      : `awaiting first turn — resumes exactly here`;
    const optionsFollow = decisionOptions !== undefined;
    const rawPauseAction = isCompactionRecoveryHold(g) ? compactionResumeAction(g.policy) : g.pauseSuggestedAction;
    // v0.39.55 (field 2026-10-27, audit 2026-10-27): the widget card printed
    // the raw suggested action, so a tweak proposal cut off mid-word still
    // showed its broken fragment ("...+ darkw") right next to the new
    // options. A truncated proposal has no typeable command — route it to
    // the same interactive flow the transcript card uses, so both surfaces
    // agree. A COMPLETE tweak keeps its verbatim command (it is whole and
    // typeable), so nothing else on this card changes.
    const pauseAction = rawPauseAction && tweakSuggestionTruncated(rawPauseAction)
      ? frameTweakSuggestion(rawPauseAction) ?? rawPauseAction
      : rawPauseAction;
    if (pauseAction) {
      lines.push(`├─ ${paint(theme, "dim", truncate(savedLine, budget))}`);
      const wrapped = wrap(sanitizeProviderDisplayText(pauseAction), budget, 3);
      // v0.28.22: for ACTION NEEDED pauses the action is the point — pop it.
      const actionPaint = kind === "error" ? "warning" : "dim";
      // v0.38.71 (field UI-SURVEY-2026-09-20 finding 1): the action precedes
      // the options — a 7-option decision card runs 16 rows and Pi core cuts
      // the tail, which used to hold the action. Options survive in full in
      // the ask_user_question dialog; the card keeps the resume path visible.
      wrapped.forEach((w, i) => lines.push(`${i === wrapped.length - 1 && !optionsFollow ? "└─" : "│ "} ${paint(theme, actionPaint, w)}`));
    } else {
      lines.push(`${optionsFollow ? "├─" : "└─"} ${paint(theme, "dim", truncate(savedLine, budget))}`);
    }
    // v0.28.22: decision options — one numbered line each (Claude Code /
    // muselinn-Ask convention), the recommended one accented and flagged.
    if (decisionOptions) {
      decisionOptions.slice(0, 6).forEach((opt, i) => {
        const rec = g.pauseRecommended === i + 1;
        const text = `${i + 1}. ${truncate(opt, budget - 4)}${rec ? " ◂ recommended" : ""}`;
        lines.push(`│  ${paint(theme, rec ? "accent" : "dim", text)}`);
      });
      if (decisionOptions.length > 6) lines.push(`│  ${paint(theme, "dim", `… and ${decisionOptions.length - 6} more`)}`);
      // v0.39.x: the stuck-question clock — say plainly that this question
      // will answer itself, so nobody is surprised by an adoption. Absent
      // when the clock is off or the recommendation may not be adopted.
      if (extras?.decisionAutoSelectLine) {
        wrap(extras.decisionAutoSelectLine, budget, 2).forEach((w) => {
          lines.push(`│  ${paint(theme, "dim", w)}`);
        });
      }
      // Close the options block; the history helper reopens it when deferred
      // rows follow.
      const lastOpt = lines[lines.length - 1];
      if (lastOpt !== undefined) lines[lines.length - 1] = lastOpt.replace(/^│  /, "└─ ");
    }
    return closePausedWithHistory(lines, deferredHistory, theme);
  }
  if (attention) {
    const budget = budgetFor(width, 3, 60);
    lines.push(`├─ ${paint(theme, attention.color, attention.detail)}`);
    if (attention.feedback) {
      // The detached result may arrive after the host continuation has
      // stalled. Keep the actionable report on the always-visible card; do
      // not make the user rely on a turn that may never start.
      wrap(`latest audit feedback: ${attention.feedback}`, budget, 3).forEach((w) => {
        lines.push(`│  ${paint(theme, attention.color, w)}`);
      });
    } else {
      wrap(displayPauseReason(g.pauseReason!), budget, 3).forEach((w) => {
        lines.push(`│  ${paint(theme, attention.color, w)}`);
      });
    }
    if (g.pauseSuggestedAction) {
      wrap(sanitizeProviderDisplayText(g.pauseSuggestedAction), budget, 2).forEach((w, i, all) => {
        lines.push(`${i === all.length - 1 ? "└─" : "│ "} ${paint(theme, "warning", w)}`);
      });
    } else {
      lines.push(`└─ ${paint(theme, "dim", "inspect /goal status before continuing")}`);
    }
    return lines;
  }
  // v0.33.0: "last action · next task" — Claude's done-row format meets the
  // pending queue. Segments join with a dim middot; missing ones drop out.
  // v0.34.124: the ring is not goal-scoped — entries from the PREVIOUS
  // goal outlive activation and painted the new goal's card with the old
  // ✓ complete_goal (0s) while the new goal sat waiting (note.md 221249).
  // Show only the latest action stamped after this goal's creation (5s
  // grace absorbs the activation race); unstamped legacy entries stay
  // visible (pre-v0.34.124 rings, test fixtures).
  const goalStart = Date.parse(g.createdAt);
  const goalScopedActions = [...(extras?.recent ?? [])].reverse().find((a) => {
    if (a.at === undefined) return true;
    return !Number.isFinite(goalStart) || a.at >= goalStart - 5_000;
  });
  const act = goalScopedActions;
  const mid: string[] = [];
  if (act) {
    // Stamped actions carry bucketed recency (a 3h-old ✓ must not read like
    // a fresh one). Bucketed like the head age so the render key never churns
    // per second; unstamped legacy entries and future stamps stay bare.
    const recency = act.at !== undefined && Number.isFinite(act.at) && act.at <= now
      ? ` ${paint(theme, "dim", `· ${fmtElapsed(bucketSilentMs(now - act.at))} ago`)}`
      : "";
    mid.push(`${paint(theme, act.ok ? "success" : "error", act.ok ? "✓" : "✗")} ${act.name}${act.arg ? ` ${paint(theme, "dim", truncate(act.arg, 24))}` : ""}${act.ms > 0 ? ` ${paint(theme, "dim", `(${fmtElapsed(act.ms)})`)}` : ""}${recency}`);
  }
  const next = nextPending(g);
  if (next) mid.push(`next: ${truncate(next, budgetFor(width, 9, 40))}`);
  if (mid.length > 0) lines.push(`├─ ${mid.join(` ${paint(theme, "dim", "·")} `)}`);
  const queue = state.list?.length ?? 0;
  // v0.34.43: a long-running list needs one concrete glimpse beyond the
  // counter. Keep it compact and truthful: state.list is the waiting queue,
  // so show only its immediate next item and how long it has waited. The
  // complete queue remains available through /list; this is a visual trail,
  // not a second queue surface.
  if (isList && queue > 0) {
    const nextItem = state.list?.[0];
    if (nextItem) {
      const added = Date.parse(nextItem.addedAt);
      const age = Number.isFinite(added) ? ` · waiting ${fmtElapsed(now - added)}` : "";
      const prefix = `↳ ${queue} waiting · up next: `;
      const objectiveBudget = budgetFor(width, visibleLen(`├─ ${prefix}`) + visibleLen(age), 40);
      lines.push(`├─ ${paint(theme, "accent", "↳")} ${queue} waiting · up next: ${truncate(nextItem.objective, objectiveBudget)}${paint(theme, "dim", age)}`);
    }
  }
  // v0.38.23: the card footer keeps task info only (queue depth). The
  // `/goal status` / `/glla` command hints were extension meta, not task
  // information — dropped. No queue, no footer at all.
  if (queue > 0) lines.push(`└─ ${paint(theme, "dim", `${queue} queued`)}`);
  // v0.38.28: provenance rows can be the entire detail block when there is
  // no recent action, pending task, or queue footer. Close that block with a
  // terminator instead of leaving `├─`/`│` suggesting missing rows.
  const provenanceEnd = provenanceStart + provenance.length;
  const detailedAgentRows = extras?.agents?.lines ?? (extras?.agents?.line ? [extras.agents.line] : []);
  if (provenance.length > 0 && detailedAgentRows.length === 0 && provenanceEnd === lines.length) {
    const last = lines[provenanceEnd - 1]!;
    if (last.startsWith("├─ ") || last.startsWith("│ ")) {
      lines[provenanceEnd - 1] = `└─ ${last.slice(3)}`;
    }
  }
  // A compact recovery/model row can be the final detail when no other card
  // fact follows it. Close that one row without changing the established
  // open-row shape for recent actions or worker details.
  if (recoveryLine && detailedAgentRows.length === 0 && lines.length > 0) {
    const last = lines[lines.length - 1]!;
    if (last.includes(recoveryLine) && (last.startsWith("├─ ") || last.startsWith("│ "))) {
      lines[lines.length - 1] = `└─ ${last.slice(3)}`;
    }
  }
  return lines;
}

/** v0.34.65: wall-clock duration for a terminal goal. updatedAt is the last
 * mutation (the archive/completion stamp), createdAt the start. Clamped ≥ 0;
 * unusable timestamps fall back to 0 (no duration shown). */
function goalDurationMs(g: Goal, now: number): number {
  const end = Date.parse(g.updatedAt);
  const start = Date.parse(g.createdAt);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return 0;
  return Math.max(0, end - start);
}

/**
 * v0.34.65: terminal-goal rendering. The widget used to vanish the instant a
 * goal completed — a finished batch with an empty list left no trace of what
 * ran or how long it took (note.md 2026-08-07, Screenshot_20260807_093742
 * "this seems weak for a complete goal").
 * v0.34.89: that became a full card (objective + ✓ complete · took X +
 * verdict sub-line) that read like an ACTIVE item sitting on the surface
 * forever (Screenshot_20260807_231205/231236). Now: ONE compact dim summary
 * line — `─ done · <objective> · took X` — history, not a second surface.
 * The verdict/reason stays in the archive and /goal status. v0.35.72 clears
 * the slot after the completion notification instead of retaining a second
 * live outcome row; the archive remains the durable history.
 */

/** Project only the human outcome for width-constrained TUI surfaces.
 * The durable recap (including Tests/verification) remains in the archive;
 * the completed-goal card is an at-a-glance user summary. */
function completionOutcomeForDisplay(summary: string): string {
  const source = summary.replace(/\r/g, "").trim();
  const matches = [...source.matchAll(/(?:^|\n)Outcome:\s*([\s\S]*?)(?=\n(?:Changed|Evidence|Tests|Unresolved|Next):|$)/gi)];
  const value = matches.at(-1)?.[1]?.trim() || source;
  const normalized = normalizeFindingLead(value);
  const primary = sanitizeDisplayText(normalized.outcome || value).replace(/\s+/g, " ").trim();
  const reason = [...new Set([normalized.reason.trim(), ...normalized.evidence].filter(Boolean))].join(" · ");
  return reason ? `${primary} — ${reason}` : primary || source.replace(/\s+/g, " ").trim();
}

function completedGoalLines(g: Goal, now: number, theme?: DisplayTheme, width?: number): string[] {
  const done = g.status === "complete";
  const why = g.status === "aborted" ? (g.stopReason ?? g.pauseReason) : undefined;
  // Audit 2026-09-07: the outcome word appeared twice (`✓ done · recap ·
  // ✓ done · took X`) — it leads once now. The recap budget accounts for
  // every fixed adornment around it (`─ ` + outcome + ` · ` + ` · ` +
  // tail); the old flat `-4` omitted ~8 cells so the recap truncated early.
  const outcome = done ? "✓ done" : "✗ aborted";
  const tail = `${why ? `${truncate(sanitizeDisplayText(why).replace(/\s+/g, " "), 28)} · ` : ""}took ${fmtElapsed(goalDurationMs(g, now))}`;
  const objBudget = width && width > 0
    ? Math.max(16, width - WIDGET_HORIZONTAL_MARGIN - 2 - visibleLen(outcome) - 3 - 3 - visibleLen(tail))
    : 44;
  // v0.34.91/v0.36.0: every newly archived terminal path carries a useful
  // recap — including abort/cancel/impossible-derived archives — while the
  // objective remains the compatibility fallback for legacy records.
  const recap = g.completionSummary?.trim()
    ? completionOutcomeForDisplay(g.completionSummary)
    : g.objective.replace(/\s+/g, " ");
  return [`${paint(theme, "dim", "─")} ${paint(theme, "dim", `${outcome} · ${truncate(recap, objBudget)} · ${tail}`)}`];
}

function projectExplicitlyStopped(loop: LoopState): boolean {
  return !loop.active && !!loop.stopReason?.startsWith("stopped by user (/loop ");
}

function respecBuilderLines(loop: LoopState, now: number, theme?: DisplayTheme, width?: number, scope?: RespecAuditLiveScope): string[] {
  const builder = loop.builder!;
  const stopped = projectExplicitlyStopped(loop);
  const coverage = respecCoverage(builder);
  const observation = loop.active && builder.phase === 'auditing' ? respecAuditObservation(builder, now, scope) : undefined;
  const tone = !loop.active ? 'warning' : observation?.tone ?? 'accent';
  const phase = !loop.active && builder.phase === "auditing" ? stopped ? "Audit stopped" : "Audit held" : observation?.toolWait ? 'Audit tool wait' : observation?.phase === 'quiet' ? 'Audit quiet' : observation?.phase === 'stalled' ? 'Audit stalled' : builder.phase === "planning" ? "Planning" : builder.phase[0]!.toUpperCase() + builder.phase.slice(1);
  const current = builder.tasks.find(t => t.status === "pending") ?? builder.tasks.at(-1);
  const blocker = builder.requirements.find(r => r.status === "blocked");
  const allBlocked = !loop.active && !stopped && coverage.blocked > 0 && coverage.blocked === coverage.remaining;
  const evidence = [...builder.requirements].reverse().find(r => r.evidence)?.evidence?.report ?? builder.history?.at(-1)?.report;
  const auditNeedsInspection = !!observation && !observation.live && !observation.toolWait && observation.phase !== 'queued';
  const action = stopped ? "Work stopped · /loop status · /loop respec starts a new project" : allBlocked ? "Blocked · /loop recheck to assess and continue repair work" : !loop.active ? "Work held · /loop status · /loop resume when ready" : auditNeedsInspection ? 'Audit execution unconfirmed · /loop status for activity and recovery details' : builder.phase === "auditing" ? "Independent verification pending · no action needed" : "Work continues · /loop pause · /loop refine";
  const narrowAction = stopped ? "Work stopped · /loop status" : allBlocked ? "/loop recheck · assess blockers" : !loop.active ? "/loop resume when ready · /loop status" : auditNeedsInspection ? 'Inspect audit · /loop status' : builder.phase === "auditing" ? "Independent audit pending · no action" : "Work continues · /loop pause";
  const progress = observation?.progress;
  const toolWait = observation?.toolWait;
  const auditLines = loop.active && builder.phase === "auditing" ? builder.audit?.infrastructureRetry?.pendingEpisode ? [
    respecAuditStatus(builder, now, scope).split(" · cause:")[0]!,
    `cause: ${safeDiagnostic(builder.audit.infrastructureRetry.diagnostic) ?? "No diagnostic recorded"}`,
    `retry deadline: ${new Date(builder.audit.infrastructureRetry.nextRetryAt).toISOString()}`,
  ] : progress ? [
    `auditor: ${toolWait ? `waiting on ${sanitizeDisplayText(progress.currentTool!)}` : observation!.label}${progress.round === 2 ? " · second pass" : ""} · ${sanitizeDisplayText(progress.model ?? "model pending")}`,
    ...(toolWait ? [`tool: ${sanitizeDisplayText(progress.currentTool!)} · ${Math.floor((now - progress.currentToolStartedAt!) / 1000)}s / ${Math.floor(progress.toolTimeoutMs! / 1000)}s budget`] : []),
    `audit elapsed ${Number.isFinite(progress.startedAt) && progress.startedAt <= now ? fmtElapsed(now - progress.startedAt) : 'unknown'}${progress.attemptStartedAt !== undefined && Number.isFinite(progress.attemptStartedAt) && progress.attemptStartedAt <= now ? ` · attempt ${fmtElapsed(now - progress.attemptStartedAt)}` : ''}`, 
    `last activity: ${observation?.age !== undefined ? `${fmtElapsed(observation.age)} ago` : "not observed"}${progress.activity ? ` · ${sanitizeDisplayText(progress.activity)}` : ""}${progress.retryAt !== undefined ? ` · retry in ${fmtElapsed(Math.max(0, progress.retryAt - now))}` : ""}`,
  ] : [respecAuditStatus(builder, now, scope)] : [];
  const title = `${paint(theme, 'dim', 'Loop / Project · ')}${paint(theme, tone, phase)}`;
  return [
    `${theme?.bold ? theme.bold(title) : title}${loop.active || builder.phase === "auditing" ? "" : stopped ? " · stopped" : " · held"} · increment ${builder.cycle}`,
    `├─ ${truncate(sanitizeDisplayText(builder.vision), budgetFor(width, 3, 75))}`,
    ...auditLines.map((line, index) => `├─ ${paint(theme, index === 0 ? tone : 'dim', truncate(line, budgetFor(width, 3, 90)))}`),
    `├─ ${paint(theme, coverage.verified > 0 ? "success" : "dim", `verified ${coverage.verified}/${coverage.total}`)} · ${paint(theme, coverage.remaining > 0 ? "warning" : "dim", `remaining ${coverage.remaining} · blocked ${coverage.blocked}`)}`,
    ...(current ? [`├─ ${builder.phase === "auditing" ? "claim" : "task"}: ${truncate(sanitizeDisplayText(current.text), budgetFor(width, 10, 70))}`] : []),
    ...(!loop.active && loop.stopReason ? [`├─ ${paint(theme, "warning", `${stopped ? "stopped" : "held"}: ${truncate(sanitizeDisplayText(loop.stopReason), budgetFor(width, stopped ? 12 : 9, 90))}`)}`] : []),
    ...(blocker ? [`├─ ${paint(theme, "warning", "blocked")}: ${truncate(respecBlockerHeadline(blocker), budgetFor(width, 12, 70))}`, `├─ ${paint(theme, "accent", "action")}: ${truncate(sanitizeDisplayText(blocker.blockerAction?.nextAction || "Ask agent to clarify why it cannot fix this"), budgetFor(width, 11, 70))}`, `├─ ${paint(theme, "accent", "/loop blockers")} · full reasons and next action`] : []),
    ...(evidence ? [`├─ ${paint(theme, "dim", `evidence: ${truncate(sanitizeDisplayText(evidence), budgetFor(width, 13, 65))}`)}`] : []),
    `└─ ${paint(theme, tone, toolWait ? "Waiting for tool completion · timeout recovery is automatic" : width && width < 60 ? narrowAction : action)}`,
  ];
}

function loopLines(l: LoopState, now: number, theme?: DisplayTheme, width?: number, extras?: WidgetExtras): string[] {
  // v0.33.0: slim loop card — header icon names the kind (∞ metricless,
  // ↓/↑ metric), all state folds into middot segments; line 2 is the live
  // "last action" line; footer is hints. The old per-line "loop ∞ iter" /
  // "best/last/stall" rows collapse into the header.
  const stallNote = (extras?.stalls ?? 0) > 0 ? ` ${paint(theme, "dim", "·")} ${paint(theme, "warning", `stalls:${extras!.stalls}`)}` : "";
  const icon = !l.measureCmd ? paint(theme, "accent", "∞") : paint(theme, "accent", l.direction === "min" ? "↓" : "↑");
  const segs: string[] = [];
  segs.push(`iter ${l.iteration}${l.maxIterations > 0 ? `/${l.maxIterations} ${paint(theme, "dim", meter(l.iteration / l.maxIterations))}` : ""}`);
  segs.push(fmtElapsed(now - Date.parse(l.startedAt)));
  const cadence = loopCadenceCountdown(l, now);
  if (cadence) segs.push(paint(theme, "dim", cadence));
  if (l.measureCmd) {
    segs.push(`best ${paint(theme, "success", `${l.bestValue ?? "n/a"}`)}`);
    segs.push(`last ${l.lastValue ?? "n/a"}`); // v0.33.1: a plateauing loop's current reading stays visible
    const stallText = `stall ${l.stallCount}/${l.plateauWindow}`;
    segs.push(l.stallCount >= l.plateauWindow - 1 ? paint(theme, "warning", stallText) : stallText);
  }
  const segsText = segs.join(` ${paint(theme, "dim", "·")} `);
  const targetBudget = width && width > 0
    ? Math.max(16, width - WIDGET_HORIZONTAL_MARGIN - 2 - 3 - visibleLen(segsText) - visibleLen(stallNote))
    : 44;
  const lines = [`${icon} LOOP ${truncate(sanitizeDisplayText(l.target), Math.max(1, targetBudget - 5))} ${paint(theme, "dim", "·")} ${segsText}${stallNote}`];
  // Loop-scoped twin of the v0.34.124 goal fix above: the ring is
  // process-global, so without scoping a live loop card wears the last
  // action of whatever ran before it. Same 5s activation grace, same
  // bucketed recency so a stale ✓ never reads as fresh.
  const loopStart = Date.parse(l.startedAt);
  const act = [...(extras?.recent ?? [])].reverse().find((a) => {
    if (a.at === undefined) return true;
    return !Number.isFinite(loopStart) || a.at >= loopStart - 5_000;
  });
  if (act) {
    const recency = act.at !== undefined && Number.isFinite(act.at) && act.at <= now
      ? ` ${paint(theme, "dim", `· ${fmtElapsed(bucketSilentMs(now - act.at))} ago`)}`
      : "";
    lines.push(`├─ ${paint(theme, act.ok ? "success" : "error", act.ok ? "✓" : "✗")} ${act.name}${act.arg ? ` ${paint(theme, "dim", truncate(act.arg, 24))}` : ""}${act.ms > 0 ? ` ${paint(theme, "dim", `(${fmtElapsed(act.ms)})`)}` : ""}${recency}`);
  }
  const footer = !l.measureCmd
    ? "metricless (no plateau) · /loop stop · /loop refine" // v0.33.2: the verb exists now
    : `${l.kind === "audit" ? "metric: closed findings" : truncate(sanitizeDisplayText(l.measureCmd), budgetFor(width, 3, 30))} · /loop stop`;
  // Audit 2026-09-07: the branch rides a detail row BEFORE the footer —
  // appending it after `└─` broke the footer-last tree invariant the
  // worker-row splice relies on.
  if (l.branchName) lines.push(`├─ ⎇ ${paint(theme, "muted", truncate(sanitizeDisplayText(l.branchName), budgetFor(width, 3, 50)))}`);
  lines.push(`└─ ${paint(theme, "dim", footer)}`);
  return lines;
}

function nextPending(g: Goal): string | undefined {
  const tasks = g.taskList?.tasks ?? [];
  const queue = [...tasks];
  while (queue.length > 0) {
    const t = queue.shift()!;
    if (t.status === "pending") return t.title;
    if (t.subtasks) queue.push(...t.subtasks);
  }
  return undefined;
}

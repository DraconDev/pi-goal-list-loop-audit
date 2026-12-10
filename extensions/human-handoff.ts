import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { clipSummaryValue } from "./finding-lead.js";
import { CARD_SECTION, LEGACY_CARD_SECTIONS, cardSectionName } from "./card-sections.js";
import type { Goal } from "./goal-loop-core.js";

export const BLOCKED_ACTION_HEADING = "Blocked — action required";
export const MISSING_BLOCKED_ACTION = "Complete the requirement described in the reason, then report the result.";

/** Recognize resume boilerplate without trying to infer prerequisites from prose. */
export function isResumeOnlyAction(action?: string): boolean {
  return !action?.trim() || /^(?:(?:run|use)\s+)?[`'"]?\/(?:goal|list|loop|glla)\s+resume[`'"]?(?:\s+(?:to continue|when ready))?[.!]?$/i.test(action.trim());
}

/** Do not turn an operator's deliberate pause or a system retry into a request
 * for input. Old records without an author need a concrete suggested action
 * before we claim that there's a separate step to take. */
export function hasManualPausePrerequisite(goal: Pick<Goal, "pauseKind" | "pauseSource" | "pauseResumeAt" | "pauseSuggestedAction">): boolean {
  if (goal.pauseSource === "user" || Number.isFinite(Date.parse(goal.pauseResumeAt ?? ""))) return false;
  return goal.pauseSource === "agent"
    ? goal.pauseKind === "blocked" || goal.pauseKind === undefined
    : goal.pauseKind === "blocked" && !isResumeOnlyAction(goal.pauseSuggestedAction);
}

/** Authoring contract, shared by goal/list completion and pause tools. The
 * display can preview a legacy report, but cannot invent its missing action.
 *
 * Field 2026-11-11 ("more like opencode's end-of-task summary"): the completion
 * half now asks for the MATERIAL a report is built from — a plain-language lede,
 * one finding group per work area, the real gate rows, the follow-ups and the
 * any required user action — instead of asking the agent to write a compact recap and
 * then relying on the renderer to rescue its shape. */
export const HUMAN_HANDOFF_GUIDANCE = `HUMAN HANDOFF: Write for the person using the project, not for an audit log. Say what changed or what is preventing progress in one or two plain sentences. Do not put investigation history, file inventories, tool counts, model names, hashes or verifier mechanics into the human explanation. Keep evidence in verificationSummary/gateRows (completion) or interruption.evidence (pause). Preserve real limitations; never claim an unobserved result. COMPLETION REPORT: Summarize the whole objective, including work completed before audit rework, rather than only the last fix or test run. Lead with the concrete result and why it matters to the user. For example, write "Overlapping saves now keep the latest confirmed edit. You can switch panels without losing changes" rather than "Implemented persistence improvements". Explain significant behavior changes and decisions in ordinary language; file paths support the explanation rather than replace it. Scale detail to the work: a small fix needs a short paragraph and verification, while a broad objective needs a few meaningful work areas. Do not invent sections or follow-up work to fill the template. Outcome is the lede — one or two plain sentences on the result, because the card uses its first clause as the headline and the rest as the prose lede. Group the work by area with findingGroups (subsystem, screen, or phase), each finding written as \`<user-visible outcome> — <concrete evidence>\` with a repo-relative path:line where one exists. Add gateRows for the commands you actually ran, with their real counts in notes: the report always shows them, and status is derived from those notes, never claimed. Put limitations in Unresolved and deliberately deferred scope in leftOut. Use Next: none unless there is a concrete action the user needs to take or explicitly asked to have called out. Keep rankings, deadlines and optional follow-up ideas in the relevant findings. Finding groups are detailed supporting material, not an excuse to repeat the whole report. For pause_goal keep reason to the unmet prerequisite and use suggestedAction for concrete steps, the relevant document or exact command; a resume command alone does not resolve a blocker. For waits explain the condition, not the scheduler, and do not promise completion at the next check.`;

/** A visibly abbreviated projection, never a semantic rewrite. Callers must
 * offer expansion or a durable record whenever this omits source content. */
export function humanTextPreview(text: string, budget = 280): string {
  const safe = stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
  return clipSummaryValue(safe, budget);
}

/** UTC is explicit and independent of the local machine's timezone. Keep the
 * original ISO value in state/details; invalid legacy values stay literal. */
export function humanCheckTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return humanTextPreview(value);
  return `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(date)}, ${date.toISOString().slice(11, 16)} UTC`;
}

/** Collapse supporting change inventories, not user actions or limitations.
 * The original message remains available through the host's expansion UI. */
export function compactHumanSummary(content: string): { content: string; omitted: boolean } {
  let section = "";
  let findings = 0;
  let summaryLines = 0;
  let omitted = false;
  let fence: { char: string; size: number; hidden: boolean } | undefined;
  const result: string[] = [];
  // Current receipts place the verdict, optional annotations and record
  // pointer in a separate final block. Legacy receipts use bullet trailers.
  const trimmed = content.trimEnd();
  const lastLineStart = trimmed.lastIndexOf("\n") + 1;
  const lastLine = trimmed.slice(lastLineStart);
  const hasReceipt = /(?:^| · )record: \S/i.test(lastLine);
  const priorLineStart = trimmed.lastIndexOf("\n", lastLineStart - 2) + 1;
  const hasInspection = trimmed.slice(priorLineStart, lastLineStart).startsWith("inspection-session:");
  const footerStart = hasReceipt ? (hasInspection ? priorLineStart : lastLineStart) : content.length;
  const body = content.slice(0, footerStart);
  const footer = content.slice(footerStart);
  for (const line of body.split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (!fence.hidden) result.push(line);
      if (marker?.[0] === fence.char && marker.length >= fence.size && /^\s{0,3}(?:`+|~+)\s*$/.test(line)) fence = undefined;
      continue;
    }
    if (marker) {
      const hidden = section === CARD_SECTION.summary || section === CARD_SECTION.whatChanged
        || section === LEGACY_CARD_SECTIONS[0] || section === LEGACY_CARD_SECTIONS[1];
      fence = { char: marker[0]!, size: marker.length, hidden };
      if (hidden) omitted = true; else result.push(line);
      continue;
    }
    // Canonical receipt trailers are outside the agent's body sections.
    // A Summary-only receipt must never lose its no-review qualification,
    // challenge disclosure or saved-record link to the paragraph budget.
    if (/^•\s/.test(line)) section = "";
    const heading = line.trim().replace(/^#{2,4}\s+/, "").replace(/^\*\*(.*?)\*\*$/, "$1");
    const sectionName = cardSectionName(heading);
    if (sectionName) {
      section = sectionName;
      // Each work area gets its own allowance. A global counter let a busy
      // first area erase every result from the rest of the objective.
      if (section === CARD_SECTION.summary || section === CARD_SECTION.whatChanged) findings = 0;
      result.push(line);
      continue;
    }
    const primaryFinding = /^(?:- |\d+\. )/.test(line);
    if (section === CARD_SECTION.summary && line.trim() && !primaryFinding) {
      if (/^#{2,4}\s|^\*\*.*\*\*$/.test(line) || ++summaryLines > 2) { omitted = true; continue; }
      // Keep the opening explanation intact; wrapping belongs to the TUI.
      result.push(line);
      continue;
    }
    if (section === CARD_SECTION.summary || section === CARD_SECTION.whatChanged || section === LEGACY_CARD_SECTIONS[0]) {
      // Flat findings and each named area get the same preview budget.
      if (/^\s{2,}\S|^\*\*\d+\./.test(line)) { omitted = true; continue; }
      if (primaryFinding) {
        if (++findings > 4) { omitted = true; continue; }
        const preview = humanTextPreview(line);
        if (preview !== line.trim()) omitted = true;
        result.push(preview);
        continue;
      }
    }
    // Never silently clip Follow-up items, Next steps or limitations: these
    // may contain an exact command, a permission boundary or an important
    // limitation.
    result.push(line);
  }
  const expansion = omitted ? "\n\nMore details are available in the expanded message and saved record." : "";
  return { content: result.join("\n") + footer + expansion, omitted };
}

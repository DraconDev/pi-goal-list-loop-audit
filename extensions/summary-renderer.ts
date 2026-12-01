import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text, stripTerminalSequences, truncateToWidth, type MarkdownTheme } from "@earendil-works/pi-tui";
import { compactHumanSummary } from "./human-handoff.js";
import { CARD_SECTION, NARROW_TABLE_COLUMNS, cardSectionName, tableAsBullets, tableRowCells } from "./card-sections.js";

export type SummaryTone = "success" | "warning" | "error" | "accent" | "dim" | "text";

/** Color describes a stated result; neutral evidence must never look passed. */
export function summaryHeadingTone(text: string): SummaryTone {
  const heading = stripTerminalSequences(text).replace(/^#+\s*/, "").trim();
  if (/^(?:Audit Report\b|\d+\.\s)/i.test(heading)) return "accent";
  if (/^(?:Aborted|Paused|Remaining|Unresolved|Follow-up items)\b/i.test(heading)) return "warning";
  if (/^(?:Failed|Disapproved|Error)\b/i.test(heading)) return "error";
  if (/^Done\b/i.test(heading)) return /without.*review|no review|impossible|skipped/i.test(heading) ? "warning" : "success";
  if (/^(?:Next steps|Next|What changed|What Changed|Verification|Checks & Build Verification|Evidence)\b/i.test(heading)) return "accent";
  if (/^(?:Final Repository State|Left out)\b/i.test(heading)) return "dim";
  return "text";
}

function structuralHeading(line: string): string | undefined {
  if (/^#{2,4}\s/.test(line)) return line;
  const plain = line.trim().replace(/^\*\*(.*?)\*\*$/, '$1');
  // Report shape (field 2026-11-11): `<section> · <area>` is a card section
  // too, so a collapsed receipt keeps its per-area labels instead of showing
  // the grouped `What changed` chrome as prose.
  return cardSectionName(plain) ? `### ${plain}` : undefined;
}

function labelTone(text: string): SummaryTone | undefined {
  text = stripTerminalSequences(text);
  if (/^(?:Unresolved|Remaining|Follow-up items)$/i.test(text)) return "warning";
  if (/^(?:Failed|Error|Disapproved)$/i.test(text)) return "error";
  if (/^(?:Next|Next steps)$/i.test(text)) return "accent";
  if (/^(?:Left out|Evidence|Note)$/i.test(text)) return "dim";
  return undefined;
}

export function summaryVerificationTone(text: string): SummaryTone {
  const counts = [...text.matchAll(/\b(\d+)\s+(?:failed|failures|errors)\b/gi)];
  if (counts.some(match => Number(match[1]) > 0) || /^\s*(?:FAIL|FAILED|ERROR)\b/im.test(text)) return "error";
  if (/\b(?:skipped|not run|inconclusive)\b/i.test(text) || /\b[1-9]\d*\s+reported\b/i.test(text)) return "warning";
  if (/\b(?:reported|not recorded|unknown)\b/i.test(text)) return "dim";
  if (/\b[1-9]\d*\s+passed\b/i.test(text) || /^\s*PASS\b/im.test(text)) return "success";
  return "text";
}

/** Split only structural section headings, never heading-like code samples. */
export function summaryMarkdownBlocks(content: string): string[] {
  const safe = stripTerminalSequences(content).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");
  const blocks: string[] = [];
  let lines: string[] = [];
  let fence: { char: string; size: number } | undefined;
  for (const line of safe.split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = { char: marker[0]!, size: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.size && /^\s{0,3}(?:`+|~+)\s*$/.test(line)) fence = undefined;
    } else if (!fence && structuralHeading(line) && lines.length) {
      blocks.push(lines.join("\n")); lines = [];
    }
    lines.push(line);
  }
  if (lines.length) blocks.push(lines.join("\n"));
  return blocks;
}

function summaryTheme(theme: Theme, sectionTone: SummaryTone, reportStyle: boolean): MarkdownTheme {
  const fg = (color: Parameters<Theme["fg"]>[0]) => (text: string) => theme.fg(color, text);
  return {
    heading: text => {
      const plain = stripTerminalSequences(text);
      const styled = theme.bold(theme.fg(summaryHeadingTone(plain), plain));
      if (reportStyle && /^Audit Report — /.test(plain)) return `\x1b[7m ${styled} \x1b[27m`;
      return reportStyle && /^\d+\.\s/.test(plain) ? `\x1b[4m${styled}\x1b[24m` : styled;
    },
    bold: text => {
      const tone = labelTone(text);
      return theme.bold(tone ? theme.fg(tone, stripTerminalSequences(text)) : text);
    },
    link: fg("mdLink"), linkUrl: fg("mdLinkUrl"), code: fg("mdCode"),
    codeBlock: fg("mdCodeBlock"), codeBlockBorder: fg("mdCodeBlockBorder"),
    quote: fg("mdQuote"), quoteBorder: fg("mdQuoteBorder"), hr: fg("mdHr"),
    listBullet: fg(sectionTone === "warning" ? "warning" : sectionTone === "accent" ? "accent" : "mdListBullet"),
    italic: text => theme.bold(text), strikethrough: text => theme.strikethrough(text), underline: text => theme.underline(text),
  };
}

/** Display label for the durable `Summary` section (see the render loop). */
export const SUMMARY_DISPLAY_HEADING = "What changed";

const REPORT_VERIFICATION = "Checks & Build Verification";
const REPORT_HEADINGS: Record<string, string> = {
  [CARD_SECTION.summary]: "Changes",
  [CARD_SECTION.whatChanged]: "Changes",
  [CARD_SECTION.verification]: REPORT_VERIFICATION,
  [CARD_SECTION.followUp]: "Findings",
  [CARD_SECTION.nextSteps]: "Next Steps",
};

/** Adapt the human-facing terminal projection to the report shape used by
 * Antigravity. This is deliberately display-only. Queued messages, archives,
 * and the completion journal retain the canonical report vocabulary. */
export function antigravitySummaryContent(content: string): string {
  let sectionNumber = 0;
  return summaryMarkdownBlocks(content).map((block, index) => {
    const [firstLine = "", ...body] = block.split("\n");
    if (index === 0 && /^##\s+Done\s+—\s+/i.test(firstLine)) {
      return [firstLine.replace(/^##\s+Done\s+—\s+/i, "## Audit Report — "), ...body].join("\n");
    }
    if (!structuralHeading(firstLine) || firstLine.includes("·")) return block;
    const section = cardSectionName(firstLine);
    const label = section && REPORT_HEADINGS[section];
    if (!label) return block;

    if (section === CARD_SECTION.verification) {
      // The composer puts the verification table immediately after the heading.
      const header = body.findIndex(line => line.trim() !== "");
      if (body[header] === "| Gate | Command | Result |") {
        body[header] = "| Check | Result | Notes |";
        for (let row = header + 2; body[row]?.startsWith("|"); row++) {
          const cells = tableRowCells(body[row]!);
          if (cells.length === 3) body[row] = `| ${cells[0]} | ${cells[2]} | ${cells[1]} |`;
        }
      } else if (body[header] === "| Verification | Status | Details |") {
        body[header] = "| Check | Result | Notes |";
      }
    }
    return [`## ${++sectionNumber}. ${label}`, ...body].join("\n");
  }).join("\n");
}

export function registerSummaryRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer("goal-event", (message, { outputPad, expanded }, theme) => {
    // Continuations share this custom type. Only durable terminal receipts
    // receive summary styling; the default host renderer handles other events.
    const metadata = message.details as { terminalApprovalGoalId?: string; summaryStyle?: string } | undefined;
    if (!metadata?.terminalApprovalGoalId || typeof message.content !== "string") return undefined;
    const reportStyle = metadata.summaryStyle === "antigravity";
    const canonicalContent = expanded ? message.content : compactHumanSummary(message.content).content;
    const content = reportStyle
      ? antigravitySummaryContent(canonicalContent)
      : canonicalContent;
    // The box is rebuilt per rendered width: the narrow-table decision lives
    // below, and a cached box would keep the shape chosen for an earlier
    // width. Widths are capped by the caller, so a resize simply re-renders.
    const boxFor = (width: number): Box => {
      const box = new Box(outputPad, 1, text => theme.bg("customMessageBg", text));
      let firstBlock = true;
      for (const block of summaryMarkdownBlocks(content)) {
        // v0.39.70 (#7): each block is its own Markdown component, and Pi trims
        // a component's trailing blank line — so sections ran together while
        // the heading-to-body gap survived (spacing read inverted). One blank
        // row BETWEEN sections restores the reading order.
        const firstLine = block.split("\n")[0] ?? "";
        const heading = structuralHeading(firstLine) ?? "";
        if (!firstBlock && block.trim()) {
          box.addChild(reportStyle && /^## \d+\.\s/.test(heading)
            ? new Text(theme.fg("dim", "─".repeat(Math.min(6, Math.max(0, width - 2 * outputPad)))), 0, 0)
            : new Spacer(1));
        }
        if (block.trim()) firstBlock = false;
        const sectionName = heading ? cardSectionName(heading.replace(/^#+\s+/, "")) : null;
        const tone = summaryHeadingTone(heading);
        const verification = sectionName === CARD_SECTION.verification
          || (reportStyle && heading.replace(/^## \d+\. /, "") === REPORT_VERIFICATION);
        // Narrow receipts (field 2026-11-11): Pi prints a Markdown table's RAW
        // pipe rows when the width cannot fit it, which a reader sees as
        // broken output. A verification table becomes
        // `- Gate — command — result` bullets when the card cannot hold it;
        // both shapes state the same derived facts.
        const sourceBlock = verification && width < NARROW_TABLE_COLUMNS
          ? tableAsBullets(block).join("\n")
          : block;
        // Current receipts use plain section labels for host compatibility.
        // Promote them only in the display layer so Markdown can style them;
        // durable content and archive text remain unchanged.
        // Pi renders depth >=3 prefixes literally. Depth 2 preserves the
        // semantic heading style without exposing Markdown hashes.
        // v0.39.70 (#8): a grouped-change label (`What changed · <area>`) sits
        // under the Summary heading already, so the display shows the AREA as
        // a bold label directly above its bullets — not a second heading with
        // the section name repeated. Durable content keeps the full label (the
        // collapsed projection and the archive read it).
        const areaLabel = sectionName === CARD_SECTION.whatChanged
          ? /\u00b7\s*(.+?)\s*$/.exec(heading.replace(/^#+\s+/, ""))?.[1]
          : undefined;
        // The prose lede above the first section already IS the summary, so a
        // second `Summary` heading read as a repeat. The display names the
        // section for what it holds; durable content keeps `Summary` (the
        // collapsed projection and replayed receipts key on it).
        const displayHeading = sectionName === CARD_SECTION.summary ? `## ${SUMMARY_DISPLAY_HEADING}` : heading;
        const displayBlock = areaLabel
          ? `**${areaLabel}**` + sourceBlock.slice(firstLine.length)
          : heading ? displayHeading.replace(/^#{2,4}\s+/, '## ') + sourceBlock.slice(firstLine.length) : sourceBlock;
        box.addChild(new Markdown(displayBlock, 0, 0, summaryTheme(theme, tone, reportStyle), {
          color: text => theme.fg(verification ? summaryVerificationTone(stripTerminalSequences(text)) : tone === "dim" ? "dim" : "text", text),
        }));
      }
      return box;
    };
    let renderedAt = -1;
    let rendered: Box | undefined;
    return {
      render: width => {
        if (width <= 0) return [];
        if (!rendered || renderedAt !== width) {
          rendered = boxFor(width);
          renderedAt = width;
        }
        return rendered.render(width).map(line => truncateToWidth(line, width, "…"));
      },
      invalidate: () => { rendered?.invalidate(); rendered = undefined; renderedAt = -1; },
    };
  });
}

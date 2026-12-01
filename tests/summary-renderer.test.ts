import { test } from "node:test";
import assert from "node:assert/strict";
import { antigravitySummaryContent, registerSummaryRenderer, summaryHeadingTone, summaryMarkdownBlocks, summaryVerificationTone } from "../extensions/summary-renderer.js";
import { MockPi } from "./harness/mock-pi.js";
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import * as path from "node:path";
import activate from "../extensions/loops/goal.js";
import { visibleWidth, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { buildTerminalApprovalRender } from "../extensions/completion-summary.js";
import { seedGoal } from "./harness/mock-pi.js";
import type { Goal } from "../extensions/goal-loop-core.js";

const content = "## Done — The audit card is readable\n\nTook 8m.\n\n### What changed · Activity\n- **Audit activity stays visible** — Keeps the latest observation above the cutoff.\n\n### Follow-up items\n- **Unresolved** — The owner still needs confirmation.\n  \u2192 Next: Confirm the named owner.\n- **Left out** — Live production changes.\n\n### Verification\n190 passed, 0 failures.\n\n### Next steps\n- Reload after the active audit ends.\n";

test("structured Summary-only receipts preserve review qualifications and record links when collapsed", () => {
  const goal = seedGoal({ completionSummary: "Outcome: Updated labels.\n## Details\nReadable labels.\nFirst supporting paragraph.\n## Supporting details\nSecond supporting paragraph.\nChanged: none\nEvidence: supporting record\nTests: not run\nUnresolved: none\nNext: none" }) as unknown as Goal;
  const receipt = buildTerminalApprovalRender({ goal, status: "complete", approval: "— completed without a recorded completion review.", record: "— record: saved.md", extras: ["inspection-session: session-link"] });
  assert.ok(receipt.chatLines.includes("## Summary"), `fixture takes the structured Summary path:\n${receipt.chatLines.join("\n")}`);
  const message = { content: receipt.chatLines.join("\n"), details: { terminalApprovalGoalId: goal.id } };
  const before = message.content;
  const theme = loadThemeFromPath(path.resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor");
  const pi = new MockPi(); registerSummaryRenderer(pi.api);
  const output = (expanded: boolean) => stripTerminalSequences((pi.messageRenderers.get("goal-event")!(message, { outputPad: 1, expanded }, theme) as Component).render(100).join("\n")).replace(/\s+/g, " ");
  for (const expanded of [false, true]) {
    const text = output(expanded);
    assert.match(text, /without a recorded completion review/);
    assert.match(text, /record: saved.md/);
    assert.match(text, /inspection-session: session-link/);
  }
  assert.doesNotMatch(output(false), /Second supporting paragraph/);
  assert.match(output(true), /Second supporting paragraph/);
  assert.equal(message.content, before);
});

test("the rendered completion card retains the ask, four flat findings, and the receipt", () => {
  const goal = seedGoal({ objective: "Fix duplicate saves.\nVerify save_queue.ts on restart." }) as unknown as Goal;
  const receipt = buildTerminalApprovalRender({
    goal,
    status: "complete",
    approval: "— completed without a recorded completion review.",
    record: "— record: saved.md",
    extras: ["inspection-session: session-link"],
    completionSummary: [
      "Outcome: Pending edits survive a restart.",
      "## Persistence details",
      "- Edits stay queued.",
      "- Confirmed writes stay on disk.",
      "- Recovery skips stale retries.",
      "- Restored edits keep their order.",
      "## Metrics details",
      "- Duplicate writes get counted.",
      "Changed: none",
      "Evidence: supporting record",
      "Tests: none",
      "Unresolved: none",
      "Next: none",
    ].join("\n"),
  });
  const content = receipt.chatLines.join("\n");
  const theme = loadThemeFromPath(path.resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor");
  const pi = new MockPi(); registerSummaryRenderer(pi.api);
  const factory = pi.messageRenderers.get("goal-event")!;
  const render = (expanded: boolean) => stripTerminalSequences((factory({
    content, details: { terminalApprovalGoalId: goal.id },
  } as never, { outputPad: 1, expanded }, theme) as Component).render(40).join("\n")).replace(/\s+/g, " ");
  const collapsed = render(false);
  assert.match(collapsed, /Fix duplicate saves\. Verify save_queue\.ts on restart\./);
  assert.match(collapsed, /Recovery skips stale retries/);
  assert.match(collapsed, /Restored edits keep their order/);
  assert.doesNotMatch(collapsed, /Duplicate writes get counted/);
  assert.match(collapsed, /without a recorded completion review/);
  assert.match(collapsed, /inspection-session: session-link/);
  assert.match(collapsed, /record: saved\.md/);
  assert.match(render(true), /Duplicate writes get counted/);
});

test("semantic colors distinguish outcomes, actions, unresolved work and neutral evidence", () => {
  for (const [heading, tone] of [["Done — fixed", "success"], ["Aborted — user stopped", "warning"], ["Failed — check", "error"], ["Remaining", "warning"], ["Next", "accent"], ["Verification", "accent"], ["Final Repository State", "dim"], ["Done — without a recorded review", "warning"]]) assert.equal(summaryHeadingTone(heading!), tone);
  for (const [text, tone] of [["190 passed, 0 failures", "success"], ["10 passed, 2 failed", "error"], ["0 passed, 0 failed; not run", "warning"], ["3 passed, 1 reported", "warning"], ["Verification reported", "dim"], ["Clean exit 0", "text"]]) assert.equal(summaryVerificationTone(text!), tone);
  assert.equal(summaryVerificationTone("0 passed, 0 failed"), "text");
});

test("Antigravity projection preserves escaped pipes in verification cells", () => {
  const projected = antigravitySummaryContent([
    "## Verification",
    "| Gate | Command | Result |",
    "| --- | --- | --- |",
    "| Unit | npm test \\| tee log | PASS |",
  ].join("\n"));
  assert.match(projected, /\| Unit \| PASS \| npm test \\| tee log \|/);
  assert.doesNotMatch(projected, /\| Unit \| npm test \\| tee log \| PASS \|/);
});

test("Antigravity receipts render consecutive sections, a title highlight and responsive checks", () => {
  const goal = seedGoal({ completionSummary: "Outcome: Updated labels.\nChanged: none\nEvidence: supporting record\nTests: not run\nUnresolved: none\nNext: Reload the extension." }) as unknown as Goal;
  const receipt = buildTerminalApprovalRender({
    goal, status: "complete",
    findingGroups: [{ title: "Labels", findings: ["Labels fit in narrow panes."] }],
    gateRows: [{ gate: "Unit", command: "bun test | tee log", notes: "9 passed, 0 failed" }],
    approval: "— completion audit approved.",
    record: "— record: saved.md",
  });
  const content = receipt.chatLines.join("\n");
  assert.match(content, /^## Summary$/m);
  const theme = loadThemeFromPath(path.resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor");
  const pi = new MockPi(); registerSummaryRenderer(pi.api);
  const message = { content, details: { terminalApprovalGoalId: goal.id, summaryStyle: "antigravity" } };
  const factory = pi.messageRenderers.get("goal-event")!;
  for (const expanded of [true, false]) {
    const renderer = factory(message, { outputPad: 1, expanded }, theme) as Component;
    const wide = renderer.render(120).join("\n");
    const plain = stripTerminalSequences(wide);
    assert.match(plain, /Audit Report — Updated labels/);
    assert.match(wide, /\x1b\[7m/);
    assert.match(wide, /\x1b\[4m/);
    assert.match(plain, /──────.*\n\s*1\. Changes/);
    assert.match(plain, /2\. Checks & Build Verification/);
    assert.match(plain, /3\. Next Steps/);
    assert.match(plain.replace(/\s+/g, " "), /Check .* Result .* Notes/);
    assert.match(plain, /record: saved\.md/);
    const narrow = renderer.render(40);
    assert.ok(narrow.every(line => visibleWidth(line) <= 40));
    const narrowText = stripTerminalSequences(narrow.join("\n"));
    assert.doesNotMatch(narrowText, /^\s*\|/m);
    assert.match(narrowText.replace(/\s+/g, " "), /bun test \| tee log/);
  }
  assert.equal(message.content, content);
});

test("the first available report section starts at one and fenced examples stay literal", () => {
  const content = "## Aborted — User stopped\n\n```md\n## Summary\n| Gate | Command | Result |\n```\n\n## Verification\nNo checks ran.\n\n## Follow-up items\n- Confirm the scope.";
  assert.equal(antigravitySummaryContent(content), content
    .replace("## Verification", "## 1. Checks & Build Verification")
    .replace("## Follow-up items", "## 2. Findings"));
});

test("the actual extension installer registers the terminal summary renderer", () => {
  const pi = new MockPi(); activate(pi.api);
  assert.ok(pi.messageRenderers.has("goal-event"));
});

test("code fences and canonical Markdown survive semantic section splitting", () => {
  const source = "## Done\n\n### What Changed\n```md\n### Next\n```\n\n### Next\nReload.\n";
  const blocks = summaryMarkdownBlocks(source);
  assert.equal(blocks.length, 3);
  assert.equal(blocks.join("\n"), source);
  assert.ok(blocks[1]!.includes("```md\n### Next\n```"));
});

test("real dark/light renderers preserve content, fit narrow widths and color semantic labels", () => {
  for (const appearance of ["dark", "light"]) {
    const theme = loadThemeFromPath(path.resolve(import.meta.dirname, `../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/${appearance}.json`), "truecolor");
    const pi = new MockPi(); registerSummaryRenderer(pi.api);
    const emphasizedContent = content + "\n*Important follow-up*\n\n> Quoted evidence\n";
    const message = { content: emphasizedContent, details: { terminalApprovalGoalId: "approved-goal" } };
    const render = pi.messageRenderers.get("goal-event")!(message as never, { outputPad: 1 } as never, theme) as Component;
    for (const width of [0, 1, 20, 40, 80, 120]) {
      const lines = render.render(width);
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      if (width >= 40) {
        const plain = stripTerminalSequences(lines.join("\n")).replace(/\s+/g, " ");
        for (const phrase of ["Done", "Unresolved", "Left out", "190 passed", "Reload after"]) assert.ok(plain.includes(phrase), plain);
        assert.doesNotMatch(plain, /#{2,4}\s+(?:What changed|Follow-up items|Verification|Next steps)/, 'display headings never leak literal Markdown prefixes');
        assert.ok(lines.join("\n").includes(theme.fg("warning", "Unresolved")));
        assert.ok(lines.join("\n").includes(theme.fg("accent", "Next steps")));
        assert.ok(lines.join("\n").includes(theme.bold(theme.fg("text", "Important follow-up"))));
        assert.doesNotMatch(lines.join("\n"), /\x1b\[(?:\d+;)*3(?:;\d+)*m/, "summary emphasis and quotes must not enable italics");
      }
    }
    assert.equal(message.content, emphasizedContent, "saved/transcript content receives no ANSI or rewriting");
  }
});

test("plain receipt headings get semantic styling without coloring entire findings", () => {
  const theme = loadThemeFromPath(path.resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor");
  const pi = new MockPi(); registerSummaryRenderer(pi.api);
  const plainContent = "Done — readable\n\nWhat Changed\n- **A user-visible improvement**\n\nRemaining\n- Still needs input.\n\nNext\n- Supply the input.\n";
  const message = { content: plainContent, details: { terminalApprovalGoalId: "approved-goal" } };
  const render = pi.messageRenderers.get("goal-event")!(message as never, { outputPad: 1 } as never, theme) as Component;
  const text = render.render(120).join("\n");
  assert.ok(text.includes(theme.fg("accent", "What Changed")));
  assert.ok(text.includes(theme.fg("warning", "Remaining")));
  assert.ok(text.includes(theme.fg("accent", "Next")));
  assert.ok(!text.includes(theme.fg("accent", "A user-visible improvement")));
  assert.equal(message.content, plainContent);
  assert.doesNotMatch(stripTerminalSequences(text), /#{2,4}\s/);
});

test("continuations retain Pi's default renderer and unsafe terminal sequences never execute", () => {
  const theme = loadThemeFromPath(path.resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor");
  const pi = new MockPi(); registerSummaryRenderer(pi.api); const factory = pi.messageRenderers.get("goal-event")!;
  assert.equal(factory({ content: "Continue the goal." } as never, { outputPad: 1 } as never, theme), undefined);
  const rendered = (factory({ content: content + "\x1b]52;c;bad\x07\x1b[2J", details: { terminalApprovalGoalId: "approved-goal" } } as never, { outputPad: 1 } as never, theme) as Component).render(80).join("\n");
  assert.doesNotMatch(rendered, /\x1b\]52|\x1b\[2J/);
});

test("failed verification does not color unrelated approval and archive references as failures", () => {
  const theme = loadThemeFromPath(path.resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor");
  const pi = new MockPi(); registerSummaryRenderer(pi.api);
  const render = pi.messageRenderers.get("goal-event")!({ content: "### Verification\n1 failed.\n\n- completion audit approved (1 review).\n- archive.md", details: { terminalApprovalGoalId: "approved-goal" } } as never, { outputPad: 1 } as never, theme) as Component;
  const ansi = render.render(120).join("\n");
  assert.ok(ansi.includes(theme.fg("error", "1 failed.")));
  assert.ok(ansi.includes(theme.fg("text", "completion audit approved (1 review).")));
  assert.ok(ansi.includes(theme.fg("text", "archive.md")));
});

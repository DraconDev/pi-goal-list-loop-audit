import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { State } from '../extensions/goal-loop-core.js';
import { buildUiStatusFooter, buildStatusText, buildWidgetLines, type DisplayTheme } from '../extensions/goal-loop-display.js';
import { projectUiStatus, uiStatusOwnerKey, type UiStatusContext } from '../extensions/ui-status.js';
import { projectCompactionStatus } from '../extensions/compaction-status.js';

const NOW = Date.parse('2026-10-10T12:00:00Z');
function fixture(): State {
  return { goal: { id: 'surface-owner', objective: 'Verify the redesigned UI', status: 'active', policy: 'goal',
    autoContinue: true, usage: { tokensUsed: 0, tokensLimit: 1000000 },
    createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }, list: [] };
}
function context(state: State): UiStatusContext {
  return { now: NOW, generation: 1, evidence: { ownerKey: uiStatusOwnerKey(state)!, generation: 1, observedAt: NOW,
    session: 'open', turnActive: true } };
}

test('compact and detailed production adapters agree with the footer', () => {
  const state = fixture(); const uiStatusContext = context(state);
  for (const compactAuditCard of [true, false]) {
    const lines = buildWidgetLines(state, undefined, NOW, undefined, 80, { uiStatusContext, compactAuditCard })!;
    const text = lines.join('\n');
    const footer = buildStatusText(state, undefined, NOW, undefined, { uiStatusContext, compactAuditCard })!;
    assert.match(text, /GOAL · working · RUNNING/);
    assert.match(text, /│  Verify the redesigned UI/);
    assert.match(lines.at(-1)!, /^└─ next: Observed work is in progress$/);
    assert.match(footer, /RUNNING · goal working/);
    assert.doesNotMatch(text, /detached worker|SUPERVISING/);
  }
});

test('saved audit is unconfirmed on both paths, never called dead or automatically applying', () => {
  const state = fixture(); state.goal!.status = 'auditing';
  state.goal!.pendingCompletion = { phase: 'running', completionSummary: 'saved', at: new Date(NOW - 15 * 86400000).toISOString() };
  for (const compactAuditCard of [true, false]) {
    const extras = { uiStatusContext: { now: NOW }, compactAuditCard };
    const text = buildWidgetLines(state, undefined, NOW, undefined, 100, extras)!.join('\n');
    assert.match(text, /EXECUTION UNCONFIRMED/);
    assert.doesNotMatch(text, /worker dead|No action needed|review applies automatically/);
    assert.match(buildStatusText(state, undefined, NOW, undefined, extras)!, /EXECUTION UNCONFIRMED/);
  }
});

test('actual prerequisite precedes evidence and remains visible at narrow width', () => {
  const state = fixture(); state.goal!.status = 'paused'; state.goal!.pauseKind = 'blocked';
  state.goal!.pauseReason = 'Version evidence missing'; state.goal!.pauseSuggestedAction = 'Paste AAV version';
  const lines = buildWidgetLines(state, undefined, NOW, undefined, 40, { uiStatusContext: context(state) })!;
  assert.match(lines[0]!, /BLOCKED/);
  assert.match(lines[2]!, /├─ next: Paste AAV version/);
  assert.ok(lines.length <= 8, 'paused card includes bounded resume semantics');
  assert.ok(lines.every(line => visibleWidth(line) <= 40));
  assert.doesNotMatch(lines.join('\n'), /resume to continue|No action needed/);
});

test('narrow footers reserve required commands before secondary context', () => {
  const theme: DisplayTheme = { fg: (_color, text) => `\x1b[38;5;179m${text}\x1b[0m` };
  for (const command of ['/glla resume', '/goal resume', '/list resume', '/goal decide']) {
    const state = fixture();
    state.goal!.status = 'paused'; state.goal!.pauseKind = 'blocked';
    state.goal!.pauseSuggestedAction = `${command} releases the held workflow after inspection`;
    const status = { ...projectUiStatus(state, { now: NOW }), queueDepth: 12,
      recoveryNote: 'recovery deadline saved but timer not observed' };
    for (const width of [32, 40, 60]) for (const style of [undefined, theme]) {
      const footer = buildUiStatusFooter(status, NOW, style, width);
      const plain = footer.replace(/\x1b\[[0-9;]*m/g, '');
      assert.ok(plain.includes(command), `${command} at ${width}: ${plain}`);
      assert.ok(visibleWidth(footer) <= width);
    }
  }
});

test('a trailing resume command is never promoted ahead of the missing prerequisite', () => {
  const state = fixture();
  Object.assign(state.goal!, { status: 'paused', pauseKind: 'blocked', pauseSource: 'agent',
    pauseReason: 'The toolbar screenshot is missing.',
    pauseSuggestedAction: 'Attach the full-window screenshot of the open toolbar popup, then use /goal resume.' });
  const status = projectUiStatus(state, { now: NOW });
  for (const width of [32, 40, 80, 96]) {
    const text = buildUiStatusFooter(status, NOW, undefined, width);
    assert.match(text, /Attach the full-window/);
    assert.ok(!text.includes('/goal resume') || text.indexOf('/goal resume') > text.indexOf('Attach'), text);
  }
});

test('resume-only legacy advice does not displace the saved reason on a short manual card', () => {
  const state = fixture();
  Object.assign(state.goal!, { status: 'paused', pauseKind: 'blocked', pauseSource: 'agent',
    pauseReason: 'The toolbar screenshot is missing.', pauseSuggestedAction: 'Use /goal resume to continue.' });
  const uiStatusContext = { now: NOW };
  const lines = buildWidgetLines(state, undefined, NOW, undefined, 80, { uiStatusContext, maxWidgetLines: 3 })!;
  assert.equal(lines.length, 3);
  assert.match(lines[1]!, /why: The toolbar screenshot is missing/);
  assert.match(lines[2]!, /\/glla status/);
  assert.doesNotMatch(lines.join('\n'), /\/goal resume/);
});

test('persistence-hold footer preserves the inspection command after prerequisite prose', () => {
  const state = fixture();
  const status = projectUiStatus(state, { now: NOW, persistenceHold: 'Journal write failed' });
  assert.match(status.nextAction, /^Resolve persistence failure before continuing; \/glla status/);
  const theme: DisplayTheme = { fg: (_color, text) => `\x1b[38;5;179m${text}\x1b[0m` };
  for (const width of [32, 40, 60]) for (const style of [undefined, theme]) {
    const footer = buildUiStatusFooter(status, NOW, style, width);
    const plain = footer.replace(/\x1b\[[0-9;]*m/g, '');
    assert.ok(plain.includes('/glla status'), `${width}: ${plain}`);
    assert.ok(visibleWidth(footer) <= width);
    assert.doesNotMatch(plain, /resume|No action needed|automatic/);
  }
  const wide = buildUiStatusFooter(status, NOW, undefined, 200);
  assert.match(wide, /Resolve persistence failure before continuing; \/glla status for details/);
});

test('screenshot-shaped blocked glance keeps action first and diagnostics in detailed status', () => {
  const state = fixture();
  state.goal!.objective = 'Qualify live upload and fresh restoration on the watched fixture repository';
  state.goal!.status = 'paused'; state.goal!.pauseKind = 'blocked';
  state.goal!.pauseReason = 'Normal sync remains running and recent commits verified. Only this qualification is parked because installing the prepared service still requires interactive administrator execution. Pausing it does not pause the daemon. UNIQUE-WHY-TAIL';
  state.goal!.pauseSuggestedAction = 'Keep ordinary sync running. When ready, run the prepared command in the administrator handoff and return its complete output. UNIQUE-ACTION-TAIL';
  const base = context(state);
  const uiStatusContext: UiStatusContext = { ...base, evidence: { ...base.evidence!, compaction: projectCompactionStatus({
    tokens: 212_109, threshold: 200_000, observedAt: NOW, supervising: true, audit: false, paused: true,
    recovery: false, idle: true, pending: false, available: true, pressureBudget: false, marker: 'absent',
  }) } };
  const extras = { uiStatusContext, durableDeferRecommendation: { durableFix: 'install the operator service', deferRecommendations: ['keep the current user service'], durableBlocked: true } };
  for (const width of [40, 120, 240]) {
    const lines = buildWidgetLines(state, undefined, NOW, undefined, width, { ...extras, compactAuditCard: true })!;
    const text = lines.join('\n');
    assert.ok(lines.length <= 8, `${width} compact rows: ${lines.length}\n${text}`);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    assert.ok(text.indexOf('next:') < text.indexOf('why:'), text);
    assert.match(text, /resume: after that, \/goal resume/);
    assert.doesNotMatch(text, /selected:|compaction:|212109|token target/);
    assert.match(lines.at(-1)!, /(?:details|more): \/glla status/);
  }
  const detailed = buildWidgetLines(state, undefined, NOW, undefined, 240, { ...extras, compactAuditCard: false })!.join('\n');
  assert.match(detailed, /UNIQUE-ACTION-TAIL/);
  assert.match(detailed, /UNIQUE-WHY-TAIL/);
  assert.match(detailed, /selected:|compaction:/);
  const status = projectUiStatus(state, uiStatusContext);
  for (const width of [undefined, 240]) {
    const footer = buildUiStatusFooter(status, NOW, undefined, width);
    assert.ok(visibleWidth(footer) <= 96, `shared status segment is self-bounded: ${footer}`);
    assert.match(footer, /BLOCKED/);
  }
});

test('cohesive active card retains primary and fallback model context', () => {
  const state = fixture();
  const lines = buildWidgetLines(state, undefined, NOW, undefined, 120, { uiStatusContext: context(state), modelProvenance: {
    primary: 'openai-codex/gpt-6.1-sol', primarySource: 'inherited', fallbackRefs: ['minimax/MiniMax-M3.1-Flash'],
  } })!;
  assert.ok(lines.length <= 6);
  assert.match(lines.join('\n'), /model: primary openai-codex\/gpt-6.1-sol/);
  assert.match(lines.join('\n'), /fallbacks: minimax\/MiniMax-M3.1-Flash/);
  assert.match(lines.at(-1)!, /^└─/);
  assert.ok(lines.slice(1, -1).every(line => /^[│├]/.test(line)));
});

test('terminal cards remove redundant phase and irrelevant worker uncertainty', () => {
  const state = fixture(); state.goal!.status = 'complete';
  const text = buildWidgetLines(state, undefined, NOW, undefined, 80, { uiStatusContext: { now: NOW } })!.join('\n');
  assert.match(text, /✓ GOAL · COMPLETE/);
  assert.doesNotMatch(text, /complete · COMPLETE|no worker activity confirmed|execution unconfirmed|Evidence:/i);
  assert.match(text, /└─ next: No action needed/);
});

test('simultaneous holds and workflow issues remain cohesive and bounded', () => {
  const state = fixture(); state.goal!.status = 'paused'; state.goal!.pauseKind = 'blocked';
  state.goal!.pauseReason = 'Missing prerequisite'; state.goal!.pauseSuggestedAction = 'Supply evidence';
  const uiStatusContext = { ...context(state), workflowIssue: 'Audit rejected; replan required' };
  const lines = buildWidgetLines(state, undefined, NOW, undefined, 80, { uiStatusContext })!;
  assert.ok(lines.length <= 8, 'both holds and resume instructions fit the height budget');
  assert.match(lines.join('\n'), /next: Supply evidence/);
  assert.match(lines.join('\n'), /workflow: Audit rejected/);
});

test('narrow styled cards preserve uncertainty and clip ANSI by terminal cells', () => {
  const state = fixture(); state.goal!.status = 'auditing';
  const theme: DisplayTheme = { fg: (_color, text) => `\x1b[38;5;179m${text}\x1b[0m` };
  const lines = buildWidgetLines(state, undefined, NOW, theme, 40, { uiStatusContext: { now: NOW } })!;
  assert.match(lines[0]!, /EXECUTION UNCONFIRMED/);
  assert.ok(lines.every(line => visibleWidth(line) <= 40));
  assert.match(lines[1]!, /Verify the redesigned UI/);
  assert.doesNotMatch(lines.join('\n'), /\x1b\[[0-9;]*…/);
});

test('semantic warning color never replaces the text state', () => {
  const state = fixture();
  const theme: DisplayTheme = { fg: (color, text) => `<${color}>${text}</${color}>` };
  const text = buildStatusText(state, undefined, NOW, theme, { uiStatusContext: { now: NOW } })!;
  assert.match(text, /<warning>.*EXECUTION UNCONFIRMED/);
});

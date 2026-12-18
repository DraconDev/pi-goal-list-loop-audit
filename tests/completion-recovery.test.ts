import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import activate, { __testOnlyLoadState, __testOnlyRegisterAgentTools, __testOnlyRememberCtx, __testOnlyResetOwnerSession, __testOnlyResetStaleFlag, __testOnlyResetTerminalFlags } from '../extensions/loops/goal.js';
import { readState } from '../extensions/goal-loop-core.js';
import { continuationPrompt } from '../extensions/goal-continuation.js';
import { currentRecovery } from '../extensions/submission-recovery.js';
import { MockPi, tmpCwd, seedState, seedGoal, makeMockCtx, tick } from './harness/mock-pi.js';

const initial = process.env.GLLA_PI_BINARY;
afterEach(() => {
  if (initial === undefined) delete process.env.GLLA_PI_BINARY;
  else process.env.GLLA_PI_BINARY = initial;
  __testOnlyResetOwnerSession();
});
const bad = { required: 'executed', kind: 'runtime-observation', evidence: 'loaded' };
const good = { required: 'executed', kind: 'behavioral-check', evidence: 'fixture: round trip produced expected output' };
function fixture(policy = 'goal') {
  const cwd = tmpCwd();
  const script = `${cwd}/audit.mjs`;
  fs.writeFileSync(script, `#!/usr/bin/env node
import fs from 'node:fs';
process.stdin.once('data', () => {
  fs.appendFileSync(${JSON.stringify(cwd + '/calls')}, 'x');
  const emit = event => console.log(JSON.stringify(event));
  emit({ type:'tool_execution_start', toolCallId:'check', toolName:'read', args:{path:'fixture'} });
  emit({ type:'tool_execution_end', toolCallId:'check' });
  emit({ type:'message_update', assistantMessageEvent:{ type:'text_delta', delta:'<evidence>fixture missing output</evidence>\\n<disapproved/>' } });
  emit({ type:'agent_settled' });
  process.exit(0);
});`, { mode: 0o700 });
  process.env.GLLA_PI_BINARY = script;
  seedState(cwd, { goal: seedGoal({ policy, status: 'active', auditHistory: [] }) });
  const ctx = makeMockCtx(cwd, { sessionManager: { name: cwd } });
  function load() {
    __testOnlyResetStaleFlag(); __testOnlyResetTerminalFlags(); __testOnlyResetOwnerSession();
    __testOnlyLoadState(cwd);
    const pi = new MockPi();
    activate(pi.api); __testOnlyRegisterAgentTools(pi.api); __testOnlyRememberCtx(ctx as any);
    return pi;
  }
  let pi = load();
  return {
    reload() { pi = load(); },
    firstAdmission() {
      const records = fs.readFileSync(`${cwd}/.pi-glla/active.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      return records.find(row => row.type === 'state' && row.value.goal?.pendingCompletion)?.value.goal;
    },
    goal: () => readState(cwd).goal!,
    calls: () => fs.existsSync(`${cwd}/calls`) ? fs.readFileSync(`${cwd}/calls`, 'utf8') : '',
    submit: (outcomeClaims: typeof bad[], extra = {}) => pi.runTool('complete_goal', { completionSummary: 'Outcome: round trip. Changed: parser. Evidence: fixture. Tests: exercised. Unresolved: none. Next: none.', outcomeClaims, ...extra }, ctx),
    pause: (params: object) => pi.runTool('pause_goal', params, ctx),
    stop: () => pi.command(policy, 'pause', ctx),
  };
}

test('diagnostics: mixed evidence and structure are local, indexed and actionable', async () => {
  const f = fixture();
  const result = await f.submit([good, bad, { ...good, evidence: ' ' }]);
  assert.match(result.content[0]!.text, /outcomeClaims\[1\].kind: expected behavioral-check/);
  assert.match(result.content[0]!.text, /outcomeClaims\[2\].evidence/);
  const structure = await f.submit([], { completionSummary: 'Changed: src/a.ts, src/b.ts and src/c.ts.' });
  assert.match(structure.content[0]!.text, /findingGroups.*gateRows/);
  assert.equal(f.goal().pendingCompletion, undefined);
  assert.deepEqual(f.goal().auditHistory, []);
  assert.equal(f.calls(), '');
});

for (const mode of ['goal', 'list']) test(`lifecycle safeguards: ${mode} reload, correction, one independent rejection`, async () => {
  const f = fixture(mode);
  await f.submit([bad]);
  f.reload();
  await f.submit([good, { ...bad, evidence: 'different prose' }]);
  const g = f.goal();
  assert.equal(currentRecovery(g)?.attempts, 2);
  assert.match(continuationPrompt(g), /repeated ×2/);
  assert.equal(currentRecovery({ ...g, id: 'other' }), undefined);
  assert.equal(currentRecovery({ ...g, revision: (g.revision ?? 0) + 1 }), undefined);
  await f.pause({ reason: 'Auditor rejected the claim', suggestedAction: 'Change contract' });
  await f.pause({ reason: 'Completion rejected', redirect: '   ' });
  await f.submit([good], { newObjective: 'Change scope' });
  assert.equal(f.goal().objective, g.objective);
  assert.equal(f.goal().status, 'active');
  assert.equal(f.calls(), '');
  const result = await f.submit([good]);
  assert.equal(f.goal().submissionRecovery, undefined, result.content[0]!.text);
  assert.equal(f.firstAdmission().submissionRecovery, undefined, 'even a restart before the second write sees no stale recovery');
  for (let i = 0; i < 150 && !f.goal()?.auditHistory?.length; i++) await tick(25);
  assert.equal(f.calls(), 'x', result.content[0]!.text);
  assert.equal(f.goal().auditHistory?.length, 1);
  assert.equal(f.goal().auditHistory?.[0]?.approved, false);
  assert.equal(f.goal().status, 'active');
});

test('safeguards: weak evidence stays rejected; separate permission blocker and operator pause remain available', async () => {
  for (const manual of [true, false]) {
    const f = fixture();
    for (const kind of ['installation', 'journal-marker', 'runtime-observation']) {
      await f.submit([{ ...bad, kind }]);
      assert.equal(f.goal().pendingCompletion, undefined);
      assert.ok(currentRecovery(f.goal()));
    }
    if (manual) await f.stop();
    else await f.pause({ reason: 'Commit permission missing', suggestedAction: 'Authorize the specific staged changes', interruption: { reason: 'missing-permission', evidence: 'Shared checkout has unrelated edits and no approval to commit them' } });
    assert.equal(f.goal().status, 'paused');
    assert.equal(f.calls(), '');
  }
});

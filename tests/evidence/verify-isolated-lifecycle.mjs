// Standalone, bounded integration evidence. Never run from a collected test.
// Real Pi SDK for main sessions and real packaged-host CLI/RPC for detached audits.
// Only a loopback scripted provider; all settings, homes and journals are disposable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(script), '../..');
const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
const host = path.join(repo, 'node_modules/@earendil-works/pi-coding-agent');
const hostPackage = JSON.parse(fs.readFileSync(path.join(host, 'package.json'), 'utf8'));
const auditCli = path.join(host, hostPackage.bin.pi);
const stepFiles = ['restart-first.txt', 'restart-proof.txt', 'list-one.txt', 'list-two.txt', 'list-three.txt', 'loop-1.txt', 'loop-2.txt', 'respec-proof.txt'];
const marker = name => `Verified disposable artifact: ${name}`;
const ledger = cwd => path.join(cwd, '.pi-glla/active.jsonl');
function journal(cwd) {
  return fs.existsSync(ledger(cwd)) ? fs.readFileSync(ledger(cwd), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
}
const projection = cwd => journal(cwd).findLast(row => row.type === 'state')?.value;
const files = (cwd, dir) => fs.readdirSync(path.join(cwd, '.pi-glla', dir));
const snapshot = cwd => projection(cwd) ?? {};
async function until(label, fn, ms = 50_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await delay(40);
  }
  assert.fail(`Timed out waiting for ${label}`);
}
function report(name) {
  return { completionSummary: `Outcome: Wrote the fixture artifact.\nChanged: The expected artifact now exists.\nEvidence: ${name}\nTests: not run — detached review will read the artifact\nUnresolved: none\nNext: none`, verificationSummary: `${name} contains ${marker(name)}` };
}

async function runPi(phase, root, cwd) {
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
  const { Type } = await import('typebox');
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: path.join(agentDir, 'models.json'), modelNetworkEnabled: false });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, enableInstallTelemetry: false, cacheWarming: 'off', defaultProjectTrust: 'always' });
  const sessionIndex = path.join(root, 'goal-session.txt');
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [path.join(repo, 'extensions/loops/goal.ts')],
    extensionFactories: [pi => {
      pi.on('session_start', () => pi.setActiveTools([...pi.getActiveTools(), 'fixture_write']));
      pi.registerTool({ name: 'fixture_write', label: 'Fixture write', description: 'Write a single allowlisted disposable fixture artifact', parameters: Type.Object({ name: Type.String() }),
        async execute(_id, { name }, _signal, _update, ctx) {
          assert.equal(ctx.cwd, cwd);
          assert.ok(stepFiles.includes(name));
          fs.writeFileSync(path.join(cwd, name), `${marker(name)}\n`, { flag: 'wx' });
          return { content: [{ type: 'text', text: marker(name) }], details: {} };
        } });
    }],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.extensions.some(ext => ['goal', 'list', 'loop'].every(name => ext.commands.has(name))));
  const sessionManager = phase === 'goal-resume' ? SessionManager.open(fs.readFileSync(sessionIndex, 'utf8')) : SessionManager.create(cwd, path.join(root, 'sessions'));
  const model = modelRuntime.getModel('fixture', 'main');
  assert.ok(model);
  const { session } = await createAgentSession({ cwd, agentDir, model, modelRuntime, resourceLoader: loader, sessionManager, settingsManager, thinkingLevel: 'off', noTools: 'builtin' });
  const no = () => {};
  const faults = [], notices = [], confirmations = [];
  const uiContext = {
    select: async (title, options) => {
      confirmations.push(title);
      return phase === 'respec' && title.includes('Confirm intended project') && options.includes('Yes') ? 'Yes' : undefined;
    },
    confirm: async (title, body) => {
      confirmations.push(title);
      return phase === 'list' && title === 'Import into list?' && ['list-one.txt', 'list-two.txt', 'list-three.txt'].every(name => body.includes(name));
    },
    input: async () => undefined,
    notify: (text, level) => notices.push({ text, level }), onTerminalInput: () => no,
    setStatus: no, setWorkingMessage: no, setWorkingVisible: no, setWorkingIndicator: no, setHiddenThinkingLabel: no, setWidget: no, setFooter: no, setHeader: no, setTitle: no,
    custom: async () => undefined, // Real RPC custom widgets are unavailable; use the select fallback.
    pasteToEditor: no, setEditorText: no, getEditorText: () => '', editor: async () => undefined,
    addAutocompleteProvider: no, setEditorComponent: no, getEditorComponent: () => undefined, getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'Headless fixture' }), getToolsExpanded: () => false, setToolsExpanded: no,
  };
  await session.bindExtensions({ mode: 'json', uiContext, onError: error => faults.push(JSON.stringify(error)) });
  session.subscribe(event => {
    if (event.type === 'tool_execution_end' && event.isError) faults.push(`${event.toolName}: ${JSON.stringify(event.result)}`);
    if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'error') faults.push(event.message.errorMessage);
  });
  const command = text => session.prompt(text);
  if (phase === 'goal-start') {
    await command('/goal start Write the restart proof artifact. Done when: restart-proof.txt exists with the fixture proof marker.');
    await until('first checkpoint', () => fs.existsSync(path.join(cwd, 'restart-first.txt')));
    await session.waitForIdle();
    await command('/goal pause');
    const held = snapshot(cwd).goal;
    assert.equal(held.status, 'paused');
    assert.ok(sessionManager.getSessionFile(), 'Pi created a real resumable session file');
    fs.writeFileSync(sessionIndex, sessionManager.getSessionFile());
    fs.writeFileSync(path.join(root, 'held.json'), JSON.stringify({ id: held.id, session: sessionManager.getSessionId(), pid: process.pid }));
  } else if (phase === 'goal-resume') {
    const held = JSON.parse(fs.readFileSync(path.join(root, 'held.json'), 'utf8'));
    assert.notEqual(held.pid, process.pid);
    assert.equal(sessionManager.getSessionId(), held.session);
    assert.equal(snapshot(cwd).goal?.id, held.id);
    assert.equal(snapshot(cwd).goal?.status, 'paused');
    assert.equal(fs.existsSync(path.join(cwd, 'restart-proof.txt')), false);
    await command('/goal resume');
    await until('approved archive', () => files(cwd, 'archive').includes(`${held.id}.md`) && !snapshot(cwd).goal);
    const rows = journal(cwd);
    const resumed = rows.findIndex(row => row.type === 'state' && row.value.goal?.id === held.id && row.value.goal.status === 'active' && rows.slice(0, rows.indexOf(row)).some(before => before.type === 'state' && before.value.goal?.status === 'paused'));
    const approved = rows.findIndex(row => row.type === 'state' && row.value.goal?.id === held.id && row.value.goal.pendingCompletion?.phase === 'settling' && row.value.goal.pendingCompletion?.verdictAt);
    const archived = rows.findIndex(row => row.type === 'goal_archived' && row.value.goalId === held.id && row.value.status === 'complete');
    assert.ok(resumed >= 0 && resumed < approved && approved < archived, 'resume, durable approval, then archive');
    console.log('goal: paused cold restart, same session and goal; durable approval before archive');
  } else if (phase === 'list') {
    await command('/list add\n- Write list-one.txt. Done when: list-one.txt contains the fixture proof marker.\n- Write list-two.txt. Done when: list-two.txt contains the fixture proof marker.\n- Write list-three.txt. Done when: list-three.txt contains the fixture proof marker.');
    assert.deepEqual(confirmations, ['Import into list?']);
    await until('all three archived list items', () => files(cwd, 'archive').filter(name => name.endsWith('.md')).length === 3 && !snapshot(cwd).goal);
    const rows = journal(cwd).filter(row => row.type === 'goal_archived' && row.value.status === 'complete');
    assert.deepEqual(rows.map(row => /\blist-(?:one|two|three)\.txt\b/.exec(row.value.objective)?.[0]), ['list-one.txt', 'list-two.txt', 'list-three.txt']);
    assert.equal(new Set(rows.map(row => row.value.goalId)).size, 3);
    assert.equal(snapshot(cwd).list.length, 0);
    assert.equal(files(cwd, 'goals').filter(name => name.endsWith('.queue.json')).length, 0);
    console.log('list: three distinct items worked and archived in order; empty queue and no queue sidecars');
  } else if (phase === 'loop') {
    await command('/loop start "Build two numbered fixture artifacts" measure=none max=2');
    await until('loop stopping at bound', () => snapshot(cwd).loop?.active === false);
    const loop = snapshot(cwd).loop;
    assert.equal(loop.iteration, 2);
    assert.match(loop.stopReason, /max iterations reached/);
    assert.equal(files(cwd, 'archive').length, 0, 'ordinary loop stop is not audited goal completion');
    console.log(`loop: ${loop.stopReason}; two artifacts; no audit archive`);
  } else {
    await command('/loop respec Build a disposable artifact with independent review');
    await until('respec terminal approval', () => snapshot(cwd).loop?.builder?.phase === 'complete');
    const builder = snapshot(cwd).loop.builder;
    assert.equal(confirmations.length, 1, 'adopting requirements passed the confirmation UI');
    assert.deepEqual(builder.requirements.map(r => [r.id, r.status, r.evidence?.model]), [['artifact', 'verified', 'fixture/auditor']]);
    const archives = files(cwd, 'archive');
    assert.equal(archives.length, 1);
    assert.match(archives[0], /^respec-/);
    const record = JSON.parse(fs.readFileSync(path.join(cwd, '.pi-glla/archive', archives[0]), 'utf8'));
    assert.deepEqual(record.builder.requirements, builder.requirements);
    console.log('respec: one confirmed requirement remained open before review, then verified and archived with auditor evidence');
  }
  await session.waitForIdle();
  assert.deepEqual(faults, []);
  await session.abort();
  session.dispose();
}

function sse(res, content, model) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const push = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: `fixture-${randomUUID()}`, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  push({ role: 'assistant' });
  const isTool = typeof content === 'object';
  push(isTool ? { tool_calls: [{ index: 0, id: randomUUID().replaceAll('-', ''), type: 'function', function: { name: content.name, arguments: JSON.stringify(content.args) } }] } : { content });
  push({}, isTool ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}
const tool = (name, args) => ({ name, args });
const write = name => tool('fixture_write', { name });
const claim = name => tool('complete_goal', report(name));
const work = name => [write(name), claim(name)];
const respec = [tool('propose_project_requirements', { requirements: [{ id: 'artifact', text: 'Fixture artifact', acceptance: 'respec-proof.txt contains the fixture proof marker.' }] }),
  tool('plan_project_increment', { tasks: [{ id: 'publish', text: 'Write the artifact', requirementIds: ['artifact'] }] }),
  write('respec-proof.txt'), tool('claim_project_task', { id: 'publish' }), tool('audit_project_increment', { claim: 'respec-proof.txt contains the fixture proof marker' }), 'The independent auditor has the claim.'];
const mainScripts = {
  'goal-start': [write('restart-first.txt'), 'Checkpoint saved; waiting for the operator.'],
  'goal-resume': work('restart-proof.txt'),
  list: ['list-one.txt', 'list-two.txt', 'list-three.txt'].flatMap(work),
  loop: [write('loop-1.txt'), 'First iteration wrote its artifact.', write('loop-2.txt'), 'Second iteration wrote its artifact.'],
  respec,
};
const auditedFiles = ['restart-proof.txt', 'list-one.txt', 'list-two.txt', 'list-three.txt', 'respec-proof.txt'];

async function drive() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glla-audit-lifecycle-'));
  const home = path.join(root, 'home'), agentDir = path.join(root, 'agent');
  fs.mkdirSync(home); fs.mkdirSync(agentDir);
  const settings = path.join(root, 'glla-settings.json');
  fs.writeFileSync(settings, JSON.stringify({ auditorModel: 'fixture/auditor', auditorMirrorSessionExtensions: false, autoAcceptDrafts: false, autoResume: false,
    auditSpotCheckRate: 0, contextThreshold: 0, notifyExternal: false, hourlyRetryProbe: false, heartbeatSeconds: 5 }));
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false }, enableInstallTelemetry: false, cacheWarming: 'off', defaultProjectTrust: 'always' }));
  const modelNames = ['main', 'auditor'];
  const facts = [];
  let phase, cwd, mainCalls, faults = [];
  let child;
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer local-fixture-key');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks));
      assert.ok(modelNames.includes(request.model));
      if (request.model === 'main') {
        const next = mainScripts[phase][mainCalls++];
        assert.ok(next, `unexpected extra main request in ${phase} (${mainCalls})`);
        if (typeof next === 'object') assert.ok(request.tools.some(entry => entry.function?.name === next.name), `missing Pi tool ${next.name}`);
        sse(res, next, request.model);
        return;
      }
      const brief = request.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content)).join(' ');
      const name = auditedFiles.find(file => brief.includes(file));
      assert.ok(name, 'auditor brief names a fixture artifact');
      const read = request.messages.findLast(m => m.role === 'tool');
      if (!read) {
        assert.ok(request.tools.some(entry => entry.function?.name === 'read'));
        sse(res, tool('read', { path: name }), request.model);
        return;
      }
      assert.match(JSON.stringify(read.content), new RegExp(marker(name).replaceAll('.', '\\.')));
      const state = snapshot(cwd);
      if (phase === 'respec') {
        assert.equal(state.loop?.builder?.phase, 'auditing');
        assert.deepEqual(state.loop.builder.requirements.map(r => r.status), ['open']);
        assert.equal(files(cwd, 'archive').length, 0);
      } else {
        assert.equal(state.goal?.status, 'auditing');
        assert.equal(fs.existsSync(path.join(cwd, '.pi-glla/archive', `${state.goal.id}.md`)), false);
      }
      facts.push({ phase, artifact: name, round: brief.includes('AUDITOR CHALLENGE ROUND') ? 'challenge' : 'primary', beforeVerdictArchive: false });
      sse(res, `<evidence>\nRead ${name}: ${marker(name)}\n</evidence>\n<approved/>`, request.model);
    } catch (error) {
      faults.push(String(error));
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error) } }));
      child?.kill();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const models = modelNames.map(id => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 200_000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }));
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local-fixture-key', models } } }));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TMPDIR: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', GLLA_GLOBAL_SETTINGS_PATH: settings, GLLA_PI_BINARY: auditCli, npm_config_offline: 'true', NO_PROXY: '127.0.0.1' };
  try {
    for (phase of Object.keys(mainScripts)) {
      cwd = path.join(root, phase.startsWith('goal-') ? 'goal' : phase);
      fs.mkdirSync(path.join(cwd, '.pi-glla'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.pi-glla/update-check.json'), JSON.stringify({ latest: version, checkedAt: Date.now() }));
      faults = [];
      mainCalls = 0;
      child = spawn(process.execPath, [script, '--child', phase, root, cwd], { env, stdio: 'inherit', timeout: 65_000 });
      const [code, signal] = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (...result) => resolve(result)); });
      child = undefined;
      assert.deepEqual(faults, []);
      assert.equal(code, 0, `${phase} Pi process (signal ${signal}); fixture ${root}`);
      assert.equal(mainCalls, mainScripts[phase].length, `main request count in ${phase}`);
    }
    assert.deepEqual([...new Set(facts.map(fact => fact.artifact))], auditedFiles);
    console.log(JSON.stringify({ host: hostPackage.version, extension: version, auditObservations: facts }));
    console.log('ISOLATED_LIFECYCLE_PASS');
    fs.rmSync(root, { recursive: true, force: true });
  } catch (error) {
    console.error(`ISOLATED_LIFECYCLE_FAIL; disposable state retained at ${root}`);
    throw error;
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

if (process.argv[2] === '--child') {
  try { await runPi(...process.argv.slice(3)); process.exit(0); }
  catch (error) { console.error(error); process.exit(1); }
} else await drive();

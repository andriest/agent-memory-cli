import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/agent-memory.mjs', import.meta.url));
const EMPTY_CLAUDE_CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-config-empty-'));

function write(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof text === 'string' ? text : JSON.stringify(text, null, 2));
  }
}

function tempRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  write(dir, files);
  return dir;
}

function commitAll(dir) {
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], { cwd: dir });
}

function run(cwd, args, input, extraEnv = {}) {
  const env = { ...process.env };
  for (const k of ['CLAUDECODE', 'AGENT_MEMORY_AGENT', 'AGENT_MEMORY_DIR', 'CLAUDE_PROJECT_DIR', 'CODEX_THREAD_ID', 'CODEX_SANDBOX']) delete env[k];
  Object.assign(env, extraEnv);
  // Never read the developer's real Claude Code memory.
  env.CLAUDE_CONFIG_DIR = EMPTY_CLAUDE_CONFIG;
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, input, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const hook = (agent, event, payload) => run(os.tmpdir(), ['hook', agent, event], JSON.stringify(payload));
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const readJson = (dir, rel) => JSON.parse(read(dir, rel));

// --- Setup ------------------------------------------------------------------------------

test('install is one command, idempotent, and never overwrites memory', () => {
  const dir = tempRepo();
  const first = run(os.tmpdir(), ['install', dir]);
  assert.equal(first.code, 0, first.err);
  for (const f of ['README.md', 'project.md', 'decisions.md', 'learnings.md', 'handoff.md', '.gitignore']) {
    assert.ok(fs.existsSync(path.join(dir, 'docs/memory', f)), f);
  }
  const config = readJson(dir, '.agent-memory.json');
  assert.equal(config.dir, 'docs/memory');
  assert.deepEqual(config.agents, ['claude', 'antigravity', 'codex']);
  assert.match(read(dir, 'docs/memory/.gitignore'), /^\.state\.json$/m);

  write(dir, { 'docs/memory/project.md': '# Project\n\n## Overview\nMy app.\n' });
  const second = run(dir, ['init']);
  assert.equal(second.code, 0);
  assert.doesNotMatch(second.out, /\b(created|updated)\s/);
  assert.equal(read(dir, 'docs/memory/project.md'), '# Project\n\n## Overview\nMy app.\n');
});

test('install --agents limits integrations and is remembered in the config', () => {
  const dir = tempRepo();
  run(dir, ['install', '--agents', 'antigravity']);
  assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')));
  assert.deepEqual(readJson(dir, '.agent-memory.json').agents, ['antigravity']);
  assert.equal(run(dir, ['install', '--agents', 'gpt']).code, 1);
});

test('hooks merge with existing hooks on the same events and uninstall restores them', () => {
  const settings = {
    permissions: { allow: ['Bash(ls)'] },
    hooks: {
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo mine' }] }],
      Stop: [{ hooks: [{ type: 'command', command: './lint.sh' }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './guard.sh' }] }],
    },
  };
  const agHooks = {
    'my-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] },
    'my-start': { SessionStart: [{ type: 'command', command: './hello.sh' }] },
  };
  const dir = tempRepo({
    'AGENTS.md': '# Agents\n\nUse tabs.\n',
    '.claude/settings.json': settings,
    '.agents/hooks.json': agHooks,
  });
  assert.equal(run(dir, ['install']).code, 0);
  run(dir, ['install']);

  const claude = readJson(dir, '.claude/settings.json');
  assert.deepEqual(claude.permissions, settings.permissions);
  assert.deepEqual(claude.hooks.PreToolUse, settings.hooks.PreToolUse);
  assert.deepEqual(claude.hooks.SessionStart[0], settings.hooks.SessionStart[0], 'user hook kept first');
  assert.deepEqual(claude.hooks.Stop[0], settings.hooks.Stop[0]);
  for (const event of ['SessionStart', 'Stop', 'SessionEnd']) {
    const ours = claude.hooks[event].flatMap((g) => g.hooks).filter((h) => h.command.includes('agent-memory hook claude'));
    assert.equal(ours.length, 1, `${event} installed once`);
  }

  const ag = readJson(dir, '.agents/hooks.json');
  assert.deepEqual(ag['my-linter'], agHooks['my-linter']);
  assert.deepEqual(ag['my-start'], agHooks['my-start']);
  assert.deepEqual(Object.keys(ag['shared-agent-memory']), ['SessionStart', 'Stop']);
  assert.match(ag['shared-agent-memory'].Stop[0].command, /\|\| echo '\{"decision":"stop"\}'$/);

  const agents = read(dir, 'AGENTS.md');
  assert.match(agents, /^# Agents\n\nUse tabs\.\n\n<!-- shared-agent-memory:start -->/);
  assert.equal(agents.split('shared-agent-memory:start').length, 2, 'block appears once');

  assert.equal(run(dir, ['uninstall']).code, 0);
  assert.equal(read(dir, 'AGENTS.md'), '# Agents\n\nUse tabs.\n');
  assert.deepEqual(readJson(dir, '.claude/settings.json'), settings);
  assert.deepEqual(readJson(dir, '.agents/hooks.json'), agHooks);
  assert.ok(!fs.existsSync(path.join(dir, 'CLAUDE.md')), 'CLAUDE.md we created is removed');
  assert.ok(!fs.existsSync(path.join(dir, '.claude/commands')));
  assert.ok(fs.existsSync(path.join(dir, 'docs/memory/handoff.md')), 'memory is kept');
});

test('install upgrades hooks written by an older version', () => {
  const dir = tempRepo({
    '.claude/settings.json': {
      hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'command -v agent-memory >/dev/null 2>&1 && agent-memory hook claude || true' }] }] },
    },
  });
  run(dir, ['install']);
  const groups = readJson(dir, '.claude/settings.json').hooks.SessionStart;
  assert.equal(groups.length, 1);
  assert.match(groups[0].hooks[0].command, /hook claude session-start/);
});

test('invalid hook files are reported, not overwritten', () => {
  const dir = tempRepo({ '.claude/settings.json': '{ not json' });
  const r = run(dir, ['install']);
  assert.equal(r.code, 1);
  assert.match(r.err, /cannot parse .*settings\.json/);
  assert.equal(read(dir, '.claude/settings.json'), '{ not json');
});

test('CLAUDE.md importing @AGENTS.md does not get a duplicate block', () => {
  const dir = tempRepo({ 'CLAUDE.md': '@AGENTS.md\n' });
  run(dir, ['install']);
  assert.equal(read(dir, 'CLAUDE.md'), '@AGENTS.md\n');
  assert.match(run(dir, ['doctor']).out, /✓ CLAUDE\.md has the memory protocol/);
});

test('user-owned command files are not overwritten', () => {
  const dir = tempRepo({ '.claude/commands/memory-save.md': 'mine\n' });
  const r = run(dir, ['install']);
  assert.match(r.out, /skipped\s+\.claude\/commands\/memory-save\.md/);
  assert.equal(read(dir, '.claude/commands/memory-save.md'), 'mine\n');
});

// --- Config -----------------------------------------------------------------------------

test('config is validated with clear errors and unknown keys are warnings', () => {
  const dir = tempRepo({ '.agent-memory.json': { context: { maxChars: -1 }, session: { onStop: 'nag' }, extra: 1 } });
  const r = run(dir, ['read']);
  assert.equal(r.code, 1);
  assert.match(r.err, /"context\.maxChars" must be a positive integer/);
  assert.match(r.err, /"session\.onStop" must be "remind", "off", or an object/);

  write(dir, { '.agent-memory.json': { extra: 1, tests: { command: 'true' } } });
  const ok = run(dir, ['config']);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /warning: unknown key "extra"/);
  assert.equal(JSON.parse(run(dir, ['config', '--json']).out).context.maxChars, 8000, 'defaults fill gaps');
});

test('custom --dir is remembered and found from subdirectories', () => {
  const dir = tempRepo();
  run(dir, ['install', '--dir', '.memory', '--memory-only']);
  assert.equal(readJson(dir, '.agent-memory.json').dir, '.memory');
  fs.mkdirSync(path.join(dir, 'pkg/sub'), { recursive: true });
  const r = run(path.join(dir, 'pkg/sub'), ['save', 'decision', 'Nested', '--body', 'ok']);
  assert.equal(r.code, 0, r.err);
  assert.match(read(dir, '.memory/decisions.md'), /Nested/);
});

test('context.sections and context.files control what is read', () => {
  const dir = tempRepo({ 'docs/arch.md': '# Architecture\nHexagonal.\n', '.env': 'SECRET=1\n' });
  run(dir, ['install', '--memory-only']);
  const config = readJson(dir, '.agent-memory.json');
  config.context.sections = ['files', 'handoff'];
  config.context.files = ['docs/arch.md', '.env', '../outside.md'];
  write(dir, { '.agent-memory.json': config });
  const r = run(dir, ['read']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /## Project files\n### docs\/arch\.md\n# Architecture\nHexagonal\./);
  assert.doesNotMatch(r.out, /SECRET|\.env|outside|## Project\n|Recent decisions/);
  assert.ok(r.out.indexOf('Project files') < r.out.indexOf('Latest handoff'), 'sections keep configured order');
});

// --- Saving -----------------------------------------------------------------------------

test('save appends entries, rejects duplicates and secrets', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  const ok = run(dir, ['save', 'decision', 'Use pnpm', '--body', 'Faster installs.', '--tags', 'Tooling, deps', '--agent', 'claude']);
  assert.equal(ok.code, 0, ok.err);
  assert.match(read(dir, 'docs/memory/decisions.md'), /## \d{4}-\d{2}-\d{2} · Use pnpm\n> agent: claude · tags: tooling, deps\n\nFaster installs\.\n$/);

  const dup = run(dir, ['save', 'decision', 'use PNPM!', '--body', 'again']);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /already exists/);
  assert.equal(run(dir, ['save', 'decision', 'use PNPM!', '--force']).code, 0);

  const leak = run(dir, ['save', 'learning', 'Token', '--body', 'token: ghp_abcdefghijklmnopqrstuvwxyz0123456789']);
  assert.equal(leak.code, 1);
  assert.match(leak.err, /GitHub token/);
  assert.doesNotMatch(read(dir, 'docs/memory/learnings.md'), /ghp_/);

  assert.equal(run(dir, ['save', 'learning', 'Env', '--body', 'API_KEY=process.env.API_KEY at boot']).code, 0);

  const stdin = run(dir, ['save', 'learning', 'From stdin', '--body', '-'], 'multi\nline\n');
  assert.equal(stdin.code, 0, stdin.err);
  assert.match(read(dir, 'docs/memory/learnings.md'), /From stdin\n> agent: unknown\n\nmulti\nline\n$/);
});

test('custom sensitive patterns are refused and allow-listed literals pass', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  const config = readJson(dir, '.agent-memory.json');
  config.sensitive.patterns = ['\\bCUST-\\d{6}\\b'];
  config.sensitive.allow = ['sk-test-0000000000000000000000'];
  write(dir, { '.agent-memory.json': config });

  const refused = run(dir, ['save', 'learning', 'Customer bug', '--body', 'Reported by CUST-123456']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /custom pattern #1/);
  const allowed = run(dir, ['save', 'learning', 'Fixture key', '--body', 'Tests use sk-test-0000000000000000000000']);
  assert.equal(allowed.code, 0, allowed.err);
});

test('commands outside an initialized repo fail clearly', () => {
  const dir = tempRepo();
  const r = run(dir, ['save', 'decision', 'X']);
  assert.equal(r.code, 1);
  assert.match(r.err, /agent-memory install/);
});

// --- Handoffs ---------------------------------------------------------------------------

test('handoff is newest first, includes git state, and rotates to the archive', () => {
  const dir = tempRepo({ 'src/app.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  for (let i = 1; i <= 12; i++) {
    const r = run(dir, ['handoff', '--agent', 'antigravity', '--summary', `Session ${i}`, '--done', 'a', '--next', `step ${i}`]);
    assert.equal(r.code, 0, r.err);
  }
  const handoff = read(dir, 'docs/memory/handoff.md');
  const headings = [...handoff.matchAll(/^## .* · (Session \d+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, ['Session 12', 'Session 11', 'Session 10', 'Session 9', 'Session 8', 'Session 7', 'Session 6', 'Session 5', 'Session 4', 'Session 3']);
  assert.match(handoff, /> agent: antigravity · branch: \S+/);
  assert.match(handoff, /^- `\?\? src\/`$/m);
  assert.doesNotMatch(handoff, /docs\/memory|`\?\? docs\/`/);

  const archive = read(dir, 'docs/memory/archive/handoffs.md');
  assert.deepEqual([...archive.matchAll(/(Session \d+)$/gm)].map((m) => m[1]), ['Session 2', 'Session 1']);

  const latest = run(dir, ['read', 'handoff']);
  assert.match(latest.out, /Session 12/);
  assert.doesNotMatch(latest.out, /Session 11/);
});

test('handoff --session replaces that session entry; sensitive paths are hidden', () => {
  const dir = tempRepo({ 'src/a.js': '1\n', '.env.local': 'X=1\n', 'secrets/prod.json': '{}' });
  run(dir, ['install', '--memory-only']);
  run(dir, ['handoff', '--summary', 'Other session', '--session', 'other-1']);
  run(dir, ['handoff', '--summary', 'First draft', '--session', 'abc12345-xyz']);
  const r = run(dir, ['handoff', '--summary', 'Final', '--session', 'abc12345-xyz']);
  assert.match(r.out, /Handoff updated/);
  const handoff = read(dir, 'docs/memory/handoff.md');
  assert.deepEqual([...handoff.matchAll(/^## .* · (.+)$/gm)].map((m) => m[1]), ['Final', 'Other session']);
  assert.match(handoff, /session: abc12345/);
  assert.match(handoff, /`\?\? src\/`/);
  assert.doesNotMatch(handoff, /\.env\.local|secrets\//);
  assert.match(handoff, /2 sensitive path\(s\) hidden/);
});

// --- Reading and searching --------------------------------------------------------------

test('read builds a budgeted context and hides empty project sections', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  write(dir, { 'docs/memory/project.md': '# Project\n\n## Overview\n<!-- hint -->\nA CLI.\n\n## Stack\n<!-- empty -->\n' });
  for (let i = 1; i <= 8; i++) run(dir, ['save', 'learning', `Gotcha ${i}`, '--body', 'x'.repeat(400)]);
  const r = run(dir, ['read', '--max-chars', '3000']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /### Overview\nA CLI\./);
  assert.doesNotMatch(r.out, /### Stack|hint/);
  assert.match(r.out, /Recent learnings \(5 of 8\)/);
  assert.match(r.out, /Gotcha 8/);
  assert.ok(r.out.length < 3600, `context is ${r.out.length} chars`);
});

test('search ranks by matched terms and matches word prefixes', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  run(dir, ['save', 'decision', 'Use pnpm workspaces', '--body', 'For the monorepo.']);
  run(dir, ['save', 'learning', 'CI cache for pnpm', '--body', 'Cache the pnpm store on CI.']);
  run(dir, ['save', 'learning', 'Decision log tooling', '--body', 'nothing relevant']);

  const { results } = JSON.parse(run(dir, ['search', 'pnpm', 'ci', '--json']).out);
  assert.deepEqual(results.map((x) => x.heading.split(' · ')[1]), ['CI cache for pnpm', 'Use pnpm workspaces']);
  assert.match(run(dir, ['search', 'workspace']).out, /Use pnpm workspaces/);
  assert.match(run(dir, ['search', 'nomatch']).out, /No matches/);
});

// --- Tests ------------------------------------------------------------------------------

test('test records pass/fail with redacted output in status.md and the next handoff', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  const fail = run(dir, ['test', `${JSON.stringify(process.execPath)} -e "console.log('token ghp_abcdefghijklmnopqrstuvwxyz0123456789'); process.exit(3)"`]);
  assert.equal(fail.code, 3);
  let status = read(dir, 'docs/memory/status.md');
  assert.match(status, /## Last test run\n> .* · ❌ failed \(exit 3\) · [\d.]+s · agent: unknown/);
  assert.match(status, /token \[REDACTED\]/);
  assert.doesNotMatch(status, /ghp_/);

  const config = readJson(dir, '.agent-memory.json');
  config.tests.command = 'echo all good';
  write(dir, { '.agent-memory.json': config });
  assert.equal(run(dir, ['test']).code, 0);
  status = read(dir, 'docs/memory/status.md');
  assert.match(status, /✅ passed/);
  assert.equal(status.split('## Last test run').length, 2, 'section replaced, not appended');

  run(dir, ['handoff', '--summary', 'With tests', '--skip-git']);
  assert.match(read(dir, 'docs/memory/handoff.md'), /\*\*Last test run\*\*\n- .*✅ passed.*`echo all good`/);
  assert.match(run(dir, ['read']).out, /\*\*Last test run\*\*\n- .*✅ passed/);
  assert.doesNotMatch(run(dir, ['read']).out, /### Last test run/, 'passed run already in the handoff is not repeated');

  // A newer run is not in the handoff yet, and a failed one keeps its output.
  config.tests.command = `${JSON.stringify(process.execPath)} -e "console.log('boom'); process.exit(1)"`;
  write(dir, { '.agent-memory.json': config });
  run(dir, ['test']);
  assert.match(run(dir, ['read']).out, /## Status\n### Last test run\n[\s\S]*boom/);
  run(dir, ['handoff', '--summary', 'Failing tests', '--skip-git']);
  assert.match(run(dir, ['read']).out, /### Last test run\n[\s\S]*boom/, 'failed output stays even when the handoff records the run');
});

// --- Session hooks ----------------------------------------------------------------------

test('session-start injects context in each agent format and never fails', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  run(dir, ['handoff', '--summary', 'Hook test', '--skip-git']);

  const claude = hook('claude', 'session-start', { cwd: dir, session_id: 's1', source: 'startup' });
  assert.equal(claude.code, 0);
  assert.match(claude.out, /^# Shared agent memory/);
  assert.match(claude.out, /Hook test/);
  assert.ok(claude.out.length < 10_000, 'under the Claude Code 10k hook output cap');

  const ag = hook('antigravity', 'session-start', { workspacePaths: [dir], conversationId: 'c1' });
  assert.equal(ag.code, 0);
  assert.match(JSON.parse(ag.out).injectSteps[0].systemMessage.systemMessage, /Hook test/);

  // v0.1 hook commands had no event argument.
  assert.match(run(os.tmpdir(), ['hook', 'claude'], JSON.stringify({ cwd: dir })).out, /Hook test/);

  const none = tempRepo();
  assert.deepEqual(hook('claude', 'session-start', { cwd: none }), { code: 0, out: '', err: '' });
  assert.equal(run(os.tmpdir(), ['hook', 'antigravity', 'session-start'], 'not json').out.trim(), '{}');
  assert.deepEqual(JSON.parse(run(os.tmpdir(), ['hook', 'antigravity', 'stop'], 'not json').out), { decision: 'stop' });
});

test('claude stop hook reminds once per change and stays quiet otherwise', () => {
  const dir = tempRepo({ 'src/a.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  const config = readJson(dir, '.agent-memory.json');
  config.session.remindIntervalMinutes = 0;
  write(dir, { '.agent-memory.json': config });
  commitAll(dir);
  const p = { cwd: dir, session_id: 'sess-1' };

  hook('claude', 'session-start', p);
  assert.equal(hook('claude', 'stop', p).out, '', 'no changes yet: allow stop');

  write(dir, { 'src/a.js': '2\n' });
  const reminder = JSON.parse(hook('claude', 'stop', p).out);
  assert.equal(reminder.decision, undefined, 'feedback, not a blocking error');
  assert.equal(reminder.hookSpecificOutput.hookEventName, 'Stop');
  assert.match(reminder.hookSpecificOutput.additionalContext, /agent-memory handoff --session sess-1 --agent claude/);

  assert.equal(hook('claude', 'stop', p).out, '', 'same state: not asked twice');
  assert.equal(hook('claude', 'stop', { ...p, stop_hook_active: true }).out, '');

  write(dir, { 'src/a.js': '3\n' });
  assert.equal(run(dir, ['handoff', '--summary', 'Did it', '--session', 'sess-1']).code, 0);
  assert.equal(hook('claude', 'stop', p).out, '', 'handoff covers the current state');

  write(dir, { 'src/a.js': '4\n' });
  assert.match(JSON.parse(hook('claude', 'stop', p).out).hookSpecificOutput.additionalContext, /Files changed since the last shared-memory handoff/, 'new changes after the handoff');

  config.session.onStop = 'off';
  write(dir, { '.agent-memory.json': config });
  write(dir, { 'src/a.js': '5\n' });
  assert.equal(hook('claude', 'stop', p).out, '', 'onStop: off');
});

test('stop reminders are rate limited', () => {
  const dir = tempRepo({ 'src/a.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  const p = { cwd: dir, session_id: 'sess-2' };
  hook('claude', 'session-start', p);
  write(dir, { 'src/a.js': '2\n' });
  assert.match(JSON.parse(hook('claude', 'stop', p).out).hookSpecificOutput.additionalContext, /Files changed since the last shared-memory handoff/);
  write(dir, { 'src/a.js': '3\n' });
  assert.equal(hook('claude', 'stop', p).out, '', 'within remindIntervalMinutes');
});

test('antigravity stop hook uses decision continue/stop and refreshes status', () => {
  const dir = tempRepo({ 'src/a.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  const p = { workspacePaths: [dir], conversationId: 'conv-1' };
  hook('antigravity', 'session-start', p);
  write(dir, { 'src/a.js': '2\n' });

  assert.deepEqual(JSON.parse(hook('antigravity', 'stop', { ...p, fullyIdle: false }).out), { decision: 'stop' }, 'not idle');
  const cont = JSON.parse(hook('antigravity', 'stop', { ...p, fullyIdle: true }).out);
  assert.equal(cont.decision, 'continue');
  assert.match(cont.reason, /--session conv-1 --agent antigravity/);

  assert.deepEqual(JSON.parse(hook('antigravity', 'stop', { ...p, fullyIdle: true }).out), { decision: 'stop' });
  assert.match(read(dir, 'docs/memory/status.md'), /## Last session\n> agent: antigravity · ended: .* · handoff: no · session: conv-1/);
});

test('claude session-end records status and warns the next session about a missing handoff', () => {
  const dir = tempRepo({ 'src/a.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  const p = { cwd: dir, session_id: 'sess-3' };
  hook('claude', 'session-start', p);
  write(dir, { 'src/a.js': '2\n' });
  assert.equal(hook('claude', 'session-end', { ...p, reason: 'prompt_input_exit' }).code, 0);

  const status = read(dir, 'docs/memory/status.md');
  assert.match(status, /> agent: claude · ended: .* · handoff: no · session: sess-3 · reason: prompt_input_exit/);
  assert.match(status, /^- ` M src\/a\.js`$/m);
  const next = hook('claude', 'session-start', { cwd: dir, session_id: 'sess-4' });
  assert.match(next.out, /## Status\n⚠ The previous session ended \*\*without a handoff\*\*/);

  run(dir, ['handoff', '--summary', 'Wrapped up', '--session', 'sess-4']);
  hook('claude', 'session-end', { cwd: dir, session_id: 'sess-4', reason: 'other' });
  assert.match(read(dir, 'docs/memory/status.md'), /handoff: yes/);
  assert.doesNotMatch(hook('claude', 'session-start', { cwd: dir, session_id: 'sess-5' }).out, /without a handoff/);
});

test('doctor reports every hook event', () => {
  const dir = tempRepo();
  run(dir, ['install']);
  const r = run(dir, ['doctor']);
  for (const label of ['SessionStart', 'Stop', 'SessionEnd']) assert.match(r.out, new RegExp(`✓ \\.claude/settings\\.json ${label} hook`));
  for (const label of ['SessionStart', 'Stop']) assert.match(r.out, new RegExp(`✓ \\.agents/hooks\\.json ${label} hook`));

  const settings = readJson(dir, '.claude/settings.json');
  delete settings.hooks.Stop;
  write(dir, { '.claude/settings.json': settings });
  assert.match(run(dir, ['doctor']).out, /✗ \.claude\/settings\.json Stop hook/);
});

// --- Codex ------------------------------------------------------------------------------

const ourCodexHooks = (file) =>
  Object.fromEntries(
    Object.entries(file.hooks).map(([event, groups]) => [
      event,
      groups.flatMap((g) => g.hooks).filter((h) => h.command.includes('agent-memory hook codex')),
    ]),
  );

test('codex: hooks and memories setting merge with the user files and uninstall restores them', () => {
  const userHooks = {
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: './lint.sh', timeout: 30 }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './guard.sh' }] }],
    },
  };
  const userConfig = 'model = "gpt-6"\n\n[features]\nhooks = true\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n';
  const dir = tempRepo({ '.codex/hooks.json': userHooks, '.codex/config.toml': userConfig });
  assert.equal(run(dir, ['install', '--agents', 'codex']).code, 0);
  run(dir, ['install', '--agents', 'codex']);

  const hooks = readJson(dir, '.codex/hooks.json');
  assert.deepEqual(hooks.hooks.Stop[0], userHooks.hooks.Stop[0], 'user hook kept first');
  assert.deepEqual(hooks.hooks.PreToolUse, userHooks.hooks.PreToolUse);
  const ours = ourCodexHooks(hooks);
  for (const event of ['SessionStart', 'Stop', 'SessionEnd']) assert.equal(ours[event].length, 1, `${event} installed once`);
  assert.equal(ours.SessionStart[0].additionalContextLimit, 0, 'context stays inline');
  assert.match(ours.Stop[0].command, /agent-memory hook codex stop \|\| true$/);

  assert.equal(
    read(dir, '.codex/config.toml'),
    'model = "gpt-6"\n\n[features]\nmemories = false # managed by agent-memory\nhooks = true\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n',
  );
  assert.match(read(dir, 'AGENTS.md'), /shared-agent-memory:start/);
  assert.match(run(dir, ['install', '--agents', 'codex']).out, /trust the project and review its hooks/);

  assert.equal(run(dir, ['uninstall', '--agents', 'codex']).code, 0);
  assert.deepEqual(readJson(dir, '.codex/hooks.json'), userHooks);
  assert.equal(read(dir, '.codex/config.toml'), userConfig);
  assert.ok(!fs.existsSync(path.join(dir, 'AGENTS.md')), 'AGENTS.md we created is removed');
});

test('codex: files created by install are removed again, and explicit memories settings are kept', () => {
  const dir = tempRepo();
  run(dir, ['install', '--agents', 'codex']);
  assert.equal(read(dir, '.codex/config.toml'), '[features] # managed by agent-memory\nmemories = false # managed by agent-memory\n');
  run(dir, ['uninstall']);
  assert.ok(!fs.existsSync(path.join(dir, '.codex')), '.codex/ we created is removed');

  // Top-level dotted keys: a [features] table would redefine `features`.
  const dotted = tempRepo({ '.codex/config.toml': 'features.hooks = true\n\n[tui]\ntheme = "dark"\n' });
  run(dotted, ['install', '--agents', 'codex']);
  assert.equal(read(dotted, '.codex/config.toml'), 'features.hooks = true\n\nfeatures.memories = false # managed by agent-memory\n[tui]\ntheme = "dark"\n');
  run(dotted, ['uninstall', '--agents', 'codex']);
  assert.equal(read(dotted, '.codex/config.toml'), 'features.hooks = true\n\n[tui]\ntheme = "dark"\n');

  const mine = tempRepo({ '.codex/config.toml': '[features]\nmemories = true\n' });
  const r = run(mine, ['install', '--agents', 'codex']);
  assert.match(r.out, /memories = true set by you; left as is/);
  assert.equal(read(mine, '.codex/config.toml'), '[features]\nmemories = true\n');
  assert.match(run(mine, ['doctor']).out, /✗ Codex memories off/);

  const off = tempRepo();
  run(off, ['install', '--memory-only']);
  const config = readJson(off, '.agent-memory.json');
  config.codex = { disableMemories: false };
  write(off, { '.agent-memory.json': config });
  run(off, ['install', '--agents', 'codex']);
  assert.ok(!fs.existsSync(path.join(off, '.codex/config.toml')), 'codex.disableMemories: false');
});

test('codex: uninstalling Antigravity keeps the AGENTS.md protocol Codex still reads', () => {
  const dir = tempRepo();
  run(dir, ['install']);
  assert.match(read(dir, 'CLAUDE.md'), /@AGENTS\.md/);
  run(dir, ['uninstall', '--agents', 'antigravity']);
  assert.match(read(dir, 'AGENTS.md'), /shared-agent-memory:start/);
  assert.match(read(dir, 'CLAUDE.md'), /@AGENTS\.md/, 'CLAUDE.md keeps importing it');
  assert.ok(!fs.existsSync(path.join(dir, '.agents/hooks.json')));
});

test('codex: session-start, stop and session-end hooks', () => {
  const dir = tempRepo({ 'src/a.js': '1\n', 'CLAUDE.md': '# CLAUDE.md\n\nAlways run the linter before committing.\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  run(dir, ['handoff', '--summary', 'Codex hook test', '--skip-git']);
  const p = { cwd: dir, session_id: 'cx-1', hook_event_name: 'SessionStart', source: 'startup', model: 'm', permission_mode: 'default', transcript_path: null };

  const start = JSON.parse(hook('codex', 'session-start', p).out);
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /Codex hook test/);
  assert.match(start.hookSpecificOutput.additionalContext, /Always run the linter/, 'CLAUDE.md reaches Codex');

  const stop = { ...p, hook_event_name: 'Stop', turn_id: 't1', stop_hook_active: false, last_assistant_message: 'done' };
  assert.equal(hook('codex', 'stop', stop).out, '', 'no changes yet');
  write(dir, { 'src/a.js': '2\n' });
  const reminder = JSON.parse(hook('codex', 'stop', stop).out);
  assert.deepEqual(Object.keys(reminder).sort(), ['decision', 'reason'], 'only keys the Codex Stop schema allows');
  assert.equal(reminder.decision, 'block');
  assert.match(reminder.reason, /--session cx-1 --agent codex/);
  write(dir, { 'src/a.js': '3\n' });
  assert.equal(hook('codex', 'stop', { ...stop, stop_hook_active: true }).out, '', 'loop-safe');

  assert.equal(hook('codex', 'session-end', { cwd: dir, session_id: 'cx-1', hook_event_name: 'SessionEnd', reason: 'other', transcript_path: null }).code, 0);
  const status = read(dir, 'docs/memory/status.md');
  assert.match(status, /> agent: codex · ended: .* · handoff: no · session: cx-1\n/);
  assert.doesNotMatch(status, /reason: other/);

  assert.equal(run(os.tmpdir(), ['hook', 'codex', 'stop'], 'not json').out, '');
});

test('codex: the agent name is detected inside Codex, even when started from Claude Code', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  const r = run(dir, ['save', 'learning', 'Detected agent', '--body', 'x'], undefined, { CODEX_THREAD_ID: 'th-1', CLAUDECODE: '1' });
  assert.equal(r.code, 0, r.err);
  assert.match(read(dir, 'docs/memory/learnings.md'), /> agent: codex/);
  run(dir, ['save', 'learning', 'Sandboxed', '--body', 'x'], undefined, { CODEX_SANDBOX: 'seatbelt' });
  assert.equal(read(dir, 'docs/memory/learnings.md').match(/> agent: codex/g).length, 2);
});

test('install and doctor point out an agent CLI that is installed but not set up here', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bin-'));
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
  const withCodex = { PATH: `${bin}:/usr/bin:/bin` };
  const withoutAgents = { PATH: '/usr/bin:/bin' };
  const dir = tempRepo();
  run(dir, ['install', '--agents', 'claude,antigravity']);

  const hint = /`codex` is installed but not set up here; to add: agent-memory install --agents claude,antigravity,codex/;
  assert.match(run(dir, ['install'], undefined, withCodex).out, hint);
  assert.match(run(dir, ['doctor'], undefined, withCodex).out, new RegExp(`! ${hint.source}`));
  assert.doesNotMatch(run(dir, ['install', '--agents', 'claude'], undefined, withCodex).out, /not set up here/, 'an explicit choice is not questioned');
  run(dir, ['install', '--agents', 'claude,antigravity']);
  assert.doesNotMatch(run(dir, ['doctor'], undefined, withoutAgents).out, /not set up here/, 'nothing to add when codex is not installed');
});

test('doctor reports the Codex hooks', () => {
  const dir = tempRepo();
  run(dir, ['install']);
  const r = run(dir, ['doctor']);
  assert.equal(r.code, 0, r.out);
  for (const label of ['SessionStart', 'Stop', 'SessionEnd']) assert.match(r.out, new RegExp(`✓ \\.codex/hooks\\.json ${label} hook`));
  assert.match(r.out, /✓ Codex memories off/);
  write(dir, { '.codex/hooks.json': '{ nope' });
  assert.match(run(dir, ['doctor']).out, /✗ \.codex\/hooks\.json is valid JSON/);
});

// --- Token budget -----------------------------------------------------------------------

test('context never exceeds context.maxChars', () => {
  const dir = tempRepo({ 'CLAUDE.md': `# CLAUDE.md\n\n## Notes\n${'Long instruction line about the renderer. '.repeat(120)}\n` });
  run(dir, ['install', '--memory-only']);
  for (let i = 1; i <= 12; i++) {
    run(dir, ['save', 'decision', `Decision ${i}`, '--body', 'why '.repeat(300)]);
    run(dir, ['save', 'learning', `Learning ${i}`, '--body', 'detail '.repeat(300)]);
  }
  run(dir, ['handoff', '--summary', 'Big handoff', '--notes', 'note '.repeat(800), '--skip-git']);
  for (const max of [600, 1500, 3000, 8000]) {
    const r = run(dir, ['read', '--max-chars', String(max)]);
    assert.ok(r.out.length <= max, `read --max-chars ${max} gave ${r.out.length}`);
    assert.match(r.out, /^# Shared agent memory/);
  }
  const ag = run(os.tmpdir(), ['hook', 'antigravity', 'session-start'], JSON.stringify({ workspacePaths: [dir] }));
  const context = JSON.parse(ag.out).injectSteps[0].systemMessage.systemMessage;
  assert.ok(context.length <= 8000, `antigravity context is ${context.length}`);
  assert.match(context, /Project instructions from CLAUDE\.md/);
  assert.match(run(dir, ['read', '--max-chars', '600']).out, /more in docs\/memory\/ — run `agent-memory read`/);
});

test('a resumed session gets the context again only when the memory changed', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  run(dir, ['handoff', '--summary', 'First handoff', '--skip-git']);
  const start = (source) => hook('claude', 'session-start', { cwd: dir, session_id: 'resume-1', source });

  assert.match(start('startup').out, /First handoff/);
  assert.equal(start('resume').out, '', 'unchanged memory: nothing injected twice');
  assert.match(start('compact').out, /First handoff/, 'compaction drops the context, so it is injected again');

  run(dir, ['handoff', '--summary', 'Handoff from the other agent', '--agent', 'antigravity', '--skip-git']);
  assert.match(start('resume').out, /Handoff from the other agent/, 'changed memory is injected on resume');

  hook('claude', 'session-end', { cwd: dir, session_id: 'resume-1', reason: 'prompt_input_exit' });
  assert.equal(start('resume').out, '', 'still known after the session ended');
});

test('the stop reminder is short and only mentions tests when a test command is set', () => {
  const dir = tempRepo({ 'src/a.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  const p = { cwd: dir, session_id: 'short-1' };
  hook('claude', 'session-start', p);
  write(dir, { 'src/a.js': '2\n' });
  const reminder = JSON.parse(hook('claude', 'stop', p).out).hookSpecificOutput.additionalContext;
  assert.ok(reminder.length < 600, `reminder is ${reminder.length} chars`);
  assert.match(reminder, /agent-memory handoff --session short-1 --agent claude/);
  assert.doesNotMatch(reminder, /agent-memory test/);

  const config = readJson(dir, '.agent-memory.json');
  config.tests.command = 'npm test';
  config.session.remindIntervalMinutes = 0;
  write(dir, { '.agent-memory.json': config });
  write(dir, { 'src/a.js': '3\n' });
  assert.match(JSON.parse(hook('claude', 'stop', p).out).hookSpecificOutput.additionalContext, /agent-memory test --agent claude.*`npm test`/);
});

test('session.onStop can turn the reminder off for one agent only', () => {
  const dir = tempRepo({ 'src/a.js': '1\n' });
  run(dir, ['install', '--memory-only']);
  commitAll(dir);
  const config = readJson(dir, '.agent-memory.json');
  config.session.onStop = { claude: 'remind', antigravity: 'off' };
  write(dir, { '.agent-memory.json': config });
  commitAll(dir);
  const ag = { workspacePaths: [dir], conversationId: 'per-agent-ag' };
  const cl = { cwd: dir, session_id: 'per-agent-cl' };
  hook('antigravity', 'session-start', ag);
  hook('claude', 'session-start', cl);
  write(dir, { 'src/a.js': '2\n' });

  assert.deepEqual(JSON.parse(hook('antigravity', 'stop', { ...ag, fullyIdle: true }).out), { decision: 'stop' });
  assert.match(read(dir, 'docs/memory/status.md'), /agent: antigravity · .*handoff: no/, 'status is still recorded');
  assert.match(JSON.parse(hook('claude', 'stop', cl).out).hookSpecificOutput.additionalContext, /--agent claude/);
  assert.match(run(dir, ['doctor']).out, /stop reminder: claude remind, antigravity off/);

  // Agents left out of the object keep the default.
  config.session.onStop = { antigravity: 'off' };
  write(dir, { '.agent-memory.json': config });
  assert.equal(run(dir, ['config']).code, 0);

  config.session.onStop = { gpt: 'off' };
  write(dir, { '.agent-memory.json': config });
  const bad = run(dir, ['read']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /"session\.onStop" must be "remind", "off", or an object mapping claude\/antigravity\/codex/);
});

// --- Issue #1: headings inside a body -------------------------------------------------------

test('a "## " heading in a saved body stays inside its entry (issue #1)', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  const r = run(dir, ['save', 'decision', 'Use pnpm', '--body', '-'], 'Use pnpm.\n\n## Why\nFaster installs.\n\n# Notes\nNone.\n');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Saved to docs\/memory\/decisions\.md:\d+  ## \d{4}-\d{2}-\d{2} · Use pnpm$/m, 'reports the saved entry');
  const decisions = read(dir, 'docs/memory/decisions.md');
  assert.equal((decisions.match(/^## /gm) ?? []).length, 1);
  assert.match(decisions, /^### Why$/m);
  assert.match(decisions, /^### Notes$/m);
  assert.match(run(dir, ['read']).out, /Recent decisions \(1 of 1\)/);
  assert.equal(run(dir, ['save', 'decision', 'Why', '--body', 'x']).code, 0, 'no false duplicate');
  assert.doesNotMatch(run(dir, ['doctor']).out, /without a date/);
});

test('an unclosed code fence in a body does not hide later entries', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  run(dir, ['save', 'learning', 'Fenced', '--body', '-'], '```sh\nmake build\n## not a heading\n');
  run(dir, ['save', 'learning', 'After the fence', '--body', 'still visible']);
  const { results } = JSON.parse(run(dir, ['search', 'visible', '--json']).out);
  assert.equal(results.length, 1);
  assert.match(read(dir, 'docs/memory/learnings.md'), /## not a heading\n```\n/, 'fence closed, its content untouched');
});

test('replacing a session handoff whose notes had a heading leaves no orphan (issue #1)', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  run(dir, ['handoff', '--summary', 'Draft', '--session', 's1', '--notes', '-', '--skip-git'], 'Context.\n\n## Details\nStep A.\n');
  run(dir, ['handoff', '--summary', 'Final', '--session', 's1', '--skip-git']);
  const handoff = read(dir, 'docs/memory/handoff.md');
  assert.deepEqual(handoff.match(/^## .*$/gm), [handoff.match(/^## .* · Final$/m)[0]]);
  assert.doesNotMatch(handoff, /Details|Step A/);
});

test('doctor flags sections without a date left by older versions', () => {
  const dir = tempRepo();
  run(dir, ['install', '--memory-only']);
  write(dir, { 'docs/memory/decisions.md': '# Decisions\n\n## 2026-11-01 · Use pnpm\n\nUse pnpm.\n\n## Why\nFaster.\n' });
  assert.match(run(dir, ['doctor']).out, /! decisions\.md: 1 section\(s\) without a date \(line 7\)/);
});

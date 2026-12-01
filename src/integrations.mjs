import path from 'node:path';
import { AGENTS } from './config.mjs';
import { exists, pruneEmptyDirs, readText, removeFile, writeIfChanged } from './fsutil.mjs';
import { BLOCK_START, hasBlock, removeBlock, stripComments, upsertBlock } from './markdown.mjs';
import {
  CLAUDE_IMPORT_BLOCK,
  MANAGED_MARKER,
  antigravityHandoffWorkflow,
  antigravitySaveWorkflow,
  claudeHandoffCommand,
  claudeSaveCommand,
  hookCommand,
  protocolBlock,
} from './templates.mjs';

const HOOK_KEY = 'shared-agent-memory';
const HOOK_SIGNATURE = 'agent-memory hook';

// Hook events installed per agent. Claude Code: project-level hooks in .claude/settings.json.
// Antigravity (IDE and CLI): workspace hooks in .agents/hooks.json. Codex: project hooks in
// .codex/hooks.json, which use Claude Code's format.
export const CLAUDE_HOOKS = [
  { event: 'SessionStart', matcher: 'startup|resume|clear|compact', arg: 'session-start', timeout: 15 },
  { event: 'Stop', arg: 'stop', timeout: 15 },
  // SessionEnd hooks share a short default budget; an explicit timeout raises it.
  { event: 'SessionEnd', arg: 'session-end', timeout: 10 },
];
export const ANTIGRAVITY_HOOKS = [
  { event: 'SessionStart', arg: 'session-start', timeout: 15 },
  { event: 'Stop', arg: 'stop', timeout: 15 },
];
// Codex moves an additionalContext over about 2,500 tokens to a file and shows a preview;
// `additionalContextLimit: 0` keeps the context (already capped by context.maxChars) inline.
export const CODEX_HOOKS = [
  { event: 'SessionStart', arg: 'session-start', timeout: 15, extra: { additionalContextLimit: 0 } },
  { event: 'Stop', arg: 'stop', timeout: 15 },
  // Codex caps SessionEnd hooks at 3 seconds and warns about a higher value.
  { event: 'SessionEnd', arg: 'session-end', timeout: 3 },
];

// Agents that read the protocol from AGENTS.md.
const AGENTS_MD_READERS = ['antigravity', 'codex'];

export function resolveAgents(list) {
  if (!list) return null;
  const agents = list.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  for (const a of agents) {
    if (!AGENTS.includes(a)) throw new Error(`unknown agent "${a}" (use: ${AGENTS.join(', ')})`);
  }
  return agents;
}

// Antigravity reads `.agents/` (current) and `.agent/` (legacy). Follow whatever the repo uses.
function antigravityDir(root) {
  return exists(path.join(root, '.agent')) && !exists(path.join(root, '.agents')) ? '.agent' : '.agents';
}

function paths(root) {
  return {
    agentsMd: path.join(root, 'AGENTS.md'),
    claudeMd: path.join(root, 'CLAUDE.md'),
    claudeSettings: path.join(root, '.claude', 'settings.json'),
    claudeCommandsDir: path.join(root, '.claude', 'commands'),
    claudeCommands: {
      'memory-handoff.md': claudeHandoffCommand,
      'memory-save.md': claudeSaveCommand,
    },
    antigravityHooks: path.join(root, '.agents', 'hooks.json'),
    antigravityWorkflowsDir: path.join(root, antigravityDir(root), 'workflows'),
    antigravityWorkflows: {
      'memory-handoff.md': antigravityHandoffWorkflow,
      'memory-save.md': antigravitySaveWorkflow,
    },
    codexHooks: path.join(root, '.codex', 'hooks.json'),
    codexConfig: path.join(root, '.codex', 'config.toml'),
  };
}

function readJson(file) {
  const text = readText(file, null);
  if (text === null || !text.trim()) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse ${file}: ${err.message} — fix it by hand, then re-run`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file} must contain a JSON object — fix it by hand, then re-run`);
  }
  return value;
}

const writeJson = (file, obj) => writeIfChanged(file, `${JSON.stringify(obj, null, 2)}\n`);

// CLAUDE.md that already imports AGENTS.md gets the protocol through the import.
function importsAgentsMd(text) {
  return /^\s*@(\.\/)?AGENTS\.md\s*$/m.test(stripComments(removeBlock(text)));
}

function writeManaged(file, text) {
  const current = readText(file, null);
  if (current !== null && !current.includes(MANAGED_MARKER)) {
    return { file, action: 'skipped', note: 'exists and is not managed by agent-memory' };
  }
  return { file, action: writeIfChanged(file, text) };
}

function removeManaged(file) {
  const text = readText(file, null);
  if (text === null || !text.includes(MANAGED_MARKER)) return [];
  removeFile(file);
  return [{ file, action: 'removed' }];
}

function upsertInstructions(file, block) {
  return { file, action: writeIfChanged(file, upsertBlock(readText(file), block)) };
}

function stripInstructions(file, text) {
  const cleaned = removeBlock(text);
  if (!cleaned.trim()) {
    removeFile(file);
    return { file, action: 'removed' };
  }
  return { file, action: writeIfChanged(file, cleaned) };
}

const isOurHook = (h) => typeof h?.command === 'string' && h.command.includes(HOOK_SIGNATURE);

// --- Claude Code ------------------------------------------------------------------------

// Remove our handlers from every event, leaving the user's hooks (and their order) intact.
// Claude Code's format, also used by Codex.
function withoutClaudeHooks(hooks = {}) {
  const out = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const kept = groups
      .map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurHook(h)) } : g))
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (kept.length) out[event] = kept;
  }
  return out;
}

// With AGENTS.md carrying the protocol, CLAUDE.md only needs to import it; otherwise it gets
// its own copy of the protocol.
function claudeBlock(project, agentsMdHasProtocol) {
  return agentsMdHasProtocol ? CLAUDE_IMPORT_BLOCK : protocolBlock(project.relDir);
}

function installClaude(project, p, agents) {
  const results = [];
  const claudeMd = readText(p.claudeMd);
  if (importsAgentsMd(claudeMd)) {
    const cleaned = removeBlock(claudeMd);
    results.push({
      file: p.claudeMd,
      action: cleaned === claudeMd ? 'unchanged' : writeIfChanged(p.claudeMd, cleaned),
      note: 'already imports @AGENTS.md',
    });
  } else {
    const viaAgents = agents.some((a) => AGENTS_MD_READERS.includes(a)) || hasBlock(readText(p.agentsMd));
    const result = upsertInstructions(p.claudeMd, claudeBlock(project, viaAgents));
    results.push(viaAgents ? { ...result, note: 'imports @AGENTS.md' } : result);
  }

  const settings = readJson(p.claudeSettings);
  const hooks = withoutClaudeHooks(settings.hooks);
  for (const h of CLAUDE_HOOKS) {
    const group = { hooks: [{ type: 'command', command: hookCommand('claude', h.arg), timeout: h.timeout }] };
    (hooks[h.event] ??= []).push(h.matcher ? { matcher: h.matcher, ...group } : group);
  }
  settings.hooks = hooks;
  // An explicit autoMemoryEnabled value is the user's choice and is left alone.
  const autoMemoryOff = project.config.claude.disableAutoMemory && !('autoMemoryEnabled' in settings);
  if (autoMemoryOff) settings.autoMemoryEnabled = false;
  const notes = [`hooks: ${CLAUDE_HOOKS.map((h) => h.event).join(', ')}`];
  if (settings.autoMemoryEnabled === false) notes.push('auto memory off');
  results.push({ file: p.claudeSettings, action: writeJson(p.claudeSettings, settings), note: notes.join('; ') });

  for (const [name, render] of Object.entries(p.claudeCommands)) {
    results.push(writeManaged(path.join(p.claudeCommandsDir, name), render(project.relDir)));
  }
  return results;
}

function uninstallClaude(project, p) {
  const results = [];
  const claudeMd = readText(p.claudeMd, null);
  if (claudeMd !== null && hasBlock(claudeMd)) results.push(stripInstructions(p.claudeMd, claudeMd));

  if (exists(p.claudeSettings)) {
    const settings = readJson(p.claudeSettings);
    const managesAutoMemory = project.config.claude.disableAutoMemory && settings.autoMemoryEnabled === false;
    if (settings.hooks || managesAutoMemory) {
      const hooks = withoutClaudeHooks(settings.hooks);
      if (Object.keys(hooks).length) settings.hooks = hooks;
      else delete settings.hooks;
      if (managesAutoMemory) delete settings.autoMemoryEnabled;
      if (!Object.keys(settings).length) {
        removeFile(p.claudeSettings);
        results.push({ file: p.claudeSettings, action: 'removed' });
      } else {
        results.push({ file: p.claudeSettings, action: writeJson(p.claudeSettings, settings) });
      }
    }
  }
  for (const name of Object.keys(p.claudeCommands)) {
    results.push(...removeManaged(path.join(p.claudeCommandsDir, name)));
  }
  pruneEmptyDirs(p.claudeCommandsDir, project.root);
  return results;
}

// --- Gemini Antigravity -----------------------------------------------------------------

function installAntigravity(project, p) {
  const results = [upsertInstructions(p.agentsMd, protocolBlock(project.relDir))];

  // Top-level keys are hook names; non-tool events take a handler list directly.
  const hooks = readJson(p.antigravityHooks);
  hooks[HOOK_KEY] = Object.fromEntries(
    ANTIGRAVITY_HOOKS.map((h) => [h.event, [{ type: 'command', command: hookCommand('antigravity', h.arg), timeout: h.timeout }]]),
  );
  results.push({
    file: p.antigravityHooks,
    action: writeJson(p.antigravityHooks, hooks),
    note: `hooks: ${ANTIGRAVITY_HOOKS.map((h) => h.event).join(', ')}`,
  });

  for (const [name, render] of Object.entries(p.antigravityWorkflows)) {
    results.push(writeManaged(path.join(p.antigravityWorkflowsDir, name), render(project.relDir)));
  }
  return results;
}

function uninstallAntigravity(project, p) {
  const results = [];
  if (exists(p.antigravityHooks)) {
    const hooks = readJson(p.antigravityHooks);
    if (HOOK_KEY in hooks) {
      delete hooks[HOOK_KEY];
      if (Object.keys(hooks).length) {
        results.push({ file: p.antigravityHooks, action: writeJson(p.antigravityHooks, hooks) });
      } else {
        removeFile(p.antigravityHooks);
        results.push({ file: p.antigravityHooks, action: 'removed' });
      }
    }
  }
  for (const name of Object.keys(p.antigravityWorkflows)) {
    results.push(...removeManaged(path.join(p.antigravityWorkflowsDir, name)));
  }
  pruneEmptyDirs(p.antigravityWorkflowsDir, project.root);
  pruneEmptyDirs(path.dirname(p.antigravityHooks), project.root);
  return results;
}

// --- Codex ------------------------------------------------------------------------------

// Codex's own `memories` feature is turned off in the project's .codex/config.toml. The file is
// TOML, edited line by line: only lines carrying CODEX_MARK are ours, so uninstall removes
// exactly those and an explicit value the user set is never changed.
const CODEX_MARK = '# managed by agent-memory';

const tomlHeader = (line) => /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)?.[1].replace(/\s+/g, '');
const tomlKey = (line) => /^\s*([A-Za-z0-9_.\-"' ]+?)\s*=/.exec(line)?.[1].replace(/[\s"']/g, '');

// Where `features.memories` is set, and how a new setting can be added.
function codexMemoriesState(text) {
  const lines = text.split(/\r?\n/);
  let table = '';
  let value = null;
  let featuresHeader = -1;
  let firstHeader = -1;
  let topLevelFeatures = false;
  lines.forEach((line, i) => {
    const header = tomlHeader(line);
    if (header !== undefined) {
      table = header;
      if (firstHeader === -1) firstHeader = i;
      if (header === 'features' && featuresHeader === -1) featuresHeader = i;
      return;
    }
    const key = tomlKey(line);
    if (!key) return;
    const full = table ? `${table}.${key}` : key;
    if (!table && (key === 'features' || key.startsWith('features.'))) topLevelFeatures = true;
    if (full === 'features.memories') value = /=\s*true\b/.test(line) ? true : /=\s*false\b/.test(line) ? false : value;
  });
  return { lines, value, featuresHeader, firstHeader, topLevelFeatures };
}

function disableCodexMemories(file) {
  const text = readText(file);
  const s = codexMemoriesState(text);
  if (s.value !== null) {
    return { file, action: 'unchanged', note: s.value ? 'memories = true set by you; left as is' : 'memories off' };
  }
  const lines = text ? s.lines : [];
  if (s.featuresHeader !== -1) {
    lines.splice(s.featuresHeader + 1, 0, `memories = false ${CODEX_MARK}`);
  } else if (s.topLevelFeatures) {
    // Features are set with top-level keys, so a [features] table would be a duplicate.
    lines.splice(s.firstHeader === -1 ? lines.length : s.firstHeader, 0, `features.memories = false ${CODEX_MARK}`);
  } else {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) lines.push('');
    lines.push(`[features] ${CODEX_MARK}`, `memories = false ${CODEX_MARK}`);
  }
  return { file, action: writeIfChanged(file, `${lines.join('\n').replace(/\n+$/, '')}\n`), note: 'memories off' };
}

function restoreCodexConfig(file) {
  const text = readText(file, null);
  if (text === null || !text.includes(CODEX_MARK)) return [];
  const lines = text.split(/\r?\n/).filter((l) => !(l.includes(CODEX_MARK) && tomlKey(l)));
  // Our [features] header goes too when nothing else is left in that table; otherwise only
  // its marker comment is removed.
  const at = lines.findIndex((l) => l.includes(CODEX_MARK) && tomlHeader(l) !== undefined);
  if (at !== -1) {
    const next = lines.findIndex((l, i) => i > at && tomlHeader(l) !== undefined);
    const body = lines.slice(at + 1, next === -1 ? lines.length : next);
    if (body.some((l) => l.trim() && !l.trim().startsWith('#'))) lines[at] = lines[at].replace(CODEX_MARK, '').trimEnd();
    else lines.splice(at, 1);
  }
  const cleaned = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) {
    removeFile(file);
    return [{ file, action: 'removed' }];
  }
  return [{ file, action: writeIfChanged(file, `${cleaned}\n`) }];
}

function installCodex(project, p) {
  const results = [upsertInstructions(p.agentsMd, protocolBlock(project.relDir))];

  const file = readJson(p.codexHooks);
  const hooks = withoutClaudeHooks(file.hooks);
  for (const h of CODEX_HOOKS) {
    (hooks[h.event] ??= []).push({ hooks: [{ type: 'command', command: hookCommand('codex', h.arg), timeout: h.timeout, ...h.extra }] });
  }
  file.hooks = hooks;
  results.push({
    file: p.codexHooks,
    action: writeJson(p.codexHooks, file),
    note: `hooks: ${CODEX_HOOKS.map((h) => h.event).join(', ')}`,
  });
  if (project.config.codex.disableMemories) results.push(disableCodexMemories(p.codexConfig));
  return results;
}

function uninstallCodex(project, p) {
  const results = [];
  if (exists(p.codexHooks)) {
    const file = readJson(p.codexHooks);
    if (file.hooks) {
      const hooks = withoutClaudeHooks(file.hooks);
      if (Object.keys(hooks).length) file.hooks = hooks;
      else delete file.hooks;
      if (!Object.keys(file).length) {
        removeFile(p.codexHooks);
        results.push({ file: p.codexHooks, action: 'removed' });
      } else {
        results.push({ file: p.codexHooks, action: writeJson(p.codexHooks, file) });
      }
    }
  }
  results.push(...restoreCodexConfig(p.codexConfig));
  pruneEmptyDirs(path.dirname(p.codexHooks), project.root);
  return results;
}

// --- Entry points -----------------------------------------------------------------------

export function install(project, agents) {
  const p = paths(project.root);
  const results = [];
  if (agents.includes('claude')) results.push(...installClaude(project, p, agents));
  if (agents.includes('antigravity')) results.push(...installAntigravity(project, p));
  if (agents.includes('codex')) results.push(...installCodex(project, p));
  // Antigravity and Codex both write the same AGENTS.md block: report it once.
  return results.filter((r, i) => r.file !== p.agentsMd || results.findIndex((x) => x.file === p.agentsMd) === i);
}

export function uninstall(project, agents) {
  const p = paths(project.root);
  const results = [];
  if (agents.includes('claude')) results.push(...uninstallClaude(project, p));
  if (agents.includes('antigravity')) results.push(...uninstallAntigravity(project, p));
  if (agents.includes('codex')) results.push(...uninstallCodex(project, p));

  // AGENTS.md keeps the protocol while another agent that reads it stays installed.
  const remaining = project.config.agents.filter((a) => !agents.includes(a));
  const agentsMd = readText(p.agentsMd, null);
  if (
    agents.some((a) => AGENTS_MD_READERS.includes(a)) &&
    !remaining.some((a) => AGENTS_MD_READERS.includes(a)) &&
    agentsMd !== null &&
    hasBlock(agentsMd)
  ) {
    results.push(stripInstructions(p.agentsMd, agentsMd));
    // Claude Code stays installed: give CLAUDE.md its own protocol again instead of an import.
    const claudeMd = readText(p.claudeMd, null);
    if (!agents.includes('claude') && claudeMd !== null && hasBlock(claudeMd) && claudeMd.includes(CLAUDE_IMPORT_BLOCK)) {
      results.push(upsertInstructions(p.claudeMd, claudeBlock(project, false)));
    }
  }
  return results;
}

function safeJson(file) {
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

export function inspect(project, agents) {
  const p = paths(project.root);
  const checks = [];
  const check = (group, label, ok, hint) => checks.push({ group, label, ok, hint });

  if (agents.includes('claude')) {
    const hint = 'run `agent-memory install --agents claude`';
    const claudeMd = readText(p.claudeMd);
    const settings = safeJson(p.claudeSettings);
    const agentsHasProtocol = readText(p.agentsMd).includes(BLOCK_START);
    const viaImport = importsAgentsMd(claudeMd) || (hasBlock(claudeMd) && claudeMd.includes(CLAUDE_IMPORT_BLOCK));
    check(
      'Claude Code',
      'CLAUDE.md has the memory protocol',
      viaImport ? agentsHasProtocol : claudeMd.includes(BLOCK_START),
      hint,
    );
    if (settings === null) check('Claude Code', '.claude/settings.json is valid JSON', false, 'fix the file by hand');
    for (const h of CLAUDE_HOOKS) {
      const groups = settings?.hooks?.[h.event];
      const ok = Array.isArray(groups) && groups.some((g) => (g.hooks ?? []).some((x) => x.command === hookCommand('claude', h.arg)));
      check('Claude Code', `.claude/settings.json ${h.event} hook`, ok, hint);
    }
    if (project.config.claude.disableAutoMemory) {
      check('Claude Code', 'Claude Code auto memory off (autoMemoryEnabled: false)', settings?.autoMemoryEnabled === false, 'set "autoMemoryEnabled": false in .claude/settings.json');
    }
    if (settings?.disableAllHooks === true) {
      check('Claude Code', 'hooks enabled (disableAllHooks is true in .claude/settings.json)', false, 'remove disableAllHooks');
    }
    check(
      'Claude Code',
      '/memory-handoff and /memory-save commands',
      Object.keys(p.claudeCommands).every((n) => exists(path.join(p.claudeCommandsDir, n))),
      hint,
    );
  }

  if (agents.includes('antigravity')) {
    const hint = 'run `agent-memory install --agents antigravity`';
    const hooks = safeJson(p.antigravityHooks);
    check('Antigravity', 'AGENTS.md has the memory protocol', readText(p.agentsMd).includes(BLOCK_START), hint);
    if (hooks === null) check('Antigravity', '.agents/hooks.json is valid JSON', false, 'fix the file by hand');
    for (const h of ANTIGRAVITY_HOOKS) {
      const handlers = hooks?.[HOOK_KEY]?.[h.event];
      const ok = Array.isArray(handlers) && handlers.some((x) => x.command === hookCommand('antigravity', h.arg));
      check('Antigravity', `.agents/hooks.json ${h.event} hook`, ok, hint);
    }
    check(
      'Antigravity',
      '/memory-handoff and /memory-save workflows',
      Object.keys(p.antigravityWorkflows).every((n) => exists(path.join(p.antigravityWorkflowsDir, n))),
      hint,
    );
  }

  if (agents.includes('codex')) {
    const hint = 'run `agent-memory install --agents codex`';
    const file = safeJson(p.codexHooks);
    check('Codex', 'AGENTS.md has the memory protocol', readText(p.agentsMd).includes(BLOCK_START), hint);
    if (file === null) check('Codex', '.codex/hooks.json is valid JSON', false, 'fix the file by hand');
    for (const h of CODEX_HOOKS) {
      const groups = file?.hooks?.[h.event];
      const ok = Array.isArray(groups) && groups.some((g) => (g.hooks ?? []).some((x) => x.command === hookCommand('codex', h.arg)));
      check('Codex', `.codex/hooks.json ${h.event} hook`, ok, hint);
    }
    if (project.config.codex.disableMemories) {
      check(
        'Codex',
        'Codex memories off (memories = false in .codex/config.toml)',
        codexMemoriesState(readText(p.codexConfig)).value === false,
        'set `memories = false` under [features] in .codex/config.toml',
      );
    }
  }
  return checks;
}

import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function runGit(root, args, input) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 });
}

function git(root, args, input) {
  const r = runGit(root, args, input);
  return r.status === 0 ? r.stdout : null;
}

export function currentBranch(root) {
  return git(root, ['branch', '--show-current'])?.trim() || null;
}

// Local and remote-tracking branch names, with the remote prefix removed.
export function listBranches(root) {
  const remotes = (git(root, ['remote']) ?? '').split('\n').filter(Boolean);
  const refs = (git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes']) ?? '').split('\n');
  const names = refs
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const remote = remotes.find((x) => r.startsWith(`${x}/`));
      return remote ? r.slice(remote.length + 1) : r;
    })
    .filter((r) => r !== 'HEAD' && !remotes.includes(r));
  return [...new Set(names)];
}

// The main worktree's root (the same as `root` unless `root` is a linked worktree).
export function mainWorktreeRoot(root) {
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])?.trim();
  return common && path.basename(common) === '.git' ? path.dirname(common) : null;
}

// Everything except the memory folder, which changes on every save.
const scope = (memRel) => ['--', '.', `:(exclude)${memRel}`];

// Minimal glob: `**` spans directories, `*` and `?` stay within one path segment.
// A pattern without "/" is matched against the file name, so ".env" also hides "api/.env".
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const atEnd = i + 2 === glob.length;
      const slashAfter = glob[i + 2] === '/';
      if (re.endsWith('/') && atEnd) re = `${re.slice(0, -1)}(?:/.*)?`;
      else if (slashAfter) re += '(?:.*/)?';
      else re += '.*';
      i += slashAfter ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function pathFilter(patterns = []) {
  const rules = patterns.map((p) => ({ re: globToRegExp(p.replace(/^\.\//, '')), byName: !p.includes('/') }));
  return (file) => {
    const clean = file.replace(/\/+$/, '');
    return !rules.some(({ re, byName }) => re.test(byName ? path.posix.basename(clean) : clean));
  };
}

function porcelainPath(line) {
  const p = line.slice(3);
  const arrow = p.indexOf(' -> ');
  return (arrow === -1 ? p : p.slice(arrow + 4)).replace(/^"(.*)"$/, '$1');
}

// Branch and uncommitted changes, with sensitive paths hidden.
export function gitState(root, memRel, excludePaths = []) {
  // `status` fails outside a work tree, so no separate repository check is needed.
  const status = git(root, ['status', '--porcelain', ...scope(memRel)]);
  if (status === null) return null;
  const branch = git(root, ['branch', '--show-current'])?.trim() || git(root, ['rev-parse', '--short', 'HEAD'])?.trim() || '';
  const lines = status.split('\n').filter(Boolean);
  const keep = pathFilter(excludePaths);
  const changes = lines.filter((l) => keep(porcelainPath(l)));
  return { branch, changes, hidden: lines.length - changes.length };
}

// A short hash of the working tree state (HEAD, staged, unstaged and untracked content,
// excluding the memory folder). Equal fingerprints mean "nothing changed since then".
// It runs in every stop hook and each git call is a new process, so calls are kept to a minimum.
export function fingerprint(root, memRel) {
  // One call answers "is this a work tree?" and "what is HEAD?". Without a commit it fails,
  // but still prints the first answer.
  const rev = runGit(root, ['rev-parse', '--is-inside-work-tree', 'HEAD']);
  const [inside, head] = (rev.stdout ?? '').split('\n');
  if (inside !== 'true') return null;
  const hash = crypto.createHash('sha1');
  hash.update(rev.status === 0 ? `${head}\n` : 'no-head');
  // `--untracked-files` overrides `status.showUntrackedFiles`, which could hide new files.
  const status = git(root, ['status', '--porcelain', '--untracked-files=normal', ...scope(memRel)]);
  hash.update(status ?? '');
  // The status says which kinds of change exist, so commands that would print nothing are
  // skipped. If it failed, run them all.
  const lines = status?.split('\n').filter(Boolean);
  if (!lines || lines.some((l) => !l.startsWith('??'))) {
    hash.update(
      git(root, ['diff', 'HEAD', ...scope(memRel)]) ??
        `${git(root, ['diff', ...scope(memRel)]) ?? ''}${git(root, ['diff', '--cached', ...scope(memRel)]) ?? ''}`,
    );
  }
  if (!lines || lines.some((l) => l.startsWith('??'))) {
    const untracked = (git(root, ['ls-files', '--others', '--exclude-standard', ...scope(memRel)]) ?? '')
      .split('\n')
      .filter(Boolean)
      .slice(0, 500);
    if (untracked.length) hash.update(git(root, ['hash-object', '--stdin-paths'], untracked.join('\n')) ?? '');
  }
  return hash.digest('hex').slice(0, 16);
}

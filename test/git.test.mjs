import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fingerprint, gitState } from '../src/git.mjs';

const MEM = 'docs/memory';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amem-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });

const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

test('fingerprint and gitState are null outside a work tree', (t) => {
  const dir = tempDir(t);
  assert.equal(fingerprint(dir, MEM), null);
  assert.equal(gitState(dir, MEM), null);
  git(dir, 'init', '-q');
  assert.equal(fingerprint(path.join(dir, '.git'), MEM), null);
  assert.equal(gitState(path.join(dir, '.git'), MEM), null);
});

for (const showUntracked of ['normal', 'no']) {
  test(`fingerprint follows every kind of change (status.showUntrackedFiles=${showUntracked})`, (t) => {
    const dir = tempDir(t);
    git(dir, 'init', '-q');
    git(dir, 'config', 'status.showUntrackedFiles', showUntracked);
    const seen = new Set();
    const changed = (label) => {
      const fp = fingerprint(dir, MEM);
      assert.match(fp, /^[0-9a-f]{16}$/, label);
      assert.ok(!seen.has(fp), `${label} should change the fingerprint`);
      seen.add(fp);
    };

    changed('no commit yet');
    write(dir, 'a.txt', 'one\n');
    changed('untracked file before the first commit');
    git(dir, 'add', 'a.txt');
    changed('staged file before the first commit');
    git(dir, 'commit', '-qm', 'first');
    changed('first commit');
    write(dir, 'a.txt', 'two\n');
    changed('modified file');
    write(dir, 'a.txt', 'three\n');
    changed('modified again');
    write(dir, 'b.txt', 'new\n');
    changed('modified and untracked');
    git(dir, 'checkout', '-q', 'a.txt');
    changed('untracked only');
    write(dir, 'b.txt', 'newer\n');
    changed('untracked content');

    const before = fingerprint(dir, MEM);
    write(dir, `${MEM}/decisions.md`, 'memory\n');
    assert.equal(fingerprint(dir, MEM), before, 'the memory folder does not count');
  });
}

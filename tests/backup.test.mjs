import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('backup keeps deleted branches, rewritten history and repos that disappear', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splines-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const upstream = path.join(dir, 'upstream');
  const archive = path.join(dir, 'archive');
  const copy = path.join(archive, 'Example.git');
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const entry = (name, listing) => {
    fs.mkdirSync(path.join(dir, 'scripts', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', name, 'index.md'), `---\nname: ${name}\nrepo: ${pathToFileURL(upstream)}\nlisting: ${listing}\n---\n`);
  };
  const backup = (...args) => spawnSync(process.execPath, [path.join(dir, 'tools', 'backup.mjs'), ...args], { encoding: 'utf8' });

  fs.mkdirSync(path.join(dir, 'tools'));
  for (const file of ['lib.mjs', 'archive.mjs', 'backup.mjs']) fs.copyFileSync(path.join(root, 'tools', file), path.join(dir, 'tools', file));
  fs.cpSync(path.join(root, 'node_modules', 'yaml'), path.join(dir, 'node_modules', 'yaml'), { recursive: true });
  entry('Example', 'indexed');
  entry('Declined', 'declined');
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'master');
  git(upstream, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(upstream, 'commit', '-q', '--allow-empty', '-m', 'second');
  git(upstream, 'branch', 'extra');
  git(upstream, 'tag', 'v1');
  const original = git(upstream, 'rev-parse', 'HEAD');

  let r = backup();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /No archive folder yet/);
  r = backup(archive); // remembered from here on
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 new/);
  assert.deepEqual(fs.readdirSync(archive), ['Example.git']);
  assert.match(backup().stdout, /1 unchanged/);

  // upstream rewrites everything, deletes a branch and renames the default one
  git(upstream, 'branch', '-D', 'extra');
  git(upstream, 'commit', '-q', '--amend', '--allow-empty', '-m', 'rewritten');
  git(upstream, 'tag', '-f', 'v1');
  git(upstream, 'branch', 'main');
  git(upstream, 'checkout', '-q', 'main');
  const rewritten = git(upstream, 'rev-parse', 'HEAD');
  r = backup();
  assert.match(r.stdout, /1 updated/, r.stdout);
  assert.equal(git(copy, 'rev-parse', 'master'), rewritten);
  assert.equal(git(copy, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git(copy, 'rev-parse', 'extra'), original);
  // without the branch that also holds the old commit, only the reflog keeps it
  git(copy, 'update-ref', '-d', 'refs/heads/extra');
  git(copy, 'gc', '--quiet', '--prune=now');
  assert.equal(git(copy, 'cat-file', '-t', original), 'commit');

  fs.renameSync(upstream, `${upstream}-gone`);
  r = backup();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /failed Example \(earlier copy kept\)/);
  assert.equal(git(copy, 'rev-parse', 'main'), rewritten);

  fs.renameSync(archive, `${archive}-unplugged`);
  r = backup();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /is not there/);
  assert.equal(fs.existsSync(archive), false);
});

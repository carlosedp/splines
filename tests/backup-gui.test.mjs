import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('backup page browses, zips and restores archived scripts, for this computer only', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splines-gui-'));
  const upstream = path.join(dir, 'upstream');
  const archive = path.join(dir, 'archive');
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const file of ['lib.mjs', 'archive.mjs', 'backup-gui.mjs', 'backup-gui.html']) fs.copyFileSync(path.join(root, 'tools', file), path.join(dir, 'tools', file));
  fs.cpSync(path.join(root, 'node_modules', 'yaml'), path.join(dir, 'node_modules', 'yaml'), { recursive: true });
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(upstream, 'main.lua'), '-- one\n');
  fs.writeFileSync(path.join(upstream, '.gitattributes'), '* text=auto\nmain.lua export-ignore\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'first');
  fs.mkdirSync(archive);
  git(dir, 'clone', '-q', '--bare', upstream, path.join(archive, 'zz-test.git'));

  const port = 20000 + (process.pid % 20000);
  const server = spawn(process.execPath, [path.join(dir, 'tools', 'backup-gui.mjs'), archive], { env: { ...process.env, PORT: String(port) } });
  t.after(async () => {
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await once(server, 'exit');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await once(server.stdout, 'data');
  const base = `http://127.0.0.1:${port}`;
  const get = (p) => fetch(base + p);
  const post = (p, body, origin = base) => fetch(base + p, { method: 'POST', headers: { origin }, body: JSON.stringify(body) });

  const { scripts } = await (await get('/api/scripts')).json();
  const row = scripts.find((s) => s.name === 'zz-test');
  assert.equal(row.inCatalog, false);
  assert.ok(row.backedUp);

  const { versions } = await (await get('/api/versions?name=zz-test')).json();
  assert.equal(versions[0].label, 'main');
  const q = `name=zz-test&rev=${versions[0].rev}`;
  assert.deepEqual((await (await get(`/api/files?${q}`)).json()).map((f) => f.path), ['.gitattributes', 'main.lua']);
  assert.equal(await (await get(`/api/file?${q}&path=main.lua`)).text(), '-- one\n');
  const zip = Buffer.from(await (await get(`/api/zip?${q}`)).arrayBuffer());
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.includes('zz-test/main.lua'), 'export-ignore must not drop files');

  const folder = path.join(dir, 'restored');
  assert.equal((await post('/api/restore', { name: 'zz-test', folder })).status, 200);
  assert.equal(fs.readFileSync(path.join(folder, 'zz-test', 'main.lua'), 'utf8'), '-- one\n');
  fs.writeFileSync(path.join(folder, 'zz-test', 'main.lua'), 'mine');
  assert.match((await (await post('/api/restore', { name: 'zz-test', folder })).json()).error, /already exists/);
  assert.equal(fs.readFileSync(path.join(folder, 'zz-test', 'main.lua'), 'utf8'), 'mine');
  assert.match((await (await post('/api/restore', { name: 'zz-test', folder: archive })).json()).error, /outside the archive/);
  assert.match((await (await post('/api/restore', { name: 'zz-test', folder: 'relative' })).json()).error, /full path/);

  assert.equal((await get('/api/versions?name=..%2Fupstream')).status, 404);
  assert.equal((await get('/api/files?name=zz-test&rev=--help')).status, 400);
  assert.equal((await post('/api/backup', {}, 'https://example.com')).status, 403);
  const rebound = await new Promise((resolve) => http.get({ port, host: '127.0.0.1', path: '/api/scripts', headers: { host: `evil.example:${port}` } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(rebound, 403);
});

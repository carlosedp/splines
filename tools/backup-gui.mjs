// Local page to run backups, look inside the archived scripts and restore them. See backup.mjs for the archive itself.
//
//   node tools/backup-gui.mjs [archive folder]        (PORT=8090; without a folder, the last one used)
//
// Only for this computer: it listens on 127.0.0.1 and refuses requests made by other websites.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadEntries, listingOf } from './lib.mjs';
import { archiveFolder, archivedNames, backedUpAt, backupAll, files, readFile, restore, versions, zip } from './archive.mjs';

if (process.argv.length > 3) {
  console.error('usage: npm run backup:gui -- [archive folder]');
  process.exit(2);
}
let archive;
try {
  archive = archiveFolder(process.argv[2]);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
const port = Number(process.env.PORT) || 8090;
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const page = new URL('./backup-gui.html', import.meta.url);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// the backup in progress, or the last one
let job = null;
let stop = null;

function startBackup(names) {
  if (job?.running) throw new HttpError(409, 'A backup is already running.');
  const wanted = names && new Set(names);
  const entries = loadEntries().filter((e) => listingOf(e.data) !== 'declined' && (!wanted || wanted.has(e.slug)));
  if (!entries.length) throw new HttpError(400, 'None of these can be backed up: they are not in the catalog, or their author declined.');
  const current = { running: true, stopping: false, total: entries.length, done: 0, results: {}, error: '' };
  job = current;
  stop = new AbortController();
  backupAll(archive, entries, {
    signal: stop.signal,
    onResult(e, result, detail) {
      current.done++;
      current.results[e.slug] = { result, detail };
    },
  }).catch((err) => { current.error = err.message; }).finally(() => { current.running = false; });
}

function listScripts() {
  const copies = new Set(archivedNames(archive));
  const row = (name, d) => ({
    name, author: d?.author ?? '', description: d?.description ?? '', platform: d?.platform ?? (d ? 'norns' : ''),
    gone: d?.status === 'gone', declined: d ? listingOf(d) === 'declined' : false, inCatalog: Boolean(d),
    backedUp: copies.has(name) ? backedUpAt(archive, name) : null,
  });
  const entries = loadEntries();
  const known = new Set(entries.map((e) => e.slug));
  return [...entries.map((e) => row(e.slug, e.data)), ...[...copies].filter((n) => !known.has(n)).map((n) => row(n))]
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1e6) throw new HttpError(413, 'Request too large.');
  }
  try {
    return JSON.parse(body) ?? {};
  } catch {
    throw new HttpError(400, 'Not JSON.');
  }
}

// Headers go out with the first output, so a git error before that is still reported as one.
function sendOutput(res, child, headers) {
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.once('data', (first) => {
    res.writeHead(200, headers);
    res.write(first);
    child.stdout.pipe(res, { end: false });
  });
  child.on('error', (err) => fail(res, err));
  child.on('close', (code) => {
    if (code !== 0) return res.headersSent ? res.destroy() : fail(res, new Error(stderr.trim() || 'git failed'));
    if (!res.headersSent) res.writeHead(200, headers); // empty file
    res.end();
  });
  res.on('close', () => child.kill());
}

const json = (res, data) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
const fail = (res, err) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(err.status ?? 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(err.stderr || err.message).trim() }));
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  // the Host check stops DNS rebinding, the Origin check stops other sites from posting here
  if (!hosts.includes(req.headers.host)) throw new HttpError(403, 'Wrong host.');
  if (req.method === 'POST' && req.headers.origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Wrong origin.');

  const param = (k) => url.searchParams.get(k) ?? '';
  const archived = (name) => {
    if (typeof name !== 'string' || !archivedNames(archive).includes(name)) throw new HttpError(404, 'No copy of this script in the archive.');
    return name;
  };
  const rev = () => {
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(param('rev'))) throw new HttpError(400, 'Not a version.');
    return param('rev');
  };

  switch (`${req.method} ${url.pathname}`) {
    case 'GET /': {
      const nonce = randomBytes(16).toString('base64');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; connect-src 'self'; img-src blob:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      return res.end(fs.readFileSync(page, 'utf8').replaceAll('{{nonce}}', nonce));
    }
    case 'GET /api/scripts':
      return json(res, { archive, restoreTo: path.join(os.homedir(), 'splines-restored'), scripts: listScripts() });
    case 'GET /api/versions':
      return json(res, await versions(archive, archived(param('name'))));
    case 'GET /api/files':
      return json(res, await files(archive, archived(param('name')), rev()));
    case 'GET /api/file':
      return sendOutput(res, readFile(archive, archived(param('name')), rev(), param('path')), { 'Content-Type': 'application/octet-stream' });
    case 'GET /api/zip': {
      const name = archived(param('name'));
      const file = encodeURIComponent(`${name}-${rev().slice(0, 7)}.zip`);
      return sendOutput(res, zip(archive, name, rev()), { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${file}` });
    }
    case 'GET /api/backup':
      return json(res, job);
    case 'POST /api/backup': {
      const { names } = await readJson(req);
      if (names !== undefined && !Array.isArray(names)) throw new HttpError(400, '"names" must be a list.');
      startBackup(names);
      return json(res, job);
    }
    case 'POST /api/stop':
      if (job?.running) {
        job.stopping = true;
        stop.abort();
      }
      return json(res, job);
    case 'POST /api/restore': {
      const { name, folder } = await readJson(req);
      return json(res, { folder: await restore(archive, archived(name), String(folder ?? '')) });
    }
    default:
      throw new HttpError(404, 'Not found.');
  }
}

http.createServer((req, res) => handle(req, res).catch((err) => fail(res, err)))
  .on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use: is the backup page already open? Set PORT to use another.` : err.message);
    process.exit(1);
  })
  .listen(port, '127.0.0.1', () => console.log(`${archive}\n→ http://127.0.0.1:${port}/  (Ctrl+C to quit)`));

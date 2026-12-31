// Private archive of every script's git repository, for when an upstream repo disappears or its history is rewritten.
//
//   node tools/backup.mjs [archive folder] [--only name1,name2]
//
// Without a folder it uses the last one, remembered in .backup.json.
//
// Each entry becomes a bare repository, <archive folder>/<name>.git. The first run clones; later runs only fetch what
// changed. Nothing upstream does removes anything from the archive: deleted branches and tags are kept (no prune), and
// the commits replaced by a force push stay reachable through the reflog, which never expires here.
// Not included: Git LFS files, submodule repositories, release downloads, issues.
//
// Restore with `git clone <archive folder>/<name>.git`; see rewritten history with
// `git -C <archive folder>/<name>.git reflog <branch>`.
//
// Keep the archive private: many of these repos have no license that allows redistributing them. Entries whose author
// declined are skipped (copies made earlier are left alone).
import { parseArgs } from 'node:util';
import { loadEntries, listingOf } from './lib.mjs';
import { archiveFolder, backupAll } from './archive.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { only: { type: 'string' } } });
if (positionals.length > 1) {
  console.error('usage: npm run backup -- [archive folder] [--only name1,name2]');
  process.exit(2);
}
let archive;
try {
  archive = archiveFolder(positionals[0]);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
const only = values.only === undefined ? null : new Set(values.only.split(','));

const entries = loadEntries().filter((e) => (only ? only.has(e.slug) : true));
const missing = only ? [...only].filter((n) => !entries.some((e) => e.slug === n)) : [];
if (missing.length) {
  console.error(`not in the catalog: ${missing.join(', ')}`);
  process.exit(2);
}
const total = entries.filter((e) => listingOf(e.data) !== 'declined').length;
const count = { new: 0, updated: 0, unchanged: 0, failed: 0, gone: 0 };
let done = 0;

await backupAll(archive, entries, {
  onResult(e, result, detail) {
    count[result]++;
    done++;
    if (result !== 'unchanged') console.log(`[${done}/${total}] ${result} ${e.slug} ${detail}`.trimEnd());
  },
});

console.log(`${total} repos in ${archive}: ${Object.entries(count).map(([k, n]) => `${n} ${k}`).join(', ')}; ${entries.length - total} declined, skipped.`);
if (count.failed > 0) process.exitCode = 1;

// The script archive behind `npm run backup` (backup.mjs) and `npm run backup:gui` (backup-gui.mjs): a folder with one
// bare git repository per entry, <name>.git. What it keeps and why is described in backup.mjs.
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { ROOT, listingOf, githubSlug } from "./lib.mjs";

const JOBS = 6;

// the last archive folder used, so it only has to be given once (git-ignored)
const LOCATION_FILE = path.join(ROOT, ".backup.json");

/** The archive folder to use: the one given, which is remembered, or else the last one. Throws if there is none. */
export function archiveFolder(given) {
  if (given) {
    const archive = path.resolve(given);
    fs.writeFileSync(
      LOCATION_FILE,
      `${JSON.stringify({ archive }, null, 2)}\n`,
    );
    return archive;
  }
  const { archive } = fs.existsSync(LOCATION_FILE)
    ? JSON.parse(fs.readFileSync(LOCATION_FILE, "utf8"))
    : {};
  if (!archive)
    throw new Error(
      "No archive folder defined. Pass one as `npm run backup:gui -- d:/backup` or `npm run backup -- d:/backup`. Once set, it is remembered for next time.",
    );
  // an unplugged drive must not start a second archive from scratch
  if (!fs.existsSync(archive))
    throw new Error(
      `The last archive folder, ${archive}, is not there. Connect its drive, or give another folder.`,
    );
  return archive;
}

export const repoDir = (archive, name) => path.join(archive, `${name}.git`);

// GitHub asks for a login when a repo is missing: fail instead of prompting, and never send the user's credentials.
const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  GIT_LFS_SKIP_SMUDGE: "1",
};
const exec = promisify(execFile);
const git = async (...args) => {
  // the low speed limits turn a stalled download into an error
  const common = [
    "-c",
    "credential.helper=",
    "-c",
    "http.lowSpeedLimit=1000",
    "-c",
    "http.lowSpeedTime=60",
  ];
  const { stdout } = await exec("git", [...common, ...args], {
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
};

// some entries link to a folder or file inside the repo
const cloneUrl = (repo) => {
  const slug = githubSlug(repo);
  return slug ? `https://github.com/${slug}.git` : repo;
};

/** Clone or update one entry's repository. Returns 'new', 'updated' or 'unchanged'. */
async function backup(archive, entry) {
  const dir = repoDir(archive, entry.slug);
  const url = cloneUrl(entry.data.repo);

  if (!fs.existsSync(dir)) {
    // cloned under another name first, so an interrupted run never leaves a half-made archive behind
    const partial = `${dir}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    await git(
      "clone",
      "--quiet",
      "--bare",
      "-c",
      "core.logAllRefUpdates=always",
      "-c",
      "gc.reflogExpire=never",
      "-c",
      "gc.reflogExpireUnreachable=never",
      "--",
      url,
      partial,
    );
    fs.renameSync(partial, dir);
    return "new";
  }

  const refs = () =>
    git("-C", dir, "for-each-ref", "--format=%(objectname) %(refname)");
  const before = await refs();
  await git("-C", dir, "remote", "set-url", "origin", url); // health.mjs follows moved repos
  await git(
    "-C",
    dir,
    "fetch",
    "--quiet",
    "--no-prune",
    "--no-prune-tags",
    "origin",
    "+refs/heads/*:refs/heads/*",
    "+refs/tags/*:refs/tags/*",
  );
  // follow a renamed default branch, so a restore checks out the current one
  const head = (
    await git("-C", dir, "ls-remote", "--symref", "origin", "HEAD")
  ).match(/^ref: (refs\/heads\/\S+)\tHEAD$/m);
  if (head) await git("-C", dir, "symbolic-ref", "HEAD", head[1]);
  const now = new Date();
  fs.utimesSync(path.join(dir, "HEAD"), now, now); // when the last successful backup was, see backedUpAt()
  return (await refs()) === before ? "unchanged" : "updated";
}

/**
 * Back up the entries, except declined ones. Calls onResult(entry, result, detail) after each, where result is 'new',
 * 'updated', 'unchanged', 'failed' or 'gone' (failed, but already marked gone). Aborting the signal starts no more.
 */
export async function backupAll(archive, entries, { onResult, signal } = {}) {
  const queue = entries.filter((e) => listingOf(e.data) !== "declined");
  fs.mkdirSync(archive, { recursive: true });
  await Promise.all(
    Array.from({ length: JOBS }, async () => {
      while (queue.length && !signal?.aborted) {
        const e = queue.shift();
        let result;
        let detail = "";
        try {
          result = await backup(archive, e);
        } catch (err) {
          // health.mjs already flagged the ones marked gone, so they don't fail the run
          result = e.data.status === "gone" ? "gone" : "failed";
          const kept = fs.existsSync(repoDir(archive, e.slug))
            ? "earlier copy kept"
            : "NO COPY";
          detail = `(${kept}): ${String(err.stderr || err.message).trim()}`;
        }
        onResult?.(e, result, detail);
      }
    }),
  );
}

/** Names that have a copy in the archive, in the catalog or not. */
export const archivedNames = (archive) =>
  fs.existsSync(archive)
    ? fs
        .readdirSync(archive)
        .filter((f) => f.endsWith(".git"))
        .map((f) => f.slice(0, -4))
    : [];

/** Time of the last successful backup (ms). */
export const backedUpAt = (archive, name) =>
  fs.statSync(path.join(repoDir(archive, name), "HEAD")).mtimeMs;

/** What can be looked at or restored: branches (default first), tags, recent commits, and commits upstream replaced. */
export async function versions(archive, name) {
  const dir = repoDir(archive, name);
  const parse = (group) => (line) => {
    const [rev, date, ...label] = line.split("\t");
    return { group, rev, date, label: label.join("\t") };
  };
  const lines = (out) => out.split("\n").filter(Boolean);
  const refs = async (group, prefix) =>
    lines(
      await git(
        "-C",
        dir,
        "for-each-ref",
        "--sort=-creatordate",
        "--format=%(objectname)%09%(creatordate:short)%09%(refname:lstrip=2)",
        prefix,
      ),
    ).map(parse(group));
  const log = async (group, ...args) =>
    lines(
      await git(
        "-C",
        dir,
        "log",
        "--max-count=200",
        "--date=short",
        "--format=%H%x09%cd%x09%s",
        ...args,
      ),
    ).map(parse(group));
  const [head, url, branches, tags, recent, replaced] = await Promise.all([
    git("-C", dir, "symbolic-ref", "--short", "HEAD").catch(() => ""),
    git("-C", dir, "remote", "get-url", "origin"),
    refs("Branches", "refs/heads"),
    refs("Tags", "refs/tags"),
    log("Recent commits", "--branches"),
    log(
      "Replaced upstream (force-pushed away)",
      "--reflog",
      "--not",
      "--branches",
      "--tags",
    ),
  ]);
  branches.sort((a, b) => (b.label === head) - (a.label === head));
  return { url, versions: [...branches, ...tags, ...recent, ...replaced] };
}

/** Files in one version: { path, size }, with size null for submodules (their contents are not archived). */
export async function files(archive, name, rev) {
  const out = await git(
    "-C",
    repoDir(archive, name),
    "ls-tree",
    "-r",
    "-l",
    "-z",
    rev,
  );
  return out
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [, size, file] = line.match(/^\S+ \S+ \S+ +(\S+)\t([\s\S]*)$/);
      return { path: file, size: size === "-" ? null : Number(size) };
    });
}

/** git process writing one file of a version to stdout. */
export const readFile = (archive, name, rev, file) =>
  spawn(
    "git",
    ["-C", repoDir(archive, name), "cat-file", "blob", `${rev}:${file}`],
    { env },
  );

/** git process writing a zip of a version to stdout. */
export function zip(archive, name, rev) {
  const dir = repoDir(archive, name);
  // every file, byte for byte: ignore the author's export-ignore rules, line ending conversion and filters
  fs.mkdirSync(path.join(dir, "info"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "info", "attributes"),
    "* -text -export-ignore -export-subst -ident -filter\n",
  );
  return spawn(
    "git",
    ["-C", dir, "archive", "--format=zip", `--prefix=${name}/`, rev],
    { env },
  );
}

/** Clone a copy, with its history, to <folder>/<name>. Never writes over anything. Returns the new folder. */
export async function restore(archive, name, folder) {
  if (!path.isAbsolute(folder))
    throw new Error("Give the full path of the folder to restore to.");
  const target = path.join(path.resolve(folder), name);
  const inside = path.relative(archive, target);
  if (!inside.startsWith("..") && !path.isAbsolute(inside))
    throw new Error("Choose a folder outside the archive.");
  if (fs.existsSync(target))
    throw new Error(`${target} already exists; nothing was changed.`);
  const dir = repoDir(archive, name);
  // no hard links, so nothing done in the restored copy can touch the archive; keep line endings as they were
  await git(
    "clone",
    "--quiet",
    "--no-hardlinks",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.eol=lf",
    "--",
    dir,
    target,
  );
  await git(
    "-C",
    target,
    "remote",
    "set-url",
    "origin",
    await git("-C", dir, "remote", "get-url", "origin"),
  );
  return target;
}

// What the hook learns about the local checkout: its Graphify repository id (from the
// origin remote), its HEAD, and how many files git tracks. All of it is read locally;
// only the repository id is sent.

import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import path from "node:path";

/** Size tiers by tracked-file count (recommendation 3c: tier the hook by repository size). */
export const TIERS = {
  // Small repositories: a few greps already answer most questions, so only one line per
  // definition is attached (the report measured ~6 KB costing more than it saved on flask).
  small: {
    name: "small",
    maxSymbols: 2,
    maxFiles: 2,
    limit: 1,
    sourceLines: 0,
    listRows: 0,
    relationRows: 0,
    maxChars: 1500,
  },
  medium: {
    name: "medium",
    maxSymbols: 3,
    maxFiles: 3,
    limit: 10,
    sourceLines: 20,
    listRows: 10,
    relationRows: 20,
    maxChars: 6000,
  },
  // Large repositories are where lookups save the most; long implementer lists are
  // grouped by directory so they fit (about 10 KB for 200+ names in the report).
  large: {
    name: "large",
    maxSymbols: 4,
    maxFiles: 4,
    limit: 100,
    sourceLines: 40,
    listRows: 20,
    relationRows: 100,
    maxChars: 10000,
  },
};

export const SMALL_MAX_FILES = 400;
export const LARGE_MIN_FILES = 5000;

/** The tier for a tracked-file count; an unknown count is treated as medium. */
export function tierFor(trackedFiles) {
  if (!Number.isInteger(trackedFiles) || trackedFiles < 0) return TIERS.medium;
  if (trackedFiles <= SMALL_MAX_FILES) return TIERS.small;
  if (trackedFiles >= LARGE_MIN_FILES) return TIERS.large;
  return TIERS.medium;
}

function git(args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true, env: gitEnv() },
      (error, stdout) => resolve(error ? null : String(stdout).trim()),
    );
  });
}

function gitEnv() {
  // Never prompt for anything, and never let a repository-local pager or editor run.
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat" };
}

/**
 * Number of entries in a git index file, read from its 12-byte header ("DIRC", version,
 * entry count), so the size of a 500k-file repository costs one small read. null when
 * the file is missing or is not an index.
 */
export async function readIndexEntryCount(indexPath) {
  let handle;
  try {
    handle = await open(indexPath, "r");
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (bytesRead < 12 || header.toString("latin1", 0, 4) !== "DIRC") return null;
    const version = header.readUInt32BE(4);
    if (version < 2 || version > 4) return null;
    return header.readUInt32BE(8);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * `owner/name` from a git remote URL, or null for a remote Graphify cannot index (a local
 * path, a bundle). Credentials embedded in the URL are never part of the result.
 */
export function repositoryFromRemote(url) {
  if (typeof url !== "string") return null;
  let text = url.trim();
  if (!text) return null;
  let pathPart;
  const scp = text.match(/^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/); // git@github.com:o/n.git
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      return null;
    }
    if (parsed.protocol === "file:") return null;
    pathPart = decodeURIComponent(parsed.pathname);
  } else if (scp && !text.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(text)) {
    pathPart = scp[2];
  } else {
    return null;
  }
  const segments = pathPart
    .replace(/\.git\/?$/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) return null;
  if (segments.some((s) => !/^[\w.-]+$/.test(s))) return null;
  return segments.join("/");
}

/**
 * The checkout at `cwd`: { root, repository, head, trackedFiles }, or null when `cwd` is
 * not inside a git work tree. `repository` is null when no remote names one.
 */
export async function inspectCheckout(cwd, { timeoutMs = 1000, repositoryOverride } = {}) {
  const [revParse, head, remote] = await Promise.all([
    git(["rev-parse", "--show-toplevel", "--git-path", "index"], cwd, timeoutMs),
    git(["rev-parse", "--verify", "--quiet", "HEAD"], cwd, timeoutMs),
    repositoryOverride ? Promise.resolve(null) : git(["config", "--get", "remote.origin.url"], cwd, timeoutMs),
  ]);
  if (!revParse) return null;
  const [root, indexPath] = revParse.split(/\r?\n/);
  if (!root) return null;
  const trackedFiles = indexPath ? await readIndexEntryCount(path.resolve(cwd, indexPath)) : null;
  const repository = repositoryOverride || repositoryFromRemote(remote);
  return {
    root,
    repository: repository || null,
    head: head && /^[0-9a-f]{40,64}$/.test(head) ? head : null,
    trackedFiles,
  };
}

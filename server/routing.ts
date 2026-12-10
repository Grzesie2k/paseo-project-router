import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Fallback, Route, RoutingSettings, Target } from "../shared/settings.js";

export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith(`~${sep}`)) return join(home, path.slice(2));
  return path;
}

// The native realpath also restores the on-disk letter case on case-insensitive volumes.
function canonical(path: string, home?: string): string {
  const abs = resolve(expandHome(path, home));
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function covers(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep);
}

export class GitError extends Error {
  constructor(
    readonly code: unknown,
    readonly stderr: string,
    message: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export function git(cwd: string, args: string[]): Promise<string> {
  // Inherited repository variables would answer for another repository than the one in cwd.
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_COMMON_DIR: _common, GIT_CONFIG: _config, ...env } = process.env;
  return new Promise((done, fail) => {
    execFile("git", args, { cwd, timeout: 5000, env: { ...env, LC_ALL: "C" } }, (error, stdout, stderr) => {
      if (!error) return done(stdout.trim());
      const detail = stderr.trim().split("\n")[0] || error.message;
      fail(new GitError(error.code, stderr, `git ${args[0]} failed in ${cwd}: ${detail}`));
    });
  });
}

// A missing git binary or a gitfile that leads nowhere leaves nothing to resolve.
export function isPlainDirectory(error: unknown): error is GitError {
  return (
    error instanceof GitError &&
    (error.code === "ENOENT" || /not a git repository(: | \(or any)|gitfile|\.git file/.test(error.stderr))
  );
}

// The closest ".git" at or above a directory; anything unreadable counts as a file.
function nearestDotGit(cwd: string): "directory" | "file" | undefined {
  for (let dir = canonical(cwd); ; dir = dirname(dir)) {
    try {
      return statSync(join(dir, ".git")).isDirectory() ? "directory" : "file";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "file";
    }
    if (dirname(dir) === dir) return undefined;
  }
}

export function hasDotGit(cwd: string): boolean {
  return nearestDotGit(cwd) !== undefined;
}

// Only a ".git" file (linked worktree, submodule) can place a directory in a repository elsewhere.
export function mayBelongElsewhere(cwd: string): boolean {
  return nearestDotGit(cwd) === "file";
}

// The checkout that owns a git dir not named ".git": a submodule or a separate git dir.
async function mainCheckout(cwd: string, common: string): Promise<string> {
  const gitDir = canonical(resolve(cwd, await git(cwd, ["rev-parse", "--git-dir"])));
  if (gitDir === common) {
    try {
      return await git(cwd, ["rev-parse", "--show-toplevel"]);
    } catch (error) {
      // bare repositories and the inside of a git dir have no work tree
      if (!(error instanceof GitError && error.stderr.includes("work tree"))) throw error;
    }
  }
  try {
    return resolve(common, await git(cwd, ["config", "--file", join(common, "config"), "--get", "core.worktree"]));
  } catch (error) {
    if (!(error instanceof GitError && error.code === 1)) throw error;
    return common;
  }
}

// Worktrees map to their main checkout, and submodules to their place under the superproject's.
export async function resolveProjectRoot(cwd: string): Promise<string> {
  const dir = canonical(cwd);
  if (!existsSync(dir)) return dir;
  let output: string;
  try {
    output = await git(dir, ["rev-parse", "--git-common-dir"]);
  } catch (error) {
    if (!isPlainDirectory(error)) throw error;
    if (!error.stderr.includes("(or any")) {
      console.warn(`[project-router] treating ${dir} as a plain directory: ${error.message}`);
    }
    return dir;
  }
  const common = canonical(resolve(dir, output));
  const main = canonical(basename(common) === ".git" ? dirname(common) : await mainCheckout(dir, common));
  if (main === common || !existsSync(main)) return main;
  const superproject = await git(main, ["rev-parse", "--show-superproject-working-tree"]);
  if (!isAbsolute(superproject)) return main;
  return join(await resolveProjectRoot(superproject), relative(canonical(superproject), main));
}

export type Selected =
  | { kind: "route"; target: Route }
  | { kind: "fallback"; target: Fallback };

export function selectTarget(
  root: string,
  settings: Pick<RoutingSettings, "routes" | "fallback">,
  home?: string,
): Selected | null {
  let best: { route: Route; length: number } | null = null;
  for (const route of settings.routes) {
    for (const path of route.paths) {
      // a relative path would depend on the daemon's working directory
      if (!isAbsolute(expandHome(path, home))) continue;
      const prefix = canonical(path, home);
      if (covers(prefix, root) && (!best || prefix.length > best.length)) {
        best = { route, length: prefix.length };
      }
    }
  }
  if (best) return { kind: "route", target: best.route };
  if (settings.fallback) return { kind: "fallback", target: settings.fallback };
  return null;
}

export async function routeForCwd(
  cwd: string,
  settings: Pick<RoutingSettings, "routes" | "fallback">,
  home?: string,
): Promise<Selected | null> {
  if (settings.routes.length === 0 && !settings.fallback) return null;
  // without rules every directory gets the fallback, so git is not needed
  const root = settings.routes.length === 0 ? cwd : await resolveProjectRoot(cwd);
  return selectTarget(root, settings, home);
}

// Best-effort match on the directory itself, for when git cannot be asked.
export function routeForDirectory(
  cwd: string,
  settings: Pick<RoutingSettings, "routes" | "fallback">,
  home?: string,
): Selected | null {
  return selectTarget(canonical(cwd), settings, home);
}

export function targetLabel(selected: Selected): string {
  return selected.kind === "route" ? selected.target.name : "fallback";
}

export type { Target };

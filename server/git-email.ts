import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git, GitError, hasDotGit, isPlainDirectory } from "./routing.js";

export interface EmailCheck {
  matches: boolean;
  current?: string;
  // A key that outranks user.email for commits and holds another address.
  override?: { key: string; value: string };
}

// Exit code 1 is how "git config" says the key is not set.
async function configValues(cwd: string, args: string[]): Promise<string[]> {
  try {
    return (await git(cwd, ["config", ...args])).split("\n");
  } catch (error) {
    if (error instanceof GitError && error.code === 1) return [];
    throw error;
  }
}

// The effective value, so includes and per-worktree config count.
async function effective(cwd: string, key: string): Promise<string | undefined> {
  const [value] = await configValues(cwd, ["--get", key]);
  return value || undefined;
}

// A linked worktree or checkout has ".git"; a bare repository is recognised by its contents.
function looksLikeRepository(cwd: string): boolean {
  if (hasDotGit(cwd)) return true;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const has = (name: string) => existsSync(join(dir, name));
    if (has("HEAD") && has("objects") && has("refs") && statSync(join(dir, "objects")).isDirectory()) return true;
    if (dirname(dir) === dir) return false;
  }
}

// Null outside a git repository, where there is nothing to check.
export async function checkGitEmail(cwd: string, expected: string): Promise<EmailCheck | null> {
  try {
    await git(cwd, ["rev-parse", "--git-common-dir"]);
  } catch (error) {
    // a failing git must not hold up a directory that shows no sign of a repository
    if (!existsSync(cwd) || !looksLikeRepository(cwd)) return null;
    // a repository without a git to ask cannot be verified, unlike a ".git" that leads nowhere
    if (isPlainDirectory(error) && error.code !== "ENOENT") return null;
    throw error;
  }
  const current = await effective(cwd, "user.email");
  let override: EmailCheck["override"];
  for (const key of ["author.email", "committer.email"]) {
    const value = await effective(cwd, key);
    if (value && value !== expected) {
      override = { key, value };
      break;
    }
  }
  return {
    matches: current === expected && !override,
    ...(current ? { current } : {}),
    ...(override ? { override } : {}),
  };
}

const queues = new Map<string, Promise<unknown>>();

// One writer per repository, so that a restore never brings back another writer's value.
async function oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
  queues.set(key, run);
  try {
    return await run;
  } finally {
    if (queues.get(key) === run) queues.delete(key);
  }
}

// Something outside this process may hold the config lock for a moment.
async function setLocal(cwd: string, args: string[]): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await git(cwd, ["config", "--local", ...args]);
      return;
    } catch (error) {
      if (attempt === 5 || !(error instanceof GitError && error.stderr.includes("could not lock"))) throw error;
      await new Promise((done) => setTimeout(done, attempt * 50));
    }
  }
}

async function write(cwd: string, expected: string): Promise<boolean> {
  const matches = async () => (await effective(cwd, "user.email")) === expected;
  if (await matches()) return true;
  const [previous] = await configValues(cwd, ["--local", "--get-all", "user.email"]);
  try {
    await setLocal(cwd, ["user.email", expected]);
  } catch (error) {
    if (await matches()) return true;
    throw error;
  }
  if (await matches()) return true;
  await setLocal(cwd, previous === undefined ? ["--unset", "user.email"] : ["user.email", previous]);
  return false;
}

// Writes the repository's own config; false, with that config restored, when the effective value does not follow.
export async function writeGitEmail(cwd: string, expected: string): Promise<boolean> {
  const common = realpathSync(resolve(cwd, await git(cwd, ["rev-parse", "--git-common-dir"])));
  return oneAtATime(common, () => write(cwd, expected));
}

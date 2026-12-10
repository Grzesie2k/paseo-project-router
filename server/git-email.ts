import { git, GitError, hasDotGit, isPlainDirectory } from "./routing.js";

export interface EmailCheck {
  matches: boolean;
  current?: string;
}

// Exit code 1 is how "git config" says the key is not set.
async function configValues(cwd: string, args: string[]): Promise<string[]> {
  try {
    return (await git(cwd, ["config", ...args, "user.email"])).split("\n");
  } catch (error) {
    if (error instanceof GitError && error.code === 1) return [];
    throw error;
  }
}

// The effective value, so includes and per-worktree config count.
async function effectiveEmail(cwd: string): Promise<string | undefined> {
  const [email] = await configValues(cwd, ["--get"]);
  return email || undefined;
}

// Null outside a git repository, where there is nothing to check.
export async function checkGitEmail(cwd: string, expected: string): Promise<EmailCheck | null> {
  try {
    await git(cwd, ["rev-parse", "--git-common-dir"]);
  } catch (error) {
    // a failing git must not hold up a directory that shows no sign of a repository
    if (isPlainDirectory(error) || !hasDotGit(cwd)) return null;
    throw error;
  }
  const current = await effectiveEmail(cwd);
  return { matches: current === expected, ...(current ? { current } : {}) };
}

// Writes the repository's own config; false, with that config restored, when the effective value does not follow.
export async function writeGitEmail(cwd: string, expected: string): Promise<boolean> {
  const before = await configValues(cwd, ["--local", "--get-all"]);
  try {
    await git(cwd, ["config", "--local", "user.email", expected]);
  } catch (error) {
    // another agent starting in the same repository may hold the lock and write the same value
    if ((await effectiveEmail(cwd)) === expected) return true;
    throw error;
  }
  if ((await effectiveEmail(cwd)) === expected) return true;
  const [previous] = before;
  const restore = previous === undefined ? ["--unset", "user.email"] : ["user.email", previous];
  await git(cwd, ["config", "--local", ...restore]);
  return false;
}

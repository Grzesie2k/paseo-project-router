import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { routeForCwd } from "../server/routing.js";
import { settingsSchema } from "../shared/settings.js";

let home: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "ignore",
  });

const settings = () =>
  settingsSchema.parse({
    routes: [
      { name: "acme", paths: ["~/work/acme"], profileId: "acme-profile" },
      { name: "acme-labs", paths: ["~/work/acme/labs"], profileId: "labs-profile" },
      { name: "oss", paths: ["~/oss"], profileId: "oss-profile" },
    ],
  });

const nameOf = async (cwd: string, s = settings()) => {
  const selected = await routeForCwd(cwd, s, home);
  return selected ? (selected.kind === "route" ? selected.target.name : "fallback") : null;
};

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "router-home-")));
  for (const dir of ["work/acme", "work/acme/labs/tool", "work/acme-other", "oss/lib", "scratch"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  git(join(home, "work/acme"), "init", "-q");
  git(join(home, "work/acme"), "commit", "-q", "--allow-empty", "-m", "init");
  git(join(home, "oss/lib"), "init", "-q");
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("routing", () => {
  it("routes a main repo by its path", async () => {
    expect(await nameOf(join(home, "work/acme"))).toBe("acme");
  });

  it("routes a worktree to the route of its main repo", async () => {
    const wt = join(home, "scratch/feature-wt");
    git(join(home, "work/acme"), "worktree", "add", "-q", "-b", "feature", wt);
    expect(await nameOf(wt)).toBe("acme");
  });

  it("routes a submodule by its checkout path, not by the superproject's git dir", async () => {
    const sub = join(home, "oss/sub-src");
    mkdirSync(sub, { recursive: true });
    git(sub, "init", "-q");
    git(sub, "commit", "-q", "--allow-empty", "-m", "init");
    git(join(home, "work/acme"), "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub");
    expect(await nameOf(join(home, "work/acme/vendor/sub"))).toBe("acme");
  });

  const rootRepo = (path: string) => {
    mkdirSync(path, { recursive: true });
    git(path, "init", "-q");
    git(path, "commit", "-q", "--allow-empty", "-m", "init");
  };

  it("routes a worktree of a submodule like the main checkout", async () => {
    const wt = join(home, "scratch/sub-wt");
    git(join(home, "work/acme/vendor/sub"), "worktree", "add", "-q", "-b", "sub-feature", wt);
    expect(await nameOf(wt)).toBe("acme");
  });

  it("routes a submodule inside a superproject worktree like the main checkout", async () => {
    git(join(home, "work/acme"), "commit", "-q", "-m", "add submodule");
    const wt = join(home, "scratch/super-wt");
    git(join(home, "work/acme"), "worktree", "add", "-q", "-b", "super-feature", wt);
    git(wt, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    expect(await nameOf(join(wt, "vendor/sub"))).toBe("acme");
  });

  it("routes a checkout with a separate git dir by the checkout", async () => {
    const checkout = join(home, "oss/separate");
    mkdirSync(checkout, { recursive: true });
    git(checkout, "init", "-q", "--separate-git-dir", join(home, "scratch/separate.git"));
    expect(await nameOf(checkout)).toBe("oss");
  });

  it("routes a worktree of a bare repository by the repository", async () => {
    const source = join(home, "scratch/bare-src");
    rootRepo(source);
    git(source, "clone", "-q", "--bare", source, join(home, "oss/bare.git"));
    const wt = join(home, "scratch/bare-wt");
    git(join(home, "oss/bare.git"), "worktree", "add", "-q", "-b", "w", wt);
    expect(await nameOf(wt)).toBe("oss");
  });

  it("ignores an inherited GIT_DIR", async () => {
    process.env.GIT_DIR = join(home, "oss/lib/.git");
    try {
      expect(await nameOf(join(home, "work/acme"))).toBe("acme");
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  it("reports a git failure instead of treating the directory as plain", async () => {
    const corrupt = join(home, "scratch/corrupt");
    mkdirSync(corrupt, { recursive: true });
    git(corrupt, "init", "-q");
    writeFileSync(join(corrupt, ".git/config"), "[broken\n");
    await expect(nameOf(corrupt)).rejects.toThrow(/git rev-parse failed/);
  });

  it.each(["garbage\n", "gitdir: /nonexistent/repo/.git/worktrees/x\n"])(
    "treats a directory with the broken gitfile %j as plain",
    async (content) => {
      const broken = join(home, "oss/orphan");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, ".git"), content);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await nameOf(broken)).toBe("oss");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("plain directory"));
      warn.mockRestore();
    },
  );

  it("treats every directory as plain without a git binary", async () => {
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await nameOf(join(home, "work/acme"))).toBe("acme");
      expect(warn).toHaveBeenCalled();
    } finally {
      process.env.PATH = path;
      warn.mockRestore();
    }
  });

  it("ignores relative rule paths", async () => {
    const s = settingsSchema.parse({ routes: [{ name: "rel", paths: ["."], profileId: "p" }] });
    expect(await nameOf(process.cwd(), s)).toBeNull();
  });

  it.skipIf(!existsSync(tmpdir().toUpperCase()))("matches a rule written in another letter case", async () => {
    const s = settingsSchema.parse({ routes: [{ name: "case", paths: ["~/Work/ACME"], profileId: "p" }] });
    expect(await nameOf(join(home, "work/acme"), s)).toBe("case");
  });

  it("returns null for a path outside every route without fallback", async () => {
    expect(await nameOf(join(home, "scratch"))).toBeNull();
  });

  it("uses the fallback for a path outside every route", async () => {
    const s = settingsSchema.parse({
      ...settings(),
      fallback: { profileId: "default-profile" },
    });
    expect(await nameOf(join(home, "scratch"), s)).toBe("fallback");
  });

  it("uses cwd when the directory is not in git", async () => {
    expect(await nameOf(join(home, "oss"))).toBe("oss");
    expect(await nameOf(join(home, "work/acme/labs/tool"))).toBe("acme");
  });

  it("picks the longest matching prefix", async () => {
    const tool = join(home, "work/acme/labs/tool");
    git(tool, "init", "-q");
    expect(await nameOf(tool)).toBe("acme-labs");
  });

  it("does not match a sibling that only shares a name prefix", async () => {
    expect(await nameOf(join(home, "work/acme-other"))).toBeNull();
  });

  it("is a no-op without routes and fallback", async () => {
    expect(await nameOf(join(home, "work/acme"), settingsSchema.parse({}))).toBeNull();
  });
});

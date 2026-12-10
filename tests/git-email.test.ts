import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { timelineLine } from "../shared/describe.js";
import { settingsSchema } from "../shared/settings.js";
import { writeGitEmail } from "../server/git-email.js";

const WANT = "want@example.com";
let dir: string;
let repo: string;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const local = () => {
  try {
    return git(repo, "config", "--local", "--get", "user.email");
  } catch {
    return undefined;
  }
};
const configText = () => readFileSync(join(repo, ".git/config"), "utf8");

// Neither the developer's global nor the system git config may be read or changed.
function stubGitEnv() {
  vi.stubEnv("HOME", dir);
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "xdg"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "gitconfig"));
  vi.stubEnv("PASEO_HOME", dir);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "router-email-"));
  stubGitEnv();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ daemon: { agentProfiles: [{ id: "p", provider: "good" }] } }));
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

type Hook = (input: any, context: { paseo: any }) => Promise<any>;
let state: any;
let hooks: Record<string, Hook>;
let notes: any[];

const paseo = {
  providers: { snapshot: async () => ({ entries: [] }) },
  agents: {
    ref: () => ({
      refresh: async () => ({}),
      timeline: { append: async (item: unknown) => void notes.push(item) },
    }),
  },
};

const use = (enforcement: string, extra: object = {}) => {
  state = {
    status: "ready",
    values: settingsSchema.parse({ enforcement, fallback: { profileId: "p", gitEmail: WANT, ...extra } }),
  };
};
const create = (provider = "good", cwd = repo) =>
  hooks.create!({ request: { config: { provider, cwd }, env: {} } }, { paseo });
const open = (extra: object = {}) =>
  hooks["agent.open.before"]!(
    { request: { agentId: "a", provider: "good", cwd: repo, reason: "resume", purpose: "interactive", env: {}, ...extra } },
    { paseo },
  );
const turn = () => hooks["agent.turn.before"]!({ agent: { id: "a" } }, { paseo });

beforeEach(() => {
  writeFileSync(join(dir, "gitconfig"), "");
  repo = mkdtempSync(join(dir, "repo-"));
  git(repo, "init", "-q");
  notes = [];
  hooks = {};
  contribute({
    registerSettings: () => ({ read: async () => state }),
    registerProvider: () => {},
    handle: () => {},
    before: (_name: string, hook: Hook) => (hooks.create = hook),
    addHook: (name: string, hook: Hook) => (hooks[name] = hook),
  } as never);
});

describe("provider mode", () => {
  it("sets a missing email on creation and notes it", async () => {
    use("provider");
    const result = await create();
    expect(local()).toBe(WANT);
    await hooks["agent.open.before"]!(
      { request: { agentId: "a", provider: "good", cwd: repo, reason: "create", purpose: "interactive", env: result.env } },
      { paseo },
    );
    await hooks["agent.create.after"]!({ agent: { id: "a" } }, { paseo });
    expect(notes).toHaveLength(1);
    expect(timelineLine(notes[0].data)).toContain(`git email set to ${WANT}`);
  });

  it("shows the effective value it overrode, also from an include", async () => {
    writeFileSync(join(dir, "included"), "[user]\n\temail = old@example.com\n");
    writeFileSync(join(dir, "gitconfig"), `[includeIf "gitdir:**/repo-*/.git"]\n\tpath = ${join(dir, "included")}\n`);
    use("provider");
    await open();
    expect(local()).toBe(WANT);
    expect(notes).toHaveLength(0);
    await turn();
    await turn();
    expect(notes).toHaveLength(1);
    expect(timelineLine(notes[0].data)).toContain(`${WANT} (was old@example.com)`);
  });

  it("writes nothing when the email already matches", async () => {
    writeFileSync(join(dir, "gitconfig"), `[user]\n\temail = ${WANT}\n`);
    use("provider");
    await create();
    expect(local()).toBeUndefined();
  });

  it("sets it for allowed and foreign providers alike", async () => {
    use("provider");
    await create("bad");
    expect(local()).toBe(WANT);
    git(repo, "config", "user.email", "old@example.com");
    await open({ provider: "bad" });
    expect(local()).toBe(WANT);
  });

  it("sets it when the profile is missing", async () => {
    use("provider", { profileId: "gone" });
    await create();
    expect(local()).toBe(WANT);
  });

  it("restores the config and says so when the value does not take effect", async () => {
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "config", "--worktree", "user.email", "tree@example.com");
    git(repo, "config", "--local", "user.email", "old@example.com");
    use("provider");
    await open();
    expect(local()).toBe("old@example.com");
    await turn();
    expect(timelineLine(notes[0].data)).toContain(`NOT set to ${WANT} (still tree@example.com)`);
  });
});

describe("block mode", () => {
  it("refuses a missing or different email without writing", async () => {
    use("block");
    const before = configText();
    await expect(create()).rejects.toThrow(`must be ${WANT}, but it is not set`);
    expect(configText()).toBe(before);
    git(repo, "config", "user.email", "old@example.com");
    await expect(create()).rejects.toThrow(`must be ${WANT}, but it is old@example.com`);
    await expect(open()).rejects.toThrow(/old@example.com/);
    expect(local()).toBe("old@example.com");
  });

  it("allows the expected email", async () => {
    git(repo, "config", "user.email", WANT);
    use("block");
    await expect(create()).resolves.toBeDefined();
    await expect(open()).resolves.toBeUndefined();
  });

  it("reports the provider first and leaves the config alone", async () => {
    use("block");
    await expect(create("bad")).rejects.toThrow(/Provider bad is not allowed/);
    await expect(open({ provider: "bad" })).rejects.toThrow(/Provider bad is not allowed/);
    expect(local()).toBeUndefined();
  });
});

describe("git is left alone", () => {
  it("when enforcement is off or no email is configured", async () => {
    use("off");
    await create();
    await open();
    use("provider", { gitEmail: undefined });
    await create();
    await open();
    expect(local()).toBeUndefined();
  });

  it("for history loads and the metadata provider", async () => {
    use("provider");
    await open({ purpose: "history" });
    await open({ provider: "metadata-router" });
    await create("metadata-router");
    expect(local()).toBeUndefined();
  });

  it("outside a repository", async () => {
    const plain = join(dir, "plain");
    mkdirSync(plain, { recursive: true });
    use("block");
    await expect(create("good", plain)).resolves.toBeDefined();
    use("provider");
    await expect(create("good", plain)).resolves.toBeDefined();
  });

  it("in a directory without a repository even when git itself fails", async () => {
    const plain = join(dir, "plain-broken");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(dir, "gitconfig"), "[broken\n");
    use("block");
    await expect(create("good", plain)).resolves.toBeDefined();
    await expect(open({ cwd: plain })).resolves.toBeUndefined();
    await expect(create()).rejects.toThrow(/cannot verify/);
  });

  it("when git cannot tell which repository a worktree belongs to", async () => {
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
    const tree = `${repo}-wt`;
    git(repo, "worktree", "add", "-q", "-b", "w", tree);
    writeFileSync(join(repo, ".git/config"), "[broken\n");
    state = {
      status: "ready",
      values: settingsSchema.parse({
        enforcement: "block",
        routes: [{ name: "r", paths: ["/elsewhere"], profileId: "p", gitEmail: WANT }],
      }),
    };
    await expect(create("good", tree)).rejects.toThrow(/cannot verify/);
    expect(configText()).toBe("[broken\n");
  });
});

const commit = (cwd: string) =>
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");

describe("author.email and committer.email", () => {
  for (const key of ["author.email", "committer.email"]) {
    it(`${key} is refused by block and reported by provider`, async () => {
      git(repo, "config", "user.email", "old@example.com");
      git(repo, "config", key, "other@example.com");
      use("block");
      await expect(create()).rejects.toThrow(`Git ${key} in this project (fallback) must be ${WANT}, but it is other@example.com`);
      use("provider");
      await open();
      expect(local()).toBe(WANT);
      await turn();
      expect(timelineLine(notes[0].data)).toContain(`NOT set to ${WANT}: ${key} is other@example.com; user.email set (was old@example.com)`);
    });
  }
});

describe("shared and nested repositories", () => {
  it("writes the shared config from a linked worktree", async () => {
    commit(repo);
    const tree = `${repo}-wt`;
    git(repo, "worktree", "add", "-q", "-b", "w", tree);
    use("provider");
    await create("good", tree);
    expect(local()).toBe(WANT);
  });

  it("writes only the submodule's config in a submodule", async () => {
    const source = mkdtempSync(join(dir, "source-"));
    git(source, "init", "-q");
    commit(source);
    git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "sub");
    use("provider");
    await create("good", join(repo, "sub"));
    expect(git(join(repo, "sub"), "config", "--local", "user.email")).toBe(WANT);
    expect(local()).toBeUndefined();
  });

  it("restores the original value after concurrent writes that do not take effect", async () => {
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "config", "--worktree", "user.email", "tree@example.com");
    git(repo, "config", "--local", "user.email", "old@example.com");
    const results = await Promise.all(Array.from({ length: 5 }, () => writeGitEmail(repo, WANT)));
    expect(results).toEqual([false, false, false, false, false]);
    expect(local()).toBe("old@example.com");
  });

  it("waits for a config lock to be released", async () => {
    const lock = join(repo, ".git/config.lock");
    writeFileSync(lock, "");
    setTimeout(() => rmSync(lock), 80);
    await expect(writeGitEmail(repo, WANT)).resolves.toBe(true);
  });
});

describe("a repository git cannot be asked about", () => {
  it("is refused by block when git cannot be run", async () => {
    use("block");
    vi.stubEnv("PATH", join(dir, "no-such"));
    try {
      await expect(create()).rejects.toThrow(/cannot verify/);
    } finally {
      vi.unstubAllEnvs();
      stubGitEnv();
    }
  });

  it("is refused by block when bare and broken", async () => {
    const bare = mkdtempSync(join(dir, "bare-"));
    git(bare, "init", "-q", "--bare");
    writeFileSync(join(bare, "config"), "[broken\n");
    use("block");
    await expect(create("good", bare)).rejects.toThrow(/cannot verify/);
  });
});

describe("opening an agent", () => {
  it.each(["import", "refresh", "create"])("refuses a missing email on %s, also after a provider switch", async (reason) => {
    use("block");
    await expect(open({ reason })).rejects.toThrow(/is not set/);
  });

  it.each(["import", "refresh"])("sets the email on %s", async (reason) => {
    use("provider");
    await open({ reason });
    expect(local()).toBe(WANT);
  });

  it("drops an unsent failure that a later opening resolved", async () => {
    git(repo, "config", "author.email", "other@example.com");
    git(repo, "config", "user.email", WANT);
    use("provider");
    await open();
    git(repo, "config", "--unset", "author.email");
    await open();
    await turn();
    expect(notes).toEqual([]);
  });
});

describe("routes", () => {
  const routed = (gitEmail?: string) => ({
    status: "ready",
    values: settingsSchema.parse({
      enforcement: "provider",
      routes: [{ name: "r", paths: [repo], profileId: "p", gitEmail }],
      fallback: { profileId: "p", gitEmail: WANT },
    }),
  });

  it("use their own email, not the fallback's", async () => {
    state = routed();
    await create();
    expect(local()).toBeUndefined();
    state = routed("route@example.com");
    await create();
    expect(local()).toBe("route@example.com");
  });
});

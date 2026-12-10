import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { timelineLine } from "../shared/describe.js";
import { settingsSchema } from "../shared/settings.js";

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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "router-email-"));
  // Neither the developer's global nor the system git config may be read or changed.
  vi.stubEnv("HOME", dir);
  vi.stubEnv("XDG_CONFIG_HOME", join(dir, "xdg"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "gitconfig"));
  vi.stubEnv("PASEO_HOME", dir);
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

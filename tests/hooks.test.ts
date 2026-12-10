import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server.js";
import { settingsSchema } from "../shared/settings.js";

const TOKEN = "PASEO_PROJECT_ROUTER_TOKEN";
let dir: string;
const previousHome = process.env.PASEO_HOME;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "router-hooks-"));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ daemon: { agentProfiles: [{ id: "p", name: "Work", provider: "good", options: { sandbox: "ro" } }] } }),
  );
  process.env.PASEO_HOME = dir;
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
});

type Hook = (input: { request: any }, context: { paseo: any }) => Promise<any>;

let state: any;
let existing: Set<string>;
let create: Hook;
let describeAgent: (input: { agentId: string }) => Promise<{ info: unknown }>;
let open: Hook;

const ready = (enforcement: string) => ({
  status: "ready",
  values: settingsSchema.parse({ enforcement, fallback: { profileId: "p" } }),
});

const paseo = {
  providers: { snapshot: async () => ({ entries: [] }) },
  agents: { ref: (id: string) => ({ refresh: async () => (existing.has(id) ? {} : null) }) },
};

beforeEach(() => {
  existing = new Set();
  contribute({
    registerSettings: () => ({ read: async () => state }),
    registerProvider: () => {},
    handle: (rpc: { name: string }, handler: typeof describeAgent) => {
      if (rpc.name === "routing.describe-agent") describeAgent = handler;
    },
    before: (_name: string, hook: Hook) => (create = hook),
    addHook: (name: string, hook: Hook) => {
      if (name === "agent.open.before") open = hook;
    },
  } as never);
});

const createRequest = (provider: string) => ({ config: { provider, cwd: dir }, env: {} });
const openRequest = (extra: object) => ({
  agentId: "a",
  provider: "bad",
  cwd: dir,
  reason: "create",
  purpose: "interactive",
  env: {},
  ...extra,
});

describe("agent.create", () => {
  it("switches the provider and applies the profile options", async () => {
    state = ready("provider");
    const result = await create({ request: createRequest("bad") }, { paseo });
    expect(result.config).toMatchObject({ provider: "good", providerOptions: { sandbox: "ro" } });
    expect(result.env[TOKEN]).toBeDefined();
  });

  it("blocks a foreign provider in block mode", async () => {
    state = ready("block");
    await expect(create({ request: createRequest("bad") }, { paseo })).rejects.toThrow(/not allowed/);
  });

  it("does nothing when enforcement is off", async () => {
    state = ready("off");
    await expect(create({ request: createRequest("bad") }, { paseo })).resolves.toBeUndefined();
  });

  it("keeps blocking when settings turn invalid after block mode", async () => {
    state = ready("block");
    await expect(create({ request: createRequest("good") }, { paseo })).resolves.toBeDefined();
    state = { status: "invalid", error: "newer version" };
    await expect(create({ request: createRequest("good") }, { paseo })).rejects.toThrow(/cannot read its settings/);
  });

  it("does not block when the mode was never known", async () => {
    state = { status: "invalid", error: "broken" };
    await expect(create({ request: createRequest("bad") }, { paseo })).resolves.toBeUndefined();
  });
});

describe("agent.open.before", () => {
  it("claims the creation token and strips it", async () => {
    state = ready("provider");
    const created = await create({ request: createRequest("bad") }, { paseo });
    const result = await open({ request: openRequest({ provider: "good", env: created.env }) }, { paseo });
    expect(result.env).not.toHaveProperty(TOKEN);
  });

  it("keeps the route record across resume and drops it on a provider switch", async () => {
    state = ready("provider");
    const created = await create({ request: createRequest("bad") }, { paseo });
    await open({ request: openRequest({ provider: "good", env: created.env }) }, { paseo });
    await open({ request: openRequest({ provider: "good", reason: "resume" }) }, { paseo });
    expect((await describeAgent({ agentId: "a" })).info).not.toBeNull();
    existing.add("a");
    await open({ request: openRequest({}) }, { paseo });
    expect((await describeAgent({ agentId: "a" })).info).toBeNull();
  });

  it("blocks a provider switch of an existing agent", async () => {
    state = ready("block");
    existing.add("a");
    await expect(open({ request: openRequest({ env: { [TOKEN]: "stale" } }) }, { paseo })).rejects.toThrow(/not allowed/);
  });

  it.each(["import", "resume", "refresh"])("blocks %s on a foreign provider", async (reason) => {
    state = ready("block");
    await expect(open({ request: openRequest({ reason }) }, { paseo })).rejects.toThrow(/not allowed/);
  });

  it("leaves agents that are not listed yet to agent.create", async () => {
    state = ready("block");
    await expect(open({ request: openRequest({}) }, { paseo })).resolves.toBeUndefined();
  });

  it("allows history loads and allowed providers, and only warns in provider mode", async () => {
    state = ready("block");
    await expect(open({ request: openRequest({ reason: "resume", purpose: "history" }) }, { paseo })).resolves.toBeUndefined();
    await expect(open({ request: openRequest({ reason: "resume", provider: "good" }) }, { paseo })).resolves.toBeUndefined();
    state = ready("provider");
    await expect(open({ request: openRequest({ reason: "resume" }) }, { paseo })).resolves.toBeUndefined();
  });
});

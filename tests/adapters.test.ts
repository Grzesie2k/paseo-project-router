import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildInvocation, isSupportedForMetadata, resolveAdapter, runInvocation } from "../server/adapters.js";

const providers = {
  claude: { env: { CONFIG: "/a" } },
  "claude-team": { extends: "claude", env: { CONFIG: "/b" } },
  opencode: { command: ["my-oc"] },
  codex: {},
};

describe("adapters", () => {
  it("resolves claude and extending providers with their env", () => {
    expect(resolveAdapter("claude", providers)).toEqual({ kind: "claude", command: "claude", prefixArgs: [], env: { CONFIG: "/a" } });
    expect(resolveAdapter("claude-team", providers)?.env).toEqual({ CONFIG: "/b" });
  });

  it("uses the configured opencode command", () => {
    const adapter = resolveAdapter("opencode", providers)!;
    expect(buildInvocation(adapter, "vendor/model", "hi")).toMatchObject({
      command: "my-oc",
      args: ["run", "-m", "vendor/model"],
      stdin: "hi",
    });
  });

  it("keeps the arguments of a multi-word command", () => {
    const adapter = resolveAdapter("claude", { claude: { command: ["docker", "run", "-i", "img", "claude"] } })!;
    expect(buildInvocation(adapter, undefined, "hi")).toMatchObject({
      command: "docker",
      args: expect.arrayContaining(["run", "-i", "img", "claude", "-p"]),
    });
  });

  it("builds a claude invocation", () => {
    const adapter = resolveAdapter("claude", providers)!;
    expect(buildInvocation(adapter, "some-model", "hi").args).toEqual([
      "-p", "--model", "some-model",
      "--tools", "", "--strict-mcp-config", "--no-session-persistence",
      "--settings", '{"disableAllHooks":true}',
    ]);
  });

  it("denies every opencode permission and keeps other overrides", () => {
    const adapter = resolveAdapter("opencode", { opencode: { env: { OPENCODE_CONFIG_CONTENT: '{"theme":"x"}' } } })!;
    const invocation = buildInvocation(adapter, undefined, "hi");
    expect(JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ theme: "x", permission: { "*": "deny" } });
    expect(JSON.parse(invocation.files!["opencode.json"]!)).toEqual({ permission: { "*": "deny" } });
  });

  it("marks other providers unsupported", () => {
    expect(isSupportedForMetadata("codex", providers)).toBe(false);
    expect(isSupportedForMetadata("unknown", providers)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("runInvocation", () => {
  const sh = (script: string) => ({ command: "sh", args: ["-c", script], env: {}, stdin: "" });

  it("runs in an empty directory that is removed afterwards", async () => {
    const out = await runInvocation({ ...sh("pwd; ls"), files: { "opencode.json": "{}" } }, {});
    const [dir, ...files] = out.split("\n");
    expect(files).toEqual(["opencode.json"]);
    expect(existsSync(dir!)).toBe(false);
  });

  it("kills the whole process tree on timeout", async () => {
    const started = Date.now();
    await expect(runInvocation(sh("sleep 20; echo late"), { timeoutMs: 200 })).rejects.toThrow(/timed out after 200 ms/);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("escalates when SIGTERM is ignored", async () => {
    await expect(runInvocation(sh("trap '' TERM; sleep 20"), { timeoutMs: 200 })).rejects.toThrow(/timed out/);
  }, 10_000);

  it("stops on abort", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    await expect(runInvocation(sh("sleep 20"), { signal: abort.signal })).rejects.toThrow(/cancelled/);
  });

  it("decodes characters split across chunks", async () => {
    // the two bytes of "ł" arrive separately
    await expect(runInvocation(sh("printf '\\305'; sleep 0.1; printf '\\202'"), {})).resolves.toBe("ł");
  });
});

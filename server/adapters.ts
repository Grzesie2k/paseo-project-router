import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEntry } from "./paseo-config.js";

export type AdapterKind = "claude" | "opencode";

export interface Adapter {
  kind: AdapterKind;
  command: string;
  prefixArgs: string[];
  env: Record<string, string>;
}

export interface Invocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin: string;
  files?: Record<string, string>;
}

const ROOT_KINDS: Record<string, AdapterKind> = { claude: "claude", opencode: "opencode" };

// Follows `extends` to a built-in root; the nearest command and the merged env win.
export function resolveAdapter(
  providerId: string,
  providers: Record<string, ProviderEntry>,
): Adapter | null {
  const chain: string[] = [];
  let current: string | undefined = providerId;
  while (current && !chain.includes(current)) {
    chain.push(current);
    if (ROOT_KINDS[current] && !providers[current]?.extends) break;
    current = providers[current]?.extends ?? undefined;
  }
  const root = chain[chain.length - 1];
  const kind = root ? ROOT_KINDS[root] : undefined;
  if (!kind || providers[root]?.extends) return null;

  let command: string[] | undefined;
  const env: Record<string, string> = {};
  for (const id of [...chain].reverse()) {
    const entry = providers[id];
    if (entry?.env) Object.assign(env, entry.env);
  }
  for (const id of chain) {
    const configured = providers[id]?.command;
    if (configured?.length) {
      command = configured;
      break;
    }
  }
  const [executable = kind, ...prefixArgs] = command ?? [];
  return { kind, command: executable, prefixArgs, env };
}

export function isSupportedForMetadata(
  providerId: string,
  providers: Record<string, ProviderEntry>,
): boolean {
  return resolveAdapter(providerId, providers) !== null;
}

// The prompt carries untrusted repository content, so claude gets no tools, hooks or MCP servers.
const CLAUDE_LOCKDOWN = [
  "--tools",
  "",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
];
// opencode is only denied permissions; its global MCP servers and plugins still load.
const OPENCODE_DENY_ALL = { "*": "deny" };

function opencodeConfig(existing: string | undefined): string {
  let config: object = {};
  try {
    if (existing) config = JSON.parse(existing) as object;
  } catch {
    // an unreadable override is replaced rather than left without the permission block
  }
  return JSON.stringify({ ...config, permission: OPENCODE_DENY_ALL });
}

export function buildInvocation(adapter: Adapter, model: string | undefined, prompt: string): Invocation {
  const env = { ...adapter.env };
  if (adapter.kind === "claude") {
    return {
      command: adapter.command,
      args: [...adapter.prefixArgs, "-p", ...(model ? ["--model", model] : []), ...CLAUDE_LOCKDOWN],
      env,
      stdin: prompt,
    };
  }
  env.OPENCODE_CONFIG_CONTENT = opencodeConfig(env.OPENCODE_CONFIG_CONTENT ?? process.env.OPENCODE_CONFIG_CONTENT);
  return {
    command: adapter.command,
    args: [...adapter.prefixArgs, "run", ...(model ? ["-m", model] : [])],
    env,
    stdin: prompt,
    // A background opencode service does not see our env, but it does read the directory's config.
    files: { "opencode.json": JSON.stringify({ permission: OPENCODE_DENY_ALL }) },
  };
}

const KILL_GRACE_MS = 2_000;

// Runs in an empty directory unless told otherwise, so no project configuration is picked up.
export async function runInvocation(
  invocation: Invocation,
  options: { cwd?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  const sandbox = options.cwd ? null : await mkdtemp(join(tmpdir(), "paseo-metadata-"));
  try {
    const cwd = options.cwd ?? sandbox!;
    for (const [name, content] of Object.entries(invocation.files ?? {})) {
      if (sandbox) await writeFile(join(sandbox, name), content);
    }
    return await runProcess(invocation, cwd, options);
  } finally {
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  }
}

function runProcess(
  invocation: Invocation,
  cwd: string,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new Error(`${invocation.command} was cancelled`));
    const group = process.platform !== "win32";
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env: { ...process.env, ...invocation.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: group,
    });
    const timeoutMs = options.timeoutMs ?? 120_000;
    let stdout = "";
    let stderr = "";
    let stopReason: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const kill = (signal: NodeJS.Signals) => {
      try {
        if (group && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // already gone
      }
    };
    const stop = (reason: string) => {
      if (stopReason) return;
      stopReason = reason;
      kill("SIGTERM");
      killTimer = setTimeout(() => {
        kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      }, KILL_GRACE_MS);
    };
    const onAbort = () => stop("was cancelled");
    const timer = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      cleanup();
      if (stopReason) {
        // descendants that ignored SIGTERM must not outlive the run
        kill("SIGKILL");
        reject(new Error(`${invocation.command} ${stopReason}`));
      } else if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${invocation.command} exited with code ${code}: ${stderr.trim().slice(0, 500)}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(invocation.stdin);
  });
}

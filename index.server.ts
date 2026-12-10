import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { describeAgent, listChoices } from "./shared/rpc.js";
import { blockMessage, emailBlockMessage, matchPending, noteText, prunePending, type PendingRoute, type RouteInfo } from "./shared/describe.js";
import { routingSettings, type RoutingSettings } from "./shared/settings.js";
import { buildChoices } from "./server/choices.js";
import { checkGitEmail, writeGitEmail } from "./server/git-email.js";
import { createMetadataProvider, METADATA_PROVIDER_ID } from "./server/metadata-provider.js";
import { loadPaseoConfig, readPaseoConfig, type PaseoConfigView } from "./server/paseo-config.js";
import { allowedProvidersFor, decide } from "./server/policy.js";
import { mayBelongElsewhere, routeForCwd, routeForDirectory, targetLabel, type Selected } from "./server/routing.js";

const ROUTE_TOKEN_ENV = "PASEO_PROJECT_ROUTER_TOKEN";
const SNAPSHOT_MAX_AGE_MS = 30_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(routingSettings);

  async function currentSettings() {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`Invalid routing settings: ${state.error}`);
    return state.values;
  }

  let snapshotCache: { at: number; entries: Parameters<typeof buildChoices>[1] } | null = null;

  async function loadChoices(paseo: PaseoApi, config?: PaseoConfigView, maxAgeMs = 0) {
    const now = Date.now();
    if (!snapshotCache || now - snapshotCache.at >= maxAgeMs) {
      const entries = await paseo.providers
        .snapshot()
        .then((result) => result.entries)
        .catch(() => []);
      snapshotCache = { at: now, entries };
    }
    return buildChoices(config ?? (await readPaseoConfig()), snapshotCache.entries);
  }

  server.handle(listChoices, (_input, { paseo }) => loadChoices(paseo));

  // Routes chosen at creation time are tagged with a token in the request env; the session open claims it.
  let pending: PendingRoute[] = [];
  // Kept across close so a resumed agent still has its pill.
  const byAgent = new Map<string, { info: RouteInfo; provider: string }>();

  const unsentNotes = new Map<string, RouteInfo>();

  server.handle(describeAgent, async ({ agentId }) => ({ info: byAgent.get(agentId)?.info ?? null }));

  server.registerProvider(
    createMetadataProvider({
      getSettings: currentSettings,
      log: (message) => console.info(`[project-router] ${message}`),
    }),
  );

  let lastMode: RoutingSettings["enforcement"] | null = null;

  // Null when there is nothing to enforce.
  async function activeSettings(): Promise<(RoutingSettings & { enforcement: "provider" | "block" }) | null> {
    const state = await settings.read();
    if (state.status !== "ready") {
      console.warn(`[project-router] invalid routing settings: ${state.error}`);
      if (lastMode === "block") throw new Error(`Project router cannot read its settings: ${state.error}`);
      return null;
    }
    lastMode = state.values.enforcement;
    const { enforcement } = state.values;
    return enforcement === "off" ? null : { ...state.values, enforcement };
  }

  const reachableTargets = (values: RoutingSettings) => [
    ...values.routes.filter((r) => r.paths.length > 0),
    ...(values.fallback ? [values.fallback] : []),
  ];

  // Whether any rule the repository could lead to might ask for another email.
  async function someEmailMayDiffer(values: RoutingSettings, cwd: string): Promise<boolean> {
    for (const { gitEmail } of reachableTargets(values)) {
      if (!gitEmail) continue;
      const check = await checkGitEmail(cwd, gitEmail).catch(() => ({ matches: false }));
      if (check && !check.matches) return true;
    }
    return false;
  }

  // Whether any rule the repository could lead to might disallow the provider.
  async function someRuleMayForbid(values: RoutingSettings, provider: string): Promise<boolean> {
    const targets = reachableTargets(values);
    const config = await loadPaseoConfig().catch(() => null);
    return targets.some((target) => {
      const profile = config?.profiles.find((p) => p.id === target.profileId);
      return !profile || !allowedProvidersFor(target, profile).includes(provider);
    });
  }

  interface Rule {
    selected: Selected;
    route: string;
    fallback: boolean;
    certain: boolean;
    config?: PaseoConfigView;
    profile?: PaseoConfigView["profiles"][number];
  }

  // The rule and profile for a directory; throws in block mode when they cannot be established.
  // Without a profile only the git email of the rule can be applied.
  async function findRule(cwd: string, provider: string, values: RoutingSettings & { enforcement: "provider" | "block" }) {
    const refuse = (reason: string) => {
      console.warn(`[project-router] ${reason}`);
      if (values.enforcement === "block") throw new Error(`Project router cannot verify ${reason}`);
    };

    let selected: Selected | null;
    // False when the directory may belong to a repository, and so a rule, that git could not name.
    let certain = true;
    try {
      selected = await routeForCwd(cwd, values);
    } catch (error) {
      const reason = `the route for ${cwd}: ${error instanceof Error ? error.message : String(error)}`;
      certain = !mayBelongElsewhere(cwd);
      const matters = !certain && ((await someRuleMayForbid(values, provider)) || (await someEmailMayDiffer(values, cwd)));
      if (matters) refuse(reason);
      else console.warn(`[project-router] using the directory itself, cannot verify ${reason}`);
      selected = routeForDirectory(cwd, values);
    }
    if (!selected) return null;
    const route = targetLabel(selected);
    const base: Rule = { selected, route, fallback: selected.kind === "fallback", certain };

    let config: PaseoConfigView;
    try {
      config = await loadPaseoConfig();
    } catch (error) {
      refuse(`route ${route}: cannot read Paseo config (${error instanceof Error ? error.message : String(error)})`);
      return base;
    }
    const profile = config.profiles.find((p) => p.id === selected.target.profileId);
    if (!profile) {
      refuse(`route ${route}: profile "${selected.target.profileId}" not found`);
      return base;
    }
    return { ...base, config, profile };
  }

  async function describeRule(paseo: PaseoApi, rule: NonNullable<Awaited<ReturnType<typeof findRule>>>) {
    if (!rule.profile) return { label: (id: string) => id, profileName: rule.selected.target.profileId };
    const choices = await loadChoices(paseo, rule.config, SNAPSHOT_MAX_AGE_MS);
    return {
      label: (id: string) => choices.providers.find((p) => p.id === id)?.label ?? id,
      profileName: choices.profiles.find((p) => p.id === rule.profile!.id)?.name ?? rule.profile.id,
    };
  }

  // Throws in block mode on any other email; in provider mode writes it and reports what was done.
  async function enforceGitEmail(
    cwd: string,
    mode: "provider" | "block",
    rule: NonNullable<Awaited<ReturnType<typeof findRule>>>,
  ): Promise<RouteInfo["gitEmail"]> {
    const expected = rule.selected.target.gitEmail;
    if (!expected) return;
    const where = `route ${rule.route}`;
    let current: string | undefined;
    let override: { key: string; value: string } | undefined;
    // Whether user.email now holds the expected address because of this call.
    let written = false;
    try {
      const check = await checkGitEmail(cwd, expected);
      if (!check || check.matches) return;
      ({ current, override } = check);
      if (mode === "provider" && rule.certain && current !== expected) {
        written = await writeGitEmail(cwd, expected);
        if (written) console.info(`[project-router] ${where}: git user.email ${current ?? "(unset)"} -> ${expected} in ${cwd}`);
        else console.warn(`[project-router] ${where}: git user.email in ${cwd} is still not ${expected} after writing it`);
      }
    } catch (error) {
      const reason = `git user.email in ${cwd}: ${error instanceof Error ? error.message : String(error)}`;
      console.warn(`[project-router] ${where}: cannot enforce ${reason}`);
      if (mode === "block") throw new Error(`Project router cannot verify ${where}: ${reason}`);
      return { expected, previous: current, failed: true };
    }
    if (mode === "block") {
      const message = emailBlockMessage(expected, override?.value ?? current, rule.route, rule.fallback, override?.key);
      console.info(`[project-router] ${message}`);
      throw new Error(message);
    }
    if (override) console.warn(`[project-router] ${where}: ${override.key} in ${cwd} overrides user.email`);
    return { expected, previous: current, ...(written ? {} : { failed: true }), ...(override ? { override } : {}) };
  }

  server.before("agent.create", async ({ request }, { paseo }) => {
    if (request.config.provider === METADATA_PROVIDER_ID) return;
    const values = await activeSettings();
    if (!values) return;
    const rule = await findRule(request.config.cwd, request.config.provider, values);
    if (!rule) return;
    const { selected, route, fallback, profile } = rule;
    const { label, profileName } = await describeRule(paseo, rule);

    const decision = profile
      ? decide(values.enforcement, request.config, selected.target, profile)
      : ({ action: "allow" } as const);
    // Refused before git is touched.
    if (decision.action === "block") {
      console.info(`[project-router] route ${route}: blocked ${request.config.provider}`);
      throw new Error(blockMessage(label(request.config.provider), route, fallback, profileName));
    }

    const gitEmail = await enforceGitEmail(request.config.cwd, values.enforcement, rule);
    // Without a profile there is nothing to report unless git was involved.
    if (!profile && !gitEmail) return;

    const next = decision.action === "switch" ? decision.config : request.config;
    const info: RouteInfo = {
      route,
      fallback,
      profile: profileName,
      provider: label(next.provider),
      ...(decision.action === "switch" ? { switchedFrom: label(request.config.provider) } : {}),
      ...(gitEmail ? { gitEmail } : {}),
    };
    const now = Date.now();
    const token = randomUUID();
    pending = [...prunePending(pending, now), { token, at: now, info }];

    if (decision.action === "switch") {
      console.info(`[project-router] route ${route}: ${request.config.provider} -> ${next.provider}`);
    }
    return { ...request, config: next, env: { ...request.env, [ROUTE_TOKEN_ENV]: token } };
  });

  // Daemon-internal agents are opened without ever being listed, so only a listed one counts.
  async function agentExists(paseo: PaseoApi, agentId: string): Promise<boolean> {
    try {
      return (await paseo.agents.ref(agentId).refresh()) !== null;
    } catch (error) {
      console.warn(`[project-router] cannot look up agent ${agentId}: ${String(error)}`);
      return true;
    }
  }

  // Provider switch, import, resume and reload skip agent.create, and the provider cannot be changed here.
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    const { [ROUTE_TOKEN_ENV]: token, ...env } = request.env;
    const stripped = token === undefined ? undefined : { ...request, env };
    const hit = token === undefined ? undefined : matchPending(pending, token, Date.now());
    if (hit && request.reason === "create") {
      pending = pending.filter((p) => p !== hit);
      byAgent.set(request.agentId, { info: hit.info, provider: request.provider });
      return stripped;
    }

    if (request.purpose === "history" || request.provider === METADATA_PROVIDER_ID) return stripped;
    // This opening checks again, so an older failure must not be reported after it.
    if (unsentNotes.get(request.agentId)?.gitEmail?.failed) unsentNotes.delete(request.agentId);
    // The record describes the provider the agent was created on.
    const known = byAgent.get(request.agentId);
    if (known && known.provider !== request.provider) byAgent.delete(request.agentId);
    // "create" for an agent that does not exist yet was already judged by agent.create
    if (request.reason === "create" && !(await agentExists(paseo, request.agentId))) return stripped;
    const values = await activeSettings();
    if (!values) return stripped;
    const rule = await findRule(request.cwd, request.provider, values);
    if (!rule) return stripped;

    if (rule.profile && !allowedProvidersFor(rule.selected.target, rule.profile).includes(request.provider)) {
      const { label, profileName } = await describeRule(paseo, rule);
      const message = blockMessage(label(request.provider), rule.route, rule.fallback, profileName);
      console.warn(`[project-router] ${request.reason}: ${message}`);
      if (values.enforcement === "block") throw new Error(message);
    }

    const gitEmail = await enforceGitEmail(request.cwd, values.enforcement, rule);
    if (gitEmail) {
      const { label, profileName } = await describeRule(paseo, rule);
      const info = { route: rule.route, fallback: rule.fallback, profile: profileName, provider: label(request.provider), gitEmail };
      unsentNotes.set(request.agentId, info);
    }
    return stripped;
  });

  async function appendNote(paseo: PaseoApi, agentId: string, id: string, info: RouteInfo): Promise<boolean> {
    try {
      await paseo.agents
        .ref(agentId)
        .timeline.append({ type: "plugin", id, kind: "route-note", version: 1, data: { ...info, text: noteText(info) } });
      return true;
    } catch (error) {
      console.warn(`[project-router] timeline note failed: ${String(error)}`);
      return false;
    }
  }

  // An agent being opened may not take timeline items yet, so these wait for a later hook.
  async function sendUnsentNote(paseo: PaseoApi, agentId: string) {
    const info = unsentNotes.get(agentId);
    if (!info) return;
    unsentNotes.delete(agentId);
    const sent = await appendNote(paseo, agentId, `git-note-${agentId}-${Date.now()}`, info);
    if (!sent && !unsentNotes.has(agentId)) unsentNotes.set(agentId, info);
  }

  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const info = byAgent.get(agent.id)?.info;
    if (info) await appendNote(paseo, agent.id, `route-note-${agent.id}`, info);
    await sendUnsentNote(paseo, agent.id);
  });

  server.addHook("agent.turn.before", async ({ agent }, { paseo }) => sendUnsentNote(paseo, agent.id));

  return () => {};
}

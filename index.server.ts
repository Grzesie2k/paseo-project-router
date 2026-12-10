import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { describeAgent, listChoices } from "./shared/rpc.js";
import { blockMessage, matchPending, noteText, prunePending, type PendingRoute, type RouteInfo } from "./shared/describe.js";
import { routingSettings, type RoutingSettings } from "./shared/settings.js";
import { buildChoices } from "./server/choices.js";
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

  // Whether any rule the repository could lead to might disallow the provider.
  async function someRuleMayForbid(values: RoutingSettings, provider: string): Promise<boolean> {
    const targets = [...values.routes.filter((r) => r.paths.length > 0), ...(values.fallback ? [values.fallback] : [])];
    const config = await loadPaseoConfig().catch(() => null);
    return targets.some((target) => {
      const profile = config?.profiles.find((p) => p.id === target.profileId);
      return !profile || !allowedProvidersFor(target, profile).includes(provider);
    });
  }

  // The rule and profile for a directory; throws in block mode when they cannot be established.
  async function findRule(cwd: string, provider: string, values: RoutingSettings & { enforcement: "provider" | "block" }) {
    const refuse = (reason: string) => {
      console.warn(`[project-router] ${reason}`);
      if (values.enforcement === "block") throw new Error(`Project router cannot verify ${reason}`);
    };

    let selected: Selected | null;
    try {
      selected = await routeForCwd(cwd, values);
    } catch (error) {
      const reason = `the route for ${cwd}: ${error instanceof Error ? error.message : String(error)}`;
      if (mayBelongElsewhere(cwd) && (await someRuleMayForbid(values, provider))) refuse(reason);
      else console.warn(`[project-router] using the directory itself, cannot verify ${reason}`);
      selected = routeForDirectory(cwd, values);
    }
    if (!selected) return null;
    const route = targetLabel(selected);

    let config: PaseoConfigView;
    try {
      config = await loadPaseoConfig();
    } catch (error) {
      refuse(`route ${route}: cannot read Paseo config (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
    const profile = config.profiles.find((p) => p.id === selected.target.profileId);
    if (!profile) {
      refuse(`route ${route}: profile "${selected.target.profileId}" not found`);
      return null;
    }
    return { selected, route, fallback: selected.kind === "fallback", config, profile };
  }

  async function describeRule(paseo: PaseoApi, rule: NonNullable<Awaited<ReturnType<typeof findRule>>>) {
    const choices = await loadChoices(paseo, rule.config, SNAPSHOT_MAX_AGE_MS);
    return {
      label: (id: string) => choices.providers.find((p) => p.id === id)?.label ?? id,
      profileName: choices.profiles.find((p) => p.id === rule.profile.id)?.name ?? rule.profile.id,
    };
  }

  server.before("agent.create", async ({ request }, { paseo }) => {
    if (request.config.provider === METADATA_PROVIDER_ID) return;
    const values = await activeSettings();
    if (!values) return;
    const rule = await findRule(request.config.cwd, request.config.provider, values);
    if (!rule) return;
    const { selected, route, fallback, profile } = rule;
    const { label, profileName } = await describeRule(paseo, rule);

    const decision = decide(values.enforcement, request.config, selected.target, profile);
    if (decision.action === "block") {
      console.info(`[project-router] route ${route}: blocked ${request.config.provider}`);
      throw new Error(blockMessage(label(request.config.provider), route, fallback, profileName));
    }

    const next = decision.action === "switch" ? decision.config : request.config;
    const info: RouteInfo = {
      route,
      fallback,
      profile: profileName,
      provider: label(next.provider),
      ...(decision.action === "switch" ? { switchedFrom: label(request.config.provider) } : {}),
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
    // The record describes the provider the agent was created on.
    const known = byAgent.get(request.agentId);
    if (known && known.provider !== request.provider) byAgent.delete(request.agentId);
    // "create" for an agent that does not exist yet was already judged by agent.create
    if (request.reason === "create" && !(await agentExists(paseo, request.agentId))) return stripped;
    const values = await activeSettings();
    if (!values) return stripped;
    const rule = await findRule(request.cwd, request.provider, values);
    if (!rule || allowedProvidersFor(rule.selected.target, rule.profile).includes(request.provider)) return stripped;

    const { label, profileName } = await describeRule(paseo, rule);
    const message = blockMessage(label(request.provider), rule.route, rule.fallback, profileName);
    console.warn(`[project-router] ${request.reason}: ${message}`);
    if (values.enforcement === "block") throw new Error(message);
    return stripped;
  });

  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const info = byAgent.get(agent.id)?.info;
    if (!info) return;
    await paseo.agents
      .ref(agent.id)
      .timeline.append({
        type: "plugin",
        id: `route-note-${agent.id}`,
        kind: "route-note",
        version: 1,
        data: { ...info, text: noteText(info) },
      })
      .catch((error: unknown) => console.warn(`[project-router] timeline note failed: ${String(error)}`));
  });

  return () => {};
}

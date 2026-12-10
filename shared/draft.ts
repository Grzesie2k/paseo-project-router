import { cleanSettings } from "./form.js";
import type { Route, RoutingSettings } from "./settings.js";

export interface Snapshot {
  values: RoutingSettings;
  revision: string;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v,
  );
}

export const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

export const sameSettings = (a: RoutingSettings, b: RoutingSettings) => same(cleanSettings(a), cleanSettings(b));

// What to do with the draft when the stored settings may have moved on.
// "load" replaces the draft, "rebase" keeps it, "conflict" leaves the choice to the user.
export function syncDraft(
  base: Snapshot | null,
  draft: RoutingSettings | null,
  stored: Snapshot,
  submitted: RoutingSettings | null,
): "none" | "load" | "rebase" | "conflict" {
  if (!base || !draft) return "load";
  if (base.revision === stored.revision) return "none";
  if (sameSettings(draft, stored.values)) return "rebase";
  if (sameSettings(draft, base.values)) return "load";
  // Edits made while our own save was in flight stay on top of it.
  return submitted && sameSettings(submitted, stored.values) ? "rebase" : "conflict";
}

// Ids for the stored routes, reusing the id of the draft route with the same name.
export function matchUids(routes: readonly Route[], draft: readonly Route[], uids: readonly string[], fresh: () => string): string[] {
  return routes.map((route) => uids[draft.findIndex((d) => d.name === route.name)] ?? fresh());
}

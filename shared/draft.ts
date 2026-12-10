import { cleanSettings, cleanTarget } from "./form.js";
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

export interface IdentifiedRoutes {
  routes: readonly Route[];
  uids: readonly string[];
}

const pathsOf = (route: Route) => cleanTarget(route).paths.sort();

// Ids for newly stored routes: those of the previously stored ones, matched by name and then by paths.
// The draft is only consulted for routes that were added on both sides.
export function matchUids(routes: readonly Route[], base: IdentifiedRoutes, draft: IdentifiedRoutes, fresh: () => string): string[] {
  const ids: (string | undefined)[] = routes.map(() => undefined);
  const taken = new Set<string>();
  const claim = ({ routes: known, uids }: IdentifiedRoutes, matches: (a: Route, b: Route) => boolean) => {
    routes.forEach((route, i) => {
      if (ids[i]) return;
      const uid = uids.find((id, j) => !taken.has(id) && known[j] !== undefined && matches(route, known[j]));
      if (!uid) return;
      ids[i] = uid;
      taken.add(uid);
    });
  };
  const byName = (a: Route, b: Route) => a.name === b.name;
  claim(base, byName);
  claim(base, (a, b) => pathsOf(a).length > 0 && same(pathsOf(a), pathsOf(b)));
  const added = draft.uids.map((uid, j) => (base.uids.includes(uid) ? undefined : draft.routes[j]));
  claim({ routes: added as Route[], uids: draft.uids }, byName);
  return ids.map((id) => id ?? fresh());
}

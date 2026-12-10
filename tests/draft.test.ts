import { describe, expect, it } from "vitest";
import { matchUids, same, syncDraft } from "../shared/draft.js";
import { settingsSchema } from "../shared/settings.js";

const route = (name: string, path: string) => ({ name, paths: [path], profileId: "p", allowedProviders: [] });
const values = (...names: string[]) => settingsSchema.parse({ routes: names.map((n) => route(n, `/${n}`)) });
const base = { values: values("a"), revision: "1" };
const stored = (...names: string[]) => ({ values: values(...names), revision: "2" });

describe("syncDraft", () => {
  it("loads first, and does nothing while the revision stands", () => {
    expect(syncDraft(null, null, base, null)).toBe("load");
    expect(syncDraft(base, values("edited"), base, null)).toBe("none");
  });

  it("follows outside changes when the draft is untouched", () => {
    expect(syncDraft(base, values("a"), stored("b"), null)).toBe("load");
  });

  it("keeps the screen after its own save, also with later edits", () => {
    expect(syncDraft(base, values("b"), stored("b"), values("b"))).toBe("rebase");
    expect(syncDraft(base, values("b", "c"), stored("b"), values("b"))).toBe("rebase");
  });

  it("reports a conflict instead of dropping edits", () => {
    expect(syncDraft(base, values("mine"), stored("theirs"), null)).toBe("conflict");
  });

  it("compares regardless of key order", () => {
    expect(same({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
  });

});

describe("matchUids", () => {
  let n = 0;
  const fresh = () => `new${n++}`;
  const base = { routes: [route("Work", "/w"), route("Home", "/h")], uids: ["u1", "u2"] };
  const match = (storedRoutes: ReturnType<typeof route>[], draft = base) => {
    n = 0;
    return matchUids(storedRoutes, base, draft, fresh);
  };

  it("keeps the id of a route renamed in the draft", () => {
    const draft = { routes: [route("Renamed", "/w"), base.routes[1]!], uids: base.uids };
    expect(match([route("Work", "/w"), route("Home", "/h2")], draft)).toEqual(["u1", "u2"]);
  });

  it("is not misled by names swapped in the draft", () => {
    const draft = { routes: [route("Home", "/w"), route("Work", "/h")], uids: base.uids };
    expect(match(base.routes, draft)).toEqual(["u1", "u2"]);
  });

  it("falls back to paths for a route renamed elsewhere", () => {
    expect(match([route("Office", "/w"), route("Other", "/o")])).toEqual(["u1", "new0"]);
  });

  it("pairs a route added on both sides", () => {
    const draft = { routes: [...base.routes, route("New", "/mine")], uids: ["u1", "u2", "u3"] };
    expect(match([route("New", "/theirs")], draft)).toEqual(["u3"]);
  });
});

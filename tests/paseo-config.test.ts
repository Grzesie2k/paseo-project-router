import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPaseoConfig, parseConfigView, paseoHome, readPaseoConfig } from "../server/paseo-config.js";

describe("profile options", () => {
  const profile = (extra: object) =>
    parseConfigView({ daemon: { agentProfiles: [{ id: "p", provider: "codex", ...extra }] } }).profiles[0];

  it("reads options", () => {
    expect(profile({ options: { sandbox_mode: "read-only" } })?.options).toEqual({ sandbox_mode: "read-only" });
  });

  it("falls back to featureValues, with options winning", () => {
    expect(profile({ featureValues: { a: 1, b: 1 } })?.options).toEqual({ a: 1, b: 1 });
    expect(profile({ featureValues: { a: 1, b: 1 }, options: { b: 2 } })?.options).toEqual({ a: 1, b: 2 });
  });

  it("omits empty options", () => {
    expect(profile({ options: {} })).not.toHaveProperty("options");
  });
});

describe("paseo config file", () => {
  it("resolves the Paseo home", () => {
    expect(paseoHome({ PASEO_HOME: "/x" })).toBe("/x");
    expect(paseoHome({ HOME: "/h" })).toBe(join("/h", ".paseo"));
  });

  it("treats a missing file as empty and reports a broken one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "router-config-"));
    try {
      const env = { PASEO_HOME: dir };
      await expect(loadPaseoConfig(env)).resolves.toEqual({ profiles: [], providers: {} });
      writeFileSync(join(dir, "config.json"), "{");
      await expect(loadPaseoConfig(env)).rejects.toThrow();
      await expect(readPaseoConfig(env)).resolves.toEqual({ profiles: [], providers: {} });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from "vitest";
import { commitText, customCandidate, describeModel, filterModels, initialChoice, pickerChoices } from "../shared/models.js";

const models = [
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "acme/fast", label: "Fast" },
];

describe("filterModels", () => {
  it("returns everything for a blank query", () => {
    expect(filterModels(models, "  ")).toHaveLength(3);
  });

  it("matches id or label fragments case-insensitively", () => {
    expect(filterModels(models, "HAIKU").map((m) => m.id)).toEqual(["claude-haiku-5-5"]);
    expect(filterModels(models, "5.5").map((m) => m.id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
    expect(filterModels(models, "acme/").map((m) => m.id)).toEqual(["acme/fast"]);
    expect(filterModels(models, "zzz")).toEqual([]);
  });
});

describe("describeModel", () => {
  it("shows the label of a catalog model", () => {
    expect(describeModel(models, "acme/fast")).toEqual({ text: "Fast", inCatalog: true });
  });

  it("keeps a saved value that is not in the catalog", () => {
    expect(describeModel(models, "haiku")).toEqual({ text: "haiku", inCatalog: false });
  });

  it("treats no value as the provider default", () => {
    expect(describeModel(models, undefined)).toEqual({ text: "", inCatalog: true });
  });
});

describe("customCandidate", () => {
  it("offers typed text unless it is an existing id", () => {
    expect(customCandidate(models, " my-model ")).toBe("my-model");
    expect(customCandidate(models, "acme/fast")).toBeNull();
    expect(customCandidate(models, "")).toBeNull();
  });
});

describe("model picker", () => {
  const catalog = [
    { id: "gpt-5-mini", label: "GPT-5 mini" },
    { id: "gpt-5-codex", label: "GPT-5 Codex" },
  ];

  it("highlights the saved value on open", () => {
    const list = pickerChoices(catalog, "", "gpt-5-codex");
    expect(list[initialChoice(list, "gpt-5-codex")]?.value).toBe("gpt-5-codex");
    const custom = pickerChoices(catalog, "", "my-model");
    expect(custom[initialChoice(custom, "my-model")]?.value).toBe("my-model");
    expect(initialChoice(pickerChoices(catalog, "", undefined), undefined)).toBe(0);
  });

  it("puts what was typed first", () => {
    expect(pickerChoices(catalog, "gpt-5", undefined)[0]?.value).toBe("gpt-5");
    expect(pickerChoices(catalog, "gpt-5 codex", undefined)[0]?.value).toBe("gpt-5-codex");
    expect(commitText(catalog, " gpt-5 ")).toBe("gpt-5");
    expect(commitText(catalog, "GPT-5-MINI")).toBe("gpt-5-mini");
  });
});

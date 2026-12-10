import { describe, expect, it } from "vitest";
import { createMetadataConnection, extractJson, generateMetadataText } from "../server/metadata-provider.js";
import { settingsSchema } from "../shared/settings.js";

const settings = settingsSchema.parse({
  routes: [
    {
      name: "scratch",
      paths: ["/nonexistent-router-test"],
      profileId: "p",
      metadataProvider: "claude",
      metadataModel: "m1",
    },
  ],
});

const config = async () => ({ profiles: [], providers: { claude: { env: { K: "v" } }, codex: {} } });

describe("generateMetadataText", () => {
  it("runs the route's metadata provider and model", async () => {
    let seen: unknown;
    const text = await generateMetadataText(
      "/nonexistent-router-test/app",
      "prompt",
      {
        getSettings: async () => settings,
        readConfig: config,
        run: async (invocation) => ((seen = invocation), "result"),
      },
    );
    expect(text).toBe("result");
    expect(seen).toMatchObject({ args: expect.arrayContaining(["-p", "--model", "m1"]), env: { K: "v" }, stdin: "prompt" });
  });

  it("fails without a route or fallback", async () => {
    await expect(
      generateMetadataText("/elsewhere", "p", { getSettings: async () => settings, readConfig: config }),
    ).rejects.toThrow(/No route/);
  });

  it("fails for an unsupported provider", async () => {
    const s = settingsSchema.parse({ fallback: { profileId: "p", metadataProvider: "codex" } });
    await expect(
      generateMetadataText("/elsewhere", "p", { getSettings: async () => s, readConfig: config }),
    ).rejects.toThrow(/not supported/);
  });
});

describe("extractJson", () => {
  it("unwraps fences and surrounding prose", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJson('Here you go: {"a":[1,2]} Done.')).toBe('{"a":[1,2]}');
    expect(extractJson('{"a":1}')).toBe('{"a":1}');
  });

  it("skips brackets in the surrounding prose", () => {
    expect(extractJson('Based on [1], here is: {"title":"x"}')).toBe('{"title":"x"}');
    expect(extractJson('Using {braces} then {"a":"}"} end]')).toBe('{"a":"}"}');
  });

  const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };

  it("prefers the fragment with the required keys", () => {
    expect(extractJson(`Following ${JSON.stringify(schema)} here: {"title":"Fix"}`, schema)).toBe('{"title":"Fix"}');
    expect(extractJson('{"title":"Fix"} as asked, not {"name":"a much longer object"} [1]', schema)).toBe('{"title":"Fix"}');
  });

  it("takes the last of equally fitting fragments", () => {
    const example = '{"title": "<a much longer placeholder title>"}';
    expect(extractJson(`Format: ${example}\n\nAnswer: {"title":"Fix"}`, schema)).toBe('{"title":"Fix"}');
    expect(extractJson('```json\n{"a":"example"}\n```\n```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it("stays fast on many unclosed brackets", () => {
    const started = Date.now();
    extractJson("{".repeat(80_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("finds an object behind an unclosed bracket or inside a quoted part", () => {
    expect(extractJson('oops { then {"a":1}')).toBe('{"a":1}');
    expect(extractJson('{ "unfinished {"a":1}')).toBe('{"a":1}');
  });

  it("returns non-JSON text unchanged", () => {
    expect(extractJson("just words")).toBe("just words");
  });
});

describe("metadata connection", () => {
  const prompt = (sessionId: string) =>
    ({
      type: "session.prompt",
      requestId: "r",
      sessionId,
      prompt: { clientMessageId: "m1", input: { type: "message", content: [{ type: "text", text: "hi" }] } },
    }) as never;

  it("fails a prompt for an unknown session", async () => {
    const connection = createMetadataConnection({ getSettings: async () => settings });
    const events: { type: string; result?: { type: string } }[] = [];
    connection.onEvent((event) => events.push(event as never));
    await connection.send(prompt("nope"));
    expect(events).toMatchObject([{ type: "session.prompt_result", result: { type: "failed" } }]);
  });
});

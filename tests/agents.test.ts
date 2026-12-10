import { describe, expect, it } from "vitest";
import { allPages } from "../shared/agents.js";

describe("allPages", () => {
  it("follows cursors to the end", async () => {
    const pages = await allPages(async (cursor) => ({
      entries: [cursor ?? "first"],
      pageInfo: { nextCursor: cursor ? null : "second", hasMore: !cursor },
    }));
    expect(pages).toEqual(["first", "second"]);
  });
});

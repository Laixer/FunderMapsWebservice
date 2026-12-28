import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

process.env.DATABASE_URL ??= "postgres://test@localhost:5432/test";

const { trackerFailureLine, usageKey } = await import("./tracker.ts");

describe("a usage row that could not be written", () => {
  test("the line names the product and the database error code", () => {
    expect(trackerFailureLine("analysis3", Object.assign(new Error("x"), { code: "57014" }))).toBe("usage row not written: product=analysis3 code=57014");
    expect(trackerFailureLine("statistics3", { code: "23503" })).toBe("usage row not written: product=statistics3 code=23503");
  });

  test("anything that is not a five-character code is unknown", () => {
    for (const err of [new Error("connection ended"), null, undefined, "boom", { code: 42 }, { code: "not a code; drop" }]) {
      expect(trackerFailureLine("risk3", err)).toBe("usage row not written: product=risk3 code=unknown");
    }
  });
});

describe("the key on a usage row", () => {
  test("the id of its row, with the older kind told apart", () => {
    expect(usageKey("id-1", "ba")).toBe("id-1");
    expect(usageKey("id-1", "legacy")).toBe("legacy:id-1");
    expect(usageKey(undefined, undefined)).toBeNull();
  });
});

describe("the organisation of a key", () => {
  // The lookup is SQL in a tagged template, so its text is what can be pinned here: both tables pick one
  // organisation of the key's owner, and both must say which one.
  const source = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
  test("both lookups order the owner's memberships before taking one", () => {
    const picks = source.match(/ORDER BY ou\.created_at, ou\.organization_id\s+LIMIT 1\)/g) ?? [];
    expect(picks).toHaveLength(2);
    expect(source.match(/JOIN auth\.organization_user ou/g) ?? []).toHaveLength(2);
  });
});

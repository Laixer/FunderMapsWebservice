import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

// The log line for a refused request (src/refused-key.ts), and that the answer
// to the caller does not change with the reason. No database here: db.sql is
// replaced by a stand-in that keeps every statement and answers as told.

type Outcome = Record<string, unknown>[] | Error | Promise<Record<string, unknown>[]>;
let statements: Array<{ text: string; values: unknown[] }> = [];
let answer: (text: string) => Outcome = () => [];

mock.module("./db.ts", () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    statements.push({ text, values });
    const outcome = answer(text);
    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
  },
}));

const { noteMissingKey, noteRefusedKey, refusedKeysSettled, resetRefusedKeys } = await import("./refused-key.ts");
const { authMiddleware, sha256Base64Url, sha256Hex } = await import("./auth.ts");
const { Hono } = await import("hono");

const ORG = "11111111-2222-4333-8444-555555555555";
const T0 = 1_800_000_000_000;
const row = (over: Record<string, unknown> = {}) => ({ source: "ba", api_key_id: "key-row-1", why: "expired", organization_id: ORG, ...over });

let log: ReturnType<typeof spyOn>;
const lines = () => log.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));

beforeEach(() => {
  statements = [];
  answer = () => [];
  resetRefusedKeys();
  log = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

describe("the line", () => {
  test("a key whose row exists: the reason, the organization, the row's id", async () => {
    answer = () => [row()];
    noteRefusedKey("hex", "b64", T0);
    await refusedKeysSettled();
    expect(lines()).toEqual([
      { event: "key_refused", why: "expired", refused: 1, organizationId: ORG, apiKeyId: "key-row-1", apiKeySource: "ba" },
    ]);
  });

  test("a key in neither table: unknown, and nothing else", async () => {
    noteRefusedKey("hex", "b64", T0);
    await refusedKeysSettled();
    expect(lines()).toEqual([{ event: "key_refused", why: "unknown", refused: 1 }]);
  });

  test("no key: no lookup", () => {
    noteMissingKey(T0);
    expect(lines()).toEqual([{ event: "key_refused", why: "no_key", refused: 1 }]);
    expect(statements).toHaveLength(0);
  });

  test("an organization that is not an id stays out", async () => {
    answer = () => [row({ why: "no_organization", organization_id: "free text" })];
    noteRefusedKey("hex", "b64", T0);
    await refusedKeysSettled();
    expect(lines()[0]).toMatchObject({ why: "no_organization", organizationId: null });
  });

  test("a failed lookup is a line, not an unhandled rejection", async () => {
    answer = () => new Error("made-up database error");
    noteRefusedKey("hex", "b64", T0);
    await refusedKeysSettled();
    expect(lines()).toEqual([{ event: "key_refused", why: "not_checked", refused: 1 }]);
  });
});

describe("a burst", () => {
  test("5,000 refusals of one key within a minute: one lookup, one line; the next line counts them", async () => {
    answer = () => [row()];
    for (let i = 0; i < 5_000; i++) noteRefusedKey("hex", "b64", T0 + i);
    await refusedKeysSettled();
    expect(statements).toHaveLength(1);
    expect(lines()).toHaveLength(1);

    noteRefusedKey("hex", "b64", T0 + 60_000);
    await refusedKeysSettled();
    expect(statements).toHaveLength(2);
    expect(lines()[1]).toMatchObject({ refused: 5_000 });
  });

  test("what an old burst left over is not counted in a line of much later", async () => {
    for (let i = 0; i < 10; i++) noteRefusedKey("hex", "b64", T0);
    noteRefusedKey("hex", "b64", T0 + 3_600_000);
    await refusedKeysSettled();
    expect(lines().map((l: { refused: number }) => l.refused)).toEqual([1, 1]);
  });

  test("thousands of different keys: 60 lookups a minute, the rest share one line", async () => {
    for (let i = 0; i < 3_000; i++) {
      noteRefusedKey(`hex-${i}`, `b64-${i}`, T0 + i);
      await refusedKeysSettled();
    }
    expect(statements).toHaveLength(60);
    expect(lines().filter((l: { why: string }) => l.why === "not_checked")).toEqual([
      { event: "key_refused", why: "not_checked", refused: 1 },
    ]);

    noteRefusedKey("hex-new", "b64-new", T0 + 60_000);
    await refusedKeysSettled();
    expect(statements).toHaveLength(61);
  });

  test("a database that does not answer: 4 lookups at a time, no more", async () => {
    let release = (_: Record<string, unknown>[]) => {};
    const held = new Promise<Record<string, unknown>[]>((r) => (release = r));
    answer = () => held;
    for (let i = 0; i < 50; i++) noteRefusedKey(`hex-${i}`, `b64-${i}`, T0);
    expect(statements).toHaveLength(4);
    release([]);
    await refusedKeysSettled();
  });
});

describe("through the middleware", () => {
  const app = new Hono();
  app.use("*", authMiddleware as never);
  app.get("/", (c) => c.text("in"));
  const ask = (key?: string) => app.request("/", key ? { headers: { Authorization: `Bearer ${key}` } } : {});
  const isLookup = (text: string) => text.includes("AS why");

  test("the caller gets the same answer whatever the reason, and the line holds nothing of the key", async () => {
    const answers = new Set<string>();
    for (const why of ["unknown", "disabled", "expired", "no_organization", "fails"]) {
      const key = `fmsk.made-up-${why}-key`;
      answer = (text) =>
        !isLookup(text) || why === "unknown" ? [] : why === "fails" ? new Error("made-up") : [row({ why })];
      const res = await ask(key);
      await refusedKeysSettled();
      answers.add(JSON.stringify([res.status, [...res.headers], await res.text()]));
      const line = String(log.mock.calls.at(-1)![0]);
      for (const secret of [key, key.slice(0, 9), await sha256Hex(key), await sha256Base64Url(key)]) {
        expect(line).not.toContain(secret);
      }
    }
    expect([...answers]).toEqual([
      JSON.stringify([
        401,
        [["content-type", "application/json"]],
        '{"code":"invalid_api_key","message":"The provided API key is invalid, disabled, or expired."}',
      ]),
    ]);
  });

  test("the answer does not wait for the lookup", async () => {
    let release = (_: Record<string, unknown>[]) => {};
    const held = new Promise<Record<string, unknown>[]>((r) => (release = r));
    answer = (text) => (isLookup(text) ? held : []);
    expect((await ask("fmsk.made-up-slow-key")).status).toBe(401);
    expect(lines()).toHaveLength(0);
    release([]);
    await refusedKeysSettled();
    expect(lines()).toHaveLength(1);
  });

  test("an accepted key: no lookup and no line", async () => {
    answer = (text) =>
      text.includes("UNION ALL") ? [{ api_key_id: "k", user_id: "u", organization_id: ORG, source: "ba" }] : [];
    expect((await ask("fmsk.made-up-good-key")).status).toBe(200);
    await refusedKeysSettled();
    expect(statements.some((s) => isLookup(s.text))).toBe(false);
    expect(lines()).toHaveLength(0);
  });
});

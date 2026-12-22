import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "./index.ts";

// How a usage row is written: once for identical requests that arrive together, and again when the connection to the
// database was lost. The database is a stand-in that answers each insert with the next entry of `answers`.
let inserts: unknown[][] = [];
let answers: (Error | "ok")[] = [];

mock.module("./db.ts", () => ({
  sql: async (_: TemplateStringsArray, ...values: unknown[]) => {
    inserts.push(values.slice(0, 4));
    const answer = answers.shift() ?? "ok";
    await Bun.sleep(5);
    if (answer !== "ok") throw answer;
    return [];
  },
}));

const { trackerMiddleware } = await import("./tracker.ts");

const app = new Hono<AppEnv>();
app.use("*", trackerMiddleware);
app.get("/:tenantId/:product/:buildingId", (c) => {
  c.set("tracker", { ...c.req.param(), identifier: "as sent" });
  return c.text("answer");
});
const failure = (code: string) => Object.assign(new Error("made up"), { code });

beforeEach(() => {
  inserts = [];
  answers = [];
});

describe("the usage row of a request", () => {
  test("identical requests that arrive together share one write; the next one looks again", async () => {
    const all = await Promise.all([1, 2, 3].map(() => app.request("/org/risk3/building")));
    expect(await Promise.all(all.map((r) => r.text()))).toEqual(["answer", "answer", "answer"]);
    expect(inserts).toEqual([["org", "risk3", "building", "as sent"]]);
    await app.request("/org/risk3/building");
    expect(inserts).toHaveLength(2);
  });

  test("another organization, product or building is a write of its own", async () => {
    await Promise.all(["/org/risk3/b", "/org2/risk3/b", "/org/light3/b", "/org/risk3/b2"].map((p) => app.request(p)));
    expect(inserts).toHaveLength(4);
  });

  test("a lost connection is tried again, and the answer waits for it", async () => {
    answers = [failure("CONNECTION_CLOSED"), "ok"];
    expect((await app.request("/org/risk3/building")).status).toBe(200);
    expect(inserts).toHaveLength(2);
  });

  test("any other failure is logged at once and never breaks the answer", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    answers = [failure("23503")];
    const res = await app.request("/org/risk3/building");
    expect(error.mock.calls).toEqual([["usage row not written: product=risk3 code=23503"]]);
    error.mockRestore();
    expect(res.status).toBe(200);
    expect(inserts).toHaveLength(1);
  });
});

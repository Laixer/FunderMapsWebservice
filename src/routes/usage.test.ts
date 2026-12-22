import { expect, mock, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../index.ts";

let statements: string[] = [];
mock.module("../db.ts", () => ({
  sql: (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    statements.push(text);
    if (text.includes("AS date")) return Promise.resolve([{ date: new Date("2027-01-05"), count: 2 }]);
    if (text.includes("AS month")) return Promise.resolve([{ month: new Date("2027-01-01"), count: 3 }]);
    return Promise.resolve([{ count: 7 }]);
  },
}));

const usage = (await import("./usage.ts")).default;

test("days and months come from the count per day, the all-time total from the usage record itself", async () => {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("tenantId", "11111111-2222-4333-8444-555555555555");
    await next();
  });
  app.route("/", usage);
  expect(await (await app.request("/")).json()).toEqual({
    daily: [{ date: "2027-01-05T00:00:00.000Z", count: 2 }],
    monthly: [{ month: "2027-01-01T00:00:00.000Z", count: 3 }],
    total: 7,
  });
  expect(statements.map((s) => /FROM (\S+)/.exec(s)![1])).toEqual([
    "application.product_tracker_count",
    "application.product_tracker_count",
    "application.product_tracker",
  ]);
});

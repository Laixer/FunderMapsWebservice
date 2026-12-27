import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppEnv } from "../index.ts";

// What a statistics request leaves behind, per kind of identifier:
// - by building or address id: the per-building usage row, exactly as before;
// - by neighbourhood id: one row in the usage record for neighbourhoods
//   (src/neighborhood-usage.ts), written after the answer and never able to
//   change or hold up that answer.
//
// No database here: db.sql is replaced by a stand-in that keeps every
// statement and answers by what the statement reads.

interface Statement {
  text: string;
  values: unknown[];
}

let statements: Statement[] = [];
// The neighbourhoods the stand-in geocoder knows.
let knownNeighborhoods = new Set<string>();
// A rate limit for the organization, or none.
let limit: { period: "day" | "month"; limit_count: number } | null = null;
let countedUnits = 0;
// What the neighbourhood write does: answer, fail, or wait for a test.
let neighborhoodWrite: "ok" | Error | Promise<unknown> = "ok";
// Makes the first statistics read fail, to stand in for a handler that breaks.
let statisticsBroken = false;

mock.module("../db.ts", () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    statements.push({ text, values });
    if (text.includes("INSERT INTO application.product_tracker_neighborhood")) {
      if (neighborhoodWrite === "ok") return Promise.resolve([]);
      if (neighborhoodWrite instanceof Error) return Promise.reject(neighborhoodWrite);
      return neighborhoodWrite;
    }
    if (text.includes("INSERT INTO application.product_tracker")) return Promise.resolve([]);
    if (text.includes("application.organization_rate_limit")) return Promise.resolve(limit ? [limit] : []);
    if (text.includes("application.product_tracker_count")) return Promise.resolve([{ count: countedUnits }]);
    if (text.includes("FROM geocoder.neighborhood WHERE external_id")) {
      const id = String(values[0]);
      return Promise.resolve(knownNeighborhoods.has(id) ? [{ id }] : []);
    }
    if (text.includes("FROM data.model_risk_static")) return Promise.resolve([{ neighborhood_id: "BU03630000" }]);
    if (text.includes("FROM geocoder.address")) return Promise.resolve([{ building_id: PAND }]);
    if (text.includes("data.statistics_product_foundation_type") && statisticsBroken) {
      return Promise.reject(new Error("made-up failure of a statistics read"));
    }
    return Promise.resolve([]);
  },
}));

const product = (await import("./product.ts")).default;
const { trackerMiddleware } = await import("../tracker.ts");
const { clearRateLimitCache } = await import("../rate-limit.ts");
const { neighborhoodUsageSettled, resetNeighborhoodUsage } = await import("../neighborhood-usage.ts");

const ORG = "11111111-2222-4333-8444-555555555555";
const BU = "BU03630000";
const PAND = "NL.IMBAG.PAND.0599100000654061";
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

// The product routes the way index.ts mounts them for a caller with a key: the
// organization on the context, then the per-building tracker.
function appFor(organization: string | null) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (organization) c.set("tenantId", organization);
    await next();
  });
  app.use("*", trackerMiddleware);
  app.route("/", product);
  return app;
}

const neighborhoodRows = () => statements.filter((s) => s.text.includes("INSERT INTO application.product_tracker_neighborhood"));
const buildingRows = () =>
  statements.filter((s) => /INSERT INTO application\.product_tracker(?!_neighborhood)/.test(s.text));

let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  statements = [];
  knownNeighborhoods = new Set([BU]);
  limit = null;
  countedUnits = 0;
  neighborhoodWrite = "ok";
  statisticsBroken = false;
  clearRateLimitCache();
  resetNeighborhoodUsage();
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await neighborhoodUsageSettled();
  warn.mockRestore();
});

describe("GET /statistics/:id by neighbourhood id", () => {
  test("a served answer leaves one row in the neighbourhood record, and the write touches no other table", async () => {
    const res = await appFor(ORG).request(`/statistics/${BU}`);
    expect(res.status).toBe(200);
    await neighborhoodUsageSettled();

    expect(neighborhoodRows()).toHaveLength(1);
    expect(neighborhoodRows()[0]!.values).toEqual([ORG, "statistics3", BU, BU, ORG, "statistics3", BU]);
    expect(buildingRows()).toHaveLength(0);
  });

  test("the answer is the same with and without the write", async () => {
    const withWrite = await (await appFor(ORG).request(`/statistics/${BU}`)).text();
    await neighborhoodUsageSettled();
    // a caller without an organization on the context records nothing
    statements = [];
    const without = await appFor(null).request(`/statistics/${BU}`);
    await neighborhoodUsageSettled();

    expect(neighborhoodRows()).toHaveLength(0);
    expect(without.status).toBe(200);
    expect(await without.text()).toBe(withWrite);
  });

  test("the write is one row per 24 hours: the statement itself looks for an earlier one", async () => {
    await appFor(ORG).request(`/statistics/${BU}`);
    await neighborhoodUsageSettled();
    expect(squash(neighborhoodRows()[0]!.text)).toContain("AND create_date > CURRENT_TIMESTAMP - interval '24 hours'");
  });

  test("an unknown neighbourhood is a 404 and leaves no row", async () => {
    const res = await appFor(ORG).request(`/statistics/BU99999999`);
    expect(res.status).toBe(404);
    await neighborhoodUsageSettled();
    expect(neighborhoodRows()).toHaveLength(0);
    expect(buildingRows()).toHaveLength(0);
  });

  test("the code in lower case or with spaces is the same neighbourhood; the record keeps the spelling sent", async () => {
    const good = await (await appFor(ORG).request(`/statistics/${BU}`)).text();
    for (const sent of ["bu03630000", "BU 0363 0000"]) {
      statements = [];
      const res = await appFor(ORG).request(`/statistics/${encodeURIComponent(sent)}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(good);
      await neighborhoodUsageSettled();
      expect(neighborhoodRows()[0]!.values.slice(2, 4)).toEqual([BU, sent]);
    }
  });

  test("an identifier in no known form is a 404 and leaves no row", async () => {
    for (const id of ["not-an-id", "BU0363", "WK036300"]) {
      const res = await appFor(ORG).request(`/statistics/${id}`);
      expect(res.status).toBe(404);
    }
    await neighborhoodUsageSettled();
    expect(neighborhoodRows()).toHaveLength(0);
    expect(buildingRows()).toHaveLength(0);
  });

  test("a request the rate limit refuses leaves no row", async () => {
    limit = { period: "day", limit_count: 5 };
    countedUnits = 5;
    const res = await appFor(ORG).request(`/statistics/${BU}`);
    expect(res.status).toBe(429);
    await neighborhoodUsageSettled();
    expect(neighborhoodRows()).toHaveLength(0);
  });

  test("a handler that fails leaves no row", async () => {
    statisticsBroken = true;
    // Hono reports an unhandled error on the console; keep the test output clean
    const error = spyOn(console, "error").mockImplementation(() => {});
    const res = await appFor(ORG).request(`/statistics/${BU}`);
    error.mockRestore();
    expect(res.status).toBe(500);
    await neighborhoodUsageSettled();
    expect(neighborhoodRows()).toHaveLength(0);
  });

  test("a failing write changes nothing in the answer", async () => {
    const good = await (await appFor(ORG).request(`/statistics/${BU}`)).text();
    await neighborhoodUsageSettled();

    for (const sqlstate of ["42P01", "42501", "57014"]) {
      resetNeighborhoodUsage();
      neighborhoodWrite = Object.assign(new Error("made-up database error"), { code: sqlstate });
      const res = await appFor(ORG).request(`/statistics/${BU}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(good);
      await neighborhoodUsageSettled();
    }
  });

  test("while the table is not there: one failed statement for many requests", async () => {
    neighborhoodWrite = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    for (let i = 0; i < 20; i++) {
      const res = await appFor(ORG).request(`/statistics/${BU}`);
      expect(res.status).toBe(200);
      await neighborhoodUsageSettled();
    }
    expect(neighborhoodRows()).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("the answer does not wait for the write", async () => {
    let finish!: (rows: unknown[]) => void;
    neighborhoodWrite = new Promise((resolve) => (finish = resolve));

    const res = await appFor(ORG).request(`/statistics/${BU}`);
    // the answer is complete while the write has not ended
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object)).toContain("foundationTypeDistribution");
    expect(neighborhoodRows()).toHaveLength(1);

    let settled = false;
    const waiting = neighborhoodUsageSettled().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    finish([]);
    await waiting;
  });

  test("the rate limit reads what it read before: its two reads do not name the neighbourhood record", async () => {
    limit = { period: "day", limit_count: 5 };
    countedUnits = 4;
    const res = await appFor(ORG).request(`/statistics/${BU}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Remaining")).toBe("1");
    await neighborhoodUsageSettled();

    const limitReads = statements.filter((s) => /organization_rate_limit|product_tracker_count/.test(s.text));
    expect(limitReads).toHaveLength(2);
    for (const s of limitReads) expect(s.text).not.toContain("product_tracker_neighborhood");
  });
});

describe("GET /statistics/:id by building id", () => {
  test("the per-building row, exactly as before, and nothing in the neighbourhood record", async () => {
    const res = await appFor(ORG).request(`/statistics/${PAND}`);
    expect(res.status).toBe(200);
    await neighborhoodUsageSettled();

    expect(neighborhoodRows()).toHaveLength(0);
    expect(buildingRows()).toHaveLength(1);
    expect(squash(buildingRows()[0]!.text)).toBe(
      squash(`
        INSERT INTO application.product_tracker (organization_id, product, building_id, identifier)
        SELECT ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM application.product_tracker
          WHERE organization_id = ?
            AND product = ?
            AND building_id = ?
            AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
        )
      `),
    );
    expect(buildingRows()[0]!.values).toEqual([ORG, "statistics3", PAND, PAND, ORG, "statistics3", PAND]);
  });

  test("by address id: the address is looked up once, and the row names its building", async () => {
    const res = await appFor(ORG).request("/statistics/0599200000123456");
    expect(res.status).toBe(200);
    expect(statements.filter((s) => s.text.includes("FROM geocoder.address"))).toHaveLength(1);
    expect(buildingRows()[0]!.values.slice(0, 4)).toEqual([ORG, "statistics3", PAND, "0599200000123456"]);
  });
});

describe("who names the neighbourhood record", () => {
  test("one module, src/neighborhood-usage.ts, and no other source file", () => {
    const src = join(import.meta.dir, "..");
    const files = [
      ...readdirSync(src).map((f) => join(src, f)),
      ...readdirSync(join(src, "routes")).map((f) => join(src, "routes", f)),
    ].filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(10);

    const naming = files.filter((f) => readFileSync(f, "utf8").includes("product_tracker_neighborhood"));
    expect(naming.map((f) => f.slice(src.length + 1))).toEqual(["neighborhood-usage.ts"]);
  });
});

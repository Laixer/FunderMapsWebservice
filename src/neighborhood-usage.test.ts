import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

// The usage record for product requests by neighbourhood id
// (src/neighborhood-usage.ts). No database here: db.sql is replaced by a
// stand-in that keeps every statement and answers, fails or waits as a test
// tells it to.

interface Statement {
  text: string;
  values: unknown[];
}

let statements: Statement[] = [];
// What the next statements do: "ok", an error to reject with, or a promise to wait for.
let outcomes: Array<"ok" | Error | Promise<unknown>> = [];

mock.module("./db.ts", () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    statements.push({ text: strings.join("?"), values });
    const outcome = outcomes.shift() ?? "ok";
    if (outcome === "ok") return Promise.resolve([]);
    if (outcome instanceof Error) return Promise.reject(outcome);
    return outcome;
  },
}));

const { neighborhoodCode, neighborhoodUsageSettled, recordNeighborhoodUsage, resetNeighborhoodUsage } = await import(
  "./neighborhood-usage.ts"
);

const ORG = "11111111-2222-4333-8444-555555555555";
const databaseError = (code: string) => Object.assign(new Error("made-up database error"), { code });
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  statements = [];
  outcomes = [];
  resetNeighborhoodUsage();
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

describe("neighborhoodCode", () => {
  test("a CBS neighbourhood id is its own code", () => {
    expect(neighborhoodCode("BU03630000")).toBe("BU03630000");
  });

  test("anything else is no neighbourhood", () => {
    for (const id of [
      "NL.IMBAG.PAND.0599100000654061",
      "NL.IMBAG.NUMMERAANDUIDING.0599200000123456",
      "0599100000654061",
      "0599200000123456",
      "BU0363",
      "BU036300001",
      "WK036300",
      "GM0363",
      "gfm-1234",
      "",
      "BU0363000\u0000",
    ]) {
      expect(neighborhoodCode(id)).toBeNull();
    }
  });
});

describe("recordNeighborhoodUsage", () => {
  test("one statement: a row for this organization, product and neighbourhood, unless there is one of the last 24 hours", async () => {
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    await neighborhoodUsageSettled();

    expect(statements).toHaveLength(1);
    expect(squash(statements[0]!.text)).toBe(
      squash(`
        INSERT INTO application.product_tracker_neighborhood (organization_id, product, neighborhood_id, identifier)
        SELECT ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM application.product_tracker_neighborhood
          WHERE organization_id = ?
            AND product = ?
            AND neighborhood_id = ?
            AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
        )
      `),
    );
    expect(statements[0]!.values).toEqual([ORG, "statistics3", "BU03630000", "BU03630000", ORG, "statistics3", "BU03630000"]);
  });

  test("it writes the neighbourhood record only, never the per-building record", async () => {
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    await neighborhoodUsageSettled();

    expect(statements[0]!.text).not.toMatch(/product_tracker(?!_neighborhood)/);
    expect(statements[0]!.text).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE)\b/i);
  });

  test("an identifier that is no neighbourhood id records nothing", async () => {
    for (const identifier of ["NL.IMBAG.PAND.0599100000654061", "0599200000123456", "not-an-id", ""]) {
      recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier });
    }
    await neighborhoodUsageSettled();
    expect(statements).toHaveLength(0);
  });

  test("a request without an organization records nothing", async () => {
    recordNeighborhoodUsage({ tenantId: "", product: "statistics3", identifier: "BU03630000" });
    recordNeighborhoodUsage({ tenantId: undefined as unknown as string, product: "statistics3", identifier: "BU03630000" });
    await neighborhoodUsageSettled();
    expect(statements).toHaveLength(0);
  });

  test("it returns before the write has ended", async () => {
    let finish!: (rows: unknown[]) => void;
    outcomes = [new Promise((resolve) => (finish = resolve))];

    const returned = recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    expect(returned).toBeUndefined();
    expect(statements).toHaveLength(1);

    let settled = false;
    const waiting = neighborhoodUsageSettled().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    finish([]);
    await waiting;
    expect(settled).toBe(true);
  });

  test("a failed write throws nothing and leaves one log line, without the organization or the identifier", async () => {
    outcomes = [databaseError("57014")];
    expect(() => recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" })).not.toThrow();
    await neighborhoodUsageSettled();

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(JSON.parse(line)).toEqual({ event: "neighborhood_usage_not_written", product: "statistics3", sqlstate: "57014" });
    expect(line).not.toContain(ORG);
    expect(line).not.toContain("BU03630000");
  });

  test("failures keep being tried, and are logged once a minute at most", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    outcomes = [databaseError("57014"), databaseError("57014"), databaseError("57014")];

    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" }, now);
    await neighborhoodUsageSettled();
    clock += 30_000;
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630001" }, now);
    await neighborhoodUsageSettled();
    expect(statements).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);

    clock += 31_000;
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630002" }, now);
    await neighborhoodUsageSettled();
    expect(statements).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  for (const sqlstate of ["42P01", "42501"]) {
    test(`the database is not set up for it (${sqlstate}): one try and one log line a minute, whatever the traffic`, async () => {
      let clock = 2_000_000;
      const now = () => clock;
      outcomes = [databaseError(sqlstate), databaseError(sqlstate), "ok"];

      for (let i = 0; i < 50; i++) {
        recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" }, now);
        await neighborhoodUsageSettled();
        clock += 1_000;
      }
      // 50 requests in 50 seconds: one statement, one line
      expect(statements).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
        event: "neighborhood_usage_not_set_up",
        product: "statistics3",
        sqlstate,
      });

      // a minute after the failure it is tried again; still not there
      clock += 11_000;
      recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" }, now);
      await neighborhoodUsageSettled();
      expect(statements).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(2);

      // and once the table is there, the next try after the minute writes, without a line
      clock += 61_000;
      recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" }, now);
      await neighborhoodUsageSettled();
      expect(statements).toHaveLength(3);
      expect(warn).toHaveBeenCalledTimes(2);
      recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630001" }, now);
      await neighborhoodUsageSettled();
      expect(statements).toHaveLength(4);
    });
  }

  test("with 16 writes still under way a new one is dropped, with one log line, and nothing queues up", async () => {
    const release: Array<(rows: unknown[]) => void> = [];
    outcomes = Array.from({ length: 16 }, () => new Promise((resolve) => release.push(resolve)));

    for (let i = 0; i < 40; i++) {
      recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    }
    expect(statements).toHaveLength(16);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      event: "neighborhood_usage_dropped_busy",
      product: "statistics3",
      sqlstate: null,
    });

    for (const done of release) done([]);
    await neighborhoodUsageSettled();
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    await neighborhoodUsageSettled();
    expect(statements).toHaveLength(17);
  });

  test("a made-up error code never reaches the log as it came", async () => {
    outcomes = [Object.assign(new Error("odd"), { code: "not a code\nwith a second line" })];
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    await neighborhoodUsageSettled();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      event: "neighborhood_usage_not_written",
      product: "statistics3",
      sqlstate: null,
    });
  });

  test("an error without a database code is caught and logged like any other", async () => {
    outcomes = [new Error("socket closed")];
    recordNeighborhoodUsage({ tenantId: ORG, product: "statistics3", identifier: "BU03630000" });
    await neighborhoodUsageSettled();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      event: "neighborhood_usage_not_written",
      product: "statistics3",
      sqlstate: null,
    });
  });
});

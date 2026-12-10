import { describe, test, expect, mock, beforeEach } from "bun:test";
import { Hono } from "hono";

// DELETE /v4/watch/{id} is one call of the database function
// application.close_watch(organization, identifier, building), after the id
// was resolved to its building the way a product request resolves it. What is
// worth pinning is everything around that call: which ids reach the database
// at all, that the organization is the key's own and nothing else, what each
// answer of the function becomes, that a database without the function
// answers plainly, and that the route is never billed. The function itself is
// tested where it lives (FunderMapsWorker db/tests/watch_close.sql).
//
// db.sql is mocked, capturing each query's text and bind values. The address
// lookup of the geocoder and the function call get their own answers.

let calls: { query: string; values: unknown[] }[] = [];
let addressRows: unknown[] = [];
let closeRows: unknown[] = [];
let closeError: unknown = null;

mock.module("../db.ts", () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    calls.push({ query, values });
    if (query.includes("geocoder.address")) return Promise.resolve(addressRows);
    return closeError ? Promise.reject(closeError) : Promise.resolve(closeRows);
  },
}));

const watch = (await import("./watch.ts")).default;
const { ERROR_CODES } = await import("../errors.ts");

const ORG = "11111111-2222-4333-8444-555555555555";
const ADDRESS = "0599200000123456";
const BUILDING = "NL.IMBAG.PAND.0599100000369041";
const CLOSED = {
  status: "closed",
  closed_at: new Date("2026-12-10T09:30:00.000Z"),
  ends_at: new Date("2027-05-02T14:00:00.000Z"),
};

// The route as index.ts mounts it, minus the key check: the organization of
// the key is set the way authMiddleware sets it.
type Env = { Variables: { tenantId: string } };
const app = new Hono<Env>();
app.use("*", async (c, next) => {
  c.set("tenantId", ORG);
  await next();
});
app.route("/v4/watch", watch as unknown as Hono<Env>);

const close = (id: string, method = "DELETE") =>
  app.request(`/v4/watch/${encodeURIComponent(id)}`, { method });
const closeCalls = () => calls.filter((c) => c.query.includes("close_watch"));

beforeEach(() => {
  calls = [];
  addressRows = [{ building_id: BUILDING }];
  closeRows = [];
  closeError = null;
});

describe("DELETE /v4/watch/:id", () => {
  test("a watch that runs → 200 closed, with the moment it was closed and its end", async () => {
    closeRows = [CLOSED];
    const res = await close(ADDRESS);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: ADDRESS,
      status: "closed",
      closedAt: "2026-12-10T09:30:00.000Z",
      endsAt: "2027-05-02T14:00:00.000Z",
    });
  });

  test("an address: its building is looked up, then ONE call of the function with the key's organization, the id as given and that building", async () => {
    closeRows = [CLOSED];
    await close(ADDRESS);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.query).toContain("FROM geocoder.address");
    expect(calls[0]!.values).toEqual([`NL.IMBAG.NUMMERAANDUIDING.${ADDRESS}`]);
    expect(calls[1]!.query).toContain("FROM application.close_watch(?::uuid, ?::text, ?::text)");
    expect(calls[1]!.values).toEqual([ORG, ADDRESS, BUILDING]);
  });

  test("a building id needs no lookup: the function gets the building itself", async () => {
    closeRows = [CLOSED];
    await close("0599100000369041");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.values).toEqual([ORG, "0599100000369041", BUILDING]);
  });

  test("an address that is not in BAG (any more) is still closed: the function is called without a building", async () => {
    addressRows = [];
    closeRows = [CLOSED];
    const res = await close(ADDRESS);
    expect(res.status).toBe(200);
    expect(closeCalls()).toHaveLength(1);
    expect(closeCalls()[0]!.values).toEqual([ORG, ADDRESS, null]);
  });

  test("an address of a mooring or mobile-home site: no building goes along either", async () => {
    addressRows = [{ building_id: "NL.IMBAG.LIGPLAATS.0599020000000001" }];
    const res = await close(ADDRESS);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("watch_not_found");
    expect(closeCalls()[0]!.values).toEqual([ORG, ADDRESS, null]);
  });

  test("the organization never comes from the request", async () => {
    closeRows = [CLOSED];
    const other = "99999999-9999-4999-8999-999999999999";
    await app.request(`/v4/watch/${ADDRESS}?organization=${other}&tenantId=${other}`, {
      method: "DELETE",
      headers: { "x-organization-id": other, "content-type": "application/json" },
      body: JSON.stringify({ organization_id: other, tenantId: other }),
    });
    expect(closeCalls()[0]!.values).toEqual([ORG, ADDRESS, BUILDING]);
  });

  test("closing twice gives the same answer: the function's row is passed on as it is", async () => {
    closeRows = [CLOSED];
    const first = await (await close(ADDRESS)).json();
    const second = await (await close(ADDRESS)).json();
    expect(second).toEqual(first);
    expect(closeCalls()).toHaveLength(2);
  });

  test("a watch whose period was over already → 200 ended, no close moment", async () => {
    closeRows = [{ status: "ended", closed_at: null, ends_at: new Date("2026-10-01T00:00:00.000Z") }];
    const res = await close(ADDRESS);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: ADDRESS,
      status: "ended",
      closedAt: null,
      endsAt: "2026-10-01T00:00:00.000Z",
    });
  });

  test("timestamps that arrive as text are passed on as ISO 8601 too", async () => {
    closeRows = [{ status: "closed", closed_at: "2026-12-10 10:30:00+01", ends_at: "2027-05-02 16:00:00+02" }];
    const body = (await (await close(ADDRESS)).json()) as { closedAt: string; endsAt: string };
    expect(body.closedAt).toBe("2026-12-10T09:30:00.000Z");
    expect(body.endsAt).toBe("2027-05-02T14:00:00.000Z");
  });

  test("no watch and no request of this organization on the id → 404 watch_not_found", async () => {
    closeRows = [];
    const res = await close(ADDRESS);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("watch_not_found");
    expect(body.message).toContain(ADDRESS);
    expect(body.message).toContain("Nothing was changed");
  });

  test.each([
    ["an address, 16 digits", "0599200000123456"],
    ["an address, 15 digits", "599200000123456"],
    ["an address with the prefix", "NL.IMBAG.NUMMERAANDUIDING.0599200000123456"],
    ["a building, 16 digits", "0599100000369041"],
    ["a building with the prefix", "NL.IMBAG.PAND.0599100000369041"],
    ["lower case", "nl.imbag.nummeraanduiding.0599200000123456"],
  ])("%s reaches the function as it was written", async (_label, id) => {
    closeRows = [CLOSED];
    const res = await close(id);
    expect(res.status).toBe(200);
    expect(closeCalls()[0]!.values[1]).toBe(id);
    expect(closeCalls()[0]!.values[2]).toBe(BUILDING);
    expect(((await res.json()) as { id: string }).id).toBe(id);
  });

  test.each([
    ["free text", "not-a-bag-id"],
    ["a neighborhood code", "BU03630000"],
    ["a legacy id", "gfm-0a1b2c3d4e5f"],
    ["too few digits", "05992000001234"],
    ["a control character", "0599200000123456\u0000"],
  ])("%s → 404 identifier_invalid and the database is not asked", async (_label, id) => {
    const res = await close(id);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("identifier_invalid");
    expect(calls).toHaveLength(0);
  });

  test("an absurdly long id is clamped in the message", async () => {
    const res = await close("x".repeat(500));
    const body = (await res.json()) as { message: string };
    expect(body.message.length).toBeLessThan(200);
  });

  test.each([
    ["the function does not exist yet", "42883"],
    ["this service's role may not call it", "42501"],
  ])("%s → 503 watch_unavailable, plainly, and nothing else is tried", async (_label, code) => {
    closeError = Object.assign(new Error("database says no"), { code });
    const res = await close(ADDRESS);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("watch_unavailable");
    expect(body.message).toContain("Nothing was changed");
    expect(body.message).not.toContain("database says no");
    expect(closeCalls()).toHaveLength(1);
  });

  test("any other database error is not swallowed (the app's handler answers it)", async () => {
    closeError = Object.assign(new Error("boom"), { code: "XX000" });
    const res = await close(ADDRESS);
    expect(res.status).toBe(500);
  });

  test("never billed: no statement touches the usage record", async () => {
    closeRows = [CLOSED];
    await close(ADDRESS);
    closeRows = [];
    await close(ADDRESS);
    await close("not-a-bag-id");
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.query).not.toContain("product_tracker");
  });

  test("only DELETE: the route offers no way to read or open a watch", async () => {
    for (const method of ["GET", "POST", "PUT", "PATCH"]) {
      const res = await close(ADDRESS, method);
      expect(res.status).toBe(404);
    }
    expect(calls).toHaveLength(0);
  });

  test("both codes of this route are in the error contract", () => {
    expect(ERROR_CODES).toContain("watch_not_found");
    expect(ERROR_CODES).toContain("watch_unavailable");
  });
});

// How index.ts mounts it: behind the key check, and not behind the tracker.
describe("the mount in index.ts", () => {
  test("DELETE /v4/watch/{id} without a key → 401 missing_api_key", async () => {
    const { app: whole } = await import("../index.ts");
    const res = await whole.request(`/v4/watch/${ADDRESS}`, { method: "DELETE" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("missing_api_key");
    expect(closeCalls()).toHaveLength(0);
  });

  test("the watch routes are mounted with the key check and without the usage tracker", async () => {
    const source = await Bun.file(new URL("../index.ts", import.meta.url)).text();
    expect(source).toContain('app.use("/v4/watch/*", authMiddleware);');
    expect(source).toContain('app.route("/v4/watch", watchRoutes);');
    expect(source).not.toContain('app.use("/v4/watch/*", authMiddleware, trackerMiddleware');
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Hono } from "hono";
import postgres from "postgres";
import type { AppEnv } from "./index.ts";

// The usage record on a real PostgreSQL: recording the API key adds, drops and moves no row. The same requests go
// through the statement as it was before the key was recorded and through the middleware as it is now, on a table with
// the column and on one without it. Skipped unless asked for (CI does, in a step of its own):
//
//   TRACKER_TEST_DATABASE_URL=postgres://postgres:ci@127.0.0.1:5432/tracker_test DATABASE_URL=$TRACKER_TEST_DATABASE_URL \
//   bun test src/tracker-db.test.ts
//
// An empty throwaway database only: it makes (and drops) the schemas application and auth in it.

const url = process.env.TRACKER_TEST_DATABASE_URL;
const on = !!url && process.env.DATABASE_URL === url && /@(127\.0\.0\.1|localhost):\d+\/tracker_test$/.test(url);

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b1";
// Two keys of organization A (one new, one older) and one of B. The two ids of A are equal on purpose: only the
// `legacy:` in front tells them apart.
const SAME_ID = "00000000-0000-4000-8000-00000000000f";
const KEYS = {
  aNew: { org: A, id: SAME_ID, recorded: SAME_ID },
  aOld: { org: A, id: SAME_ID, recorded: `legacy:${SAME_ID}` },
  b: { org: B, id: "short-id-of-32-characters-0000001", recorded: "short-id-of-32-characters-0000001" },
} as const;
type Key = keyof typeof KEYS;
const plain = (k: Key) => `fmsk.${k}`;

type Step = { key: Key; product: string; building: string; identifier: string } | "25 hours later";
const ask = (key: Key, product: string, building: string, identifier = building): Step => ({ key, product, building, identifier });

/** Every way the 24-hour rule can go: again, by another key, spelled differently, another product, another organization, a day on. */
const STEPS: Step[] = [
  ask("aNew", "risk3", "P1"),
  ask("aNew", "risk3", "P1"),
  ask("aOld", "risk3", "P1"),
  ask("aOld", "risk3", "P1", "p1 "),
  ask("aOld", "light3", "P1"),
  ask("b", "risk3", "P1"),
  ask("aOld", "risk3", "P2"),
  ask("aNew", "risk3", "P2"),
  "25 hours later",
  ask("aOld", "risk3", "P1"),
  ask("aNew", "risk3", "P1"),
  ask("b", "risk3", "P1"),
  ask("b", "risk3", "P1"),
];
/** A few hundred more, always the same ones: three keys, two products, five buildings, now and then a day on. */
let seed = 247;
const pick = <T>(of: readonly T[]): T => of[(seed = (seed * 48271) % 2147483647) % of.length]!;
for (let i = 0; i < 300; i++) {
  STEPS.push(i % 60 === 59 ? "25 hours later" : ask(pick(["aNew", "aOld", "b"] as const), pick(["risk3", "light3"]), pick(["P1", "P2", "P3", "P4", "P5"])));
}

describe.skipIf(!on)("the usage record with the key on it", async () => {
  if (!on) return;
  const db = postgres(url!, { max: 1, onnotice: () => undefined });
  const { authMiddleware } = await import("./auth.ts");
  const { trackerMiddleware } = await import("./tracker.ts");

  const app = new Hono<AppEnv>();
  app.use("*", authMiddleware, trackerMiddleware);
  app.get("/:product/:building/:identifier", (c) => {
    const { product, building, identifier } = c.req.param();
    c.set("tracker", { tenantId: c.get("tenantId"), product, buildingId: building, identifier });
    return c.text("answer");
  });

  const dayOn = () => db`UPDATE application.product_tracker SET create_date = create_date - interval '25 hours'`;

  /** The rows, oldest first, after `STEPS` went through `one`. */
  async function run(one: (s: Exclude<Step, string>) => Promise<unknown>) {
    for (const s of STEPS) await (s === "25 hours later" ? dayOn() : one(s));
    return db`SELECT organization_id::text AS org, product, building_id AS building, identifier FROM application.product_tracker ORDER BY seq`.then((r) => [...r]);
  }
  /** The statement of the version before the key was recorded, word for word. */
  const before = (s: Exclude<Step, string>) => db`
    INSERT INTO application.product_tracker (organization_id, product, building_id, identifier)
    SELECT ${KEYS[s.key].org}, ${s.product}, ${s.building}, ${s.identifier}
    WHERE NOT EXISTS (
      SELECT 1 FROM application.product_tracker
      WHERE organization_id = ${KEYS[s.key].org}
        AND product = ${s.product}
        AND building_id = ${s.building}
        AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
    )
  `;
  const request = async (s: Exclude<Step, string>) => {
    const res = await app.request(`/${s.product}/${s.building}/${encodeURIComponent(s.identifier)}`, { headers: { Authorization: `Bearer ${plain(s.key)}` } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("answer");
  };
  const keys = () => db`SELECT product, building_id AS building, api_key_id AS key FROM application.product_tracker ORDER BY seq`.then((r) => r.map((x) => `${x.product} ${x.building} ${x.key}`));

  beforeAll(async () => {
    const hash = async (key: string, as: "hex" | "base64url") => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).toString(as);
    await db.unsafe(`
      DROP SCHEMA IF EXISTS application, auth CASCADE;
      CREATE SCHEMA application; CREATE SCHEMA auth;
      CREATE TABLE auth.organization_user (user_id uuid, organization_id uuid, created_at timestamptz DEFAULT now());
      CREATE TABLE auth.apikey (id text, reference_id uuid, key text, enabled boolean, expires_at timestamptz, metadata text, last_request timestamptz, request_count int);
      CREATE TABLE application.auth_key (id uuid, user_id uuid, key_hash text, expires_at timestamptz, last_used timestamptz);
      CREATE TABLE application.product_tracker (seq bigserial, organization_id uuid NOT NULL, product text NOT NULL, building_id text NOT NULL,
        create_date timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, identifier text NOT NULL);
    `);
    // The organization's own id serves as its one member's.
    await db`INSERT INTO auth.organization_user (user_id, organization_id) VALUES (${A}, ${A}), (${B}, ${B})`;
    for (const k of ["aNew", "b"] as const) await db`INSERT INTO auth.apikey (id, reference_id, key) VALUES (${KEYS[k].id}, ${KEYS[k].org}, ${await hash(plain(k), "base64url")})`;
    await db`INSERT INTO application.auth_key (id, user_id, key_hash) VALUES (${KEYS.aOld.id}, ${A}, ${await hash(plain("aOld"), "hex")})`;
  });
  beforeEach(async () => {
    await db`TRUNCATE application.product_tracker`;
  });
  afterAll(async () => {
    setSystemTime();
    await db.unsafe("DROP SCHEMA IF EXISTS application, auth CASCADE");
    await db.end();
  });

  let asItWas: Awaited<ReturnType<typeof run>> = [];

  test("before the column: the same rows as the statement before it", async () => {
    asItWas = await run(before);
    expect(asItWas.length).toBeGreaterThan(50);
    await db`TRUNCATE application.product_tracker`;
    expect(await run(request)).toEqual(asItWas);
  });

  test("the column arrives while the service runs: recorded within a minute, on the same connections", async () => {
    await db`ALTER TABLE application.product_tracker ADD COLUMN api_key_id text`;
    await request({ key: "aNew", product: "risk3", building: "P1", identifier: "P1" });
    setSystemTime(new Date(Date.now() + 61_000)); // and stays there for the tests below: a clock doesn't go back
    await request({ key: "aNew", product: "risk3", building: "P2", identifier: "P2" });
    expect(await keys()).toEqual(["risk3 P1 null", `risk3 P2 ${SAME_ID}`]);
  });

  test("with the column: the same rows as the statement before it, and each has a key", async () => {
    expect(await run(request)).toEqual(asItWas);
    const [without] = await db`SELECT count(*)::int AS n FROM application.product_tracker WHERE api_key_id IS NULL`;
    expect(without!.n).toBe(0);
  });

  test("the key that asked first is on the row, and an older key is told apart", async () => {
    for (const s of STEPS.slice(0, 8) as Exclude<Step, string>[]) await request(s);
    expect(await keys()).toEqual([
      `risk3 P1 ${KEYS.aNew.recorded}`,
      `light3 P1 ${KEYS.aOld.recorded}`,
      `risk3 P1 ${KEYS.b.recorded}`,
      `risk3 P2 ${KEYS.aOld.recorded}`,
    ]);
  });
});

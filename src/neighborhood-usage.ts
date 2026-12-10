import { sql } from "./db.ts";
import { detectFormat } from "./geocoder.ts";

// The usage record for product requests by neighbourhood id.
//
// A product request by building or address id is recorded per building
// (src/tracker.ts → application.product_tracker). A request by a CBS
// neighbourhood id (`BU` + 8 digits) has no building to be recorded under, so
// it gets a record of its own: application.product_tracker_neighborhood, one
// row per organization, product and neighbourhood per 24 hours — the same
// once-per-24-hours rule as the per-building record, so the two can be read
// side by side.
//
// What this record is not:
// - It is not the per-building record and does not feed it: src/tracker.ts and
//   application.product_tracker are untouched by this module.
// - Nothing else in this service reads it. It is a count, kept for reporting.
//
// The write can never fail or hold up a response:
// - it is started once the handler has its answer and is NOT awaited;
// - every failure is caught here;
// - when the database has no such table yet, or this service may not write it
//   (a release ahead of the database change), nothing is tried again for a
//   minute, so a missing table costs one failed statement a minute at most;
// - when more than a few writes are still under way the database is not
//   keeping up, and a new write is dropped instead of queued behind them;
// - whatever goes wrong leaves one log line a minute at most, whatever the
//   traffic.

export interface NeighborhoodUsage {
  tenantId: string;
  product: string;
  /** The identifier as the caller wrote it. */
  identifier: string;
}

// undefined_table, insufficient_privilege: the database is not set up for the
// record yet. Not an error of this request and not one that clears by itself.
const NOT_SET_UP = new Set(["42P01", "42501"]);
const QUIET_MS = 60_000;
const MAX_IN_FLIGHT = 16;

let skipUntil = 0;
let logAfter = 0;
const inFlight = new Set<Promise<void>>();

/** The CBS code a neighbourhood identifier stands for, or null when it is not one. */
export function neighborhoodCode(identifier: string): string | null {
  if (detectFormat(identifier) !== "cbs_neighborhood") return null;
  return identifier.replaceAll(" ", "").toUpperCase();
}

/**
 * Records one served product response for a neighbourhood. Call it only after
 * the response is built. Returns at once; an identifier that is not a
 * neighbourhood id, or a request without an organization, records nothing.
 */
export function recordNeighborhoodUsage(usage: NeighborhoodUsage, now: () => number = Date.now): void {
  const code = neighborhoodCode(usage.identifier);
  if (!code || !usage.tenantId) return;
  const at = now();
  if (at < skipUntil) return;
  if (inFlight.size >= MAX_IN_FLIGHT) {
    note(at, "neighborhood_usage_dropped_busy", usage.product, null);
    return;
  }
  const write = insert(usage, code, now).finally(() => inFlight.delete(write));
  inFlight.add(write);
}

async function insert(usage: NeighborhoodUsage, code: string, now: () => number): Promise<void> {
  try {
    await sql`
      INSERT INTO application.product_tracker_neighborhood (organization_id, product, neighborhood_id, identifier)
      SELECT ${usage.tenantId}, ${usage.product}, ${code}, ${usage.identifier}
      WHERE NOT EXISTS (
        SELECT 1 FROM application.product_tracker_neighborhood
        WHERE organization_id = ${usage.tenantId}
          AND product = ${usage.product}
          AND neighborhood_id = ${code}
          AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
      )
    `;
  } catch (err) {
    const raw = (err as { code?: unknown } | null)?.code;
    const sqlstate = typeof raw === "string" && /^[A-Z0-9]{5}$/.test(raw) ? raw : null;
    const notSetUp = sqlstate !== null && NOT_SET_UP.has(sqlstate);
    const at = now();
    if (notSetUp) skipUntil = at + QUIET_MS;
    note(at, notSetUp ? "neighborhood_usage_not_set_up" : "neighborhood_usage_not_written", usage.product, sqlstate);
  }
}

// One line a minute at most. The product and the database's error code only:
// the organization and the identifier belong in the record, not in a log.
function note(at: number, event: string, product: string, sqlstate: string | null): void {
  if (at < logAfter) return;
  logAfter = at + QUIET_MS;
  console.warn(JSON.stringify({ event, product, sqlstate }));
}

/** Resolves when every write that was started has ended. For tests and for a clean shutdown. */
export async function neighborhoodUsageSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/** Forgets the quiet periods. For tests. */
export function resetNeighborhoodUsage(): void {
  skipUntil = 0;
  logAfter = 0;
}

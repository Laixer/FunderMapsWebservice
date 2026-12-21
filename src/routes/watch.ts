import { Hono } from "hono";
import { sql } from "../db.ts";
import { clampId, errorJson } from "../errors.ts";
import { detectFormat, resolveBuilding, type IdFormat } from "../geocoder.ts";
import type { AppEnv } from "../index.ts";

// DELETE /v4/watch/{id}: an organization stops the change notices for one
// address before its watch period is over (issue Laixer/FunderMapsStudio#30;
// API.md §9 is the contract).
//
// A watch is opened by a product request, not by this service: a nightly step
// reads the usage record and opens one per organization and identifier. This
// route only ends one early. It is the single write this service does besides
// the usage record, and it goes through ONE database function,
// application.close_watch(organization, identifier, building): the service's
// role may execute it and has no right on the tables behind it.
//
// - `{id}` is the identifier the address was requested with, in any of the
//   forms the product routes accept for a building or an address. The function
//   matches the spelling as given and the standard forms of the same id (16 or
//   15 digits, with the prefix in upper or lower case).
// - The id is resolved to its building as for a product request, and the
//   building goes along: the function needs it to end the watch of a request
//   made today, which the nightly step has not opened yet. An id that does not
//   resolve (an address that left BAG since the request) is NOT an error here:
//   it can still have a running watch, which is closed all the same.
// - The organization is the one the API key belongs to. A key can never name
//   another organization.
// - Never billed and not rate limited: the route is mounted without the usage
//   tracker, and the limits count billable events only.
// - Idempotent: closing twice gives the same answer, with the first moment.
const watch = new Hono<AppEnv>();

const CLOSABLE: ReadonlySet<IdFormat> = new Set<IdFormat>([
  "bag_address",
  "bag_legacy_address",
  "bag_building",
  "bag_legacy_building",
]);

// The database has no such function yet (42883), or this service's role may not
// call it (42501): the release is ahead of the database change it needs. Fail
// closed and say so, rather than answer a generic 500.
const NOT_SET_UP = new Set(["42883", "42501"]);

function isNotSetUp(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && NOT_SET_UP.has(code);
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

watch.delete("/:id", async (c) => {
  const id = c.req.param("id");
  if (!CLOSABLE.has(detectFormat(id))) {
    return errorJson(
      c,
      404,
      "identifier_invalid",
      `Identifier '${clampId(id)}' is not a recognized building or address identifier format.`,
    );
  }

  const resolution = await resolveBuilding(id);
  const buildingId = resolution.ok ? resolution.externalId : null;

  let rows: { status: string; closed_at: unknown; ends_at: unknown }[];
  try {
    rows = await sql`
      SELECT status, closed_at, ends_at
      FROM application.close_watch(${c.get("tenantId")}::uuid, ${id}::text, ${buildingId}::text)
    `;
  } catch (err) {
    if (!isNotSetUp(err)) throw err;
    console.error(
      JSON.stringify({
        event: "watch_close_not_set_up",
        sqlstate: (err as { code?: string }).code,
      }),
    );
    return errorJson(
      c,
      503,
      "watch_unavailable",
      "Closing a watch is not available on this service yet. Nothing was changed.",
    );
  }

  const row = rows[0];
  if (!row) {
    return errorJson(
      c,
      404,
      "watch_not_found",
      `Your organization has no watch on '${clampId(id)}'. Nothing was changed.`,
    );
  }

  return c.json({
    id,
    status: row.status === "closed" ? "closed" : "ended",
    closedAt: iso(row.closed_at),
    endsAt: iso(row.ends_at),
  });
});

export default watch;

import { createMiddleware } from "hono/factory";
import { sql } from "./db.ts";
import type { AppEnv } from "./index.ts";

/**
 * The log line for a usage row that could not be written: the product and the database's error code, so a failure
 * can be counted. No organisation, building or identifier: those belong in the usage table, not in a log.
 */
export function trackerFailureLine(product: string, err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return `usage row not written: product=${product} code=${typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? code : "unknown"}`;
}

type UsageRow = NonNullable<AppEnv["Variables"]["tracker"]>;

/**
 * How the usage row names the API key: the id of its row in `auth.apikey`, or `legacy:` and the id for an older key of
 * `application.auth_key` (both tables hold UUIDs, so the id alone doesn't say which). Never the key itself. Null when
 * the request has none.
 */
export function usageKey(id: string | undefined, source: AppEnv["Variables"]["apiKeySource"] | undefined): string | null {
  if (!id) return null;
  return source === "legacy" ? `legacy:${id}` : id;
}

// The column for the key can come after this release: until it is there a row is written without it. The database is
// asked again once a minute, so the key is recorded within a minute of the column.
const NO_SUCH_COLUMN = "42703";
const ASK_AGAIN_MS = 60_000;
let withoutKeyUntil = 0;

/**
 * One row per organization, product and building per 24 hours. The key is only written down: it is no part of that rule,
 * so of two keys that ask for the same building the first one is on the row.
 */
async function insert(row: UsageRow, key: string | null): Promise<void> {
  if (key !== null && Date.now() >= withoutKeyUntil) {
    try {
      await sql`
        INSERT INTO application.product_tracker (organization_id, product, building_id, identifier, api_key_id)
        SELECT ${row.tenantId}, ${row.product}, ${row.buildingId}, ${row.identifier}, ${key}
        WHERE NOT EXISTS (
          SELECT 1 FROM application.product_tracker
          WHERE organization_id = ${row.tenantId}
            AND product = ${row.product}
            AND building_id = ${row.buildingId}
            AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
        )
      `;
      return;
    } catch (err) {
      // Refused before it ran, so nothing was written: the row still has to be.
      if ((err as { code?: unknown } | null)?.code !== NO_SUCH_COLUMN) throw err;
      withoutKeyUntil = Date.now() + ASK_AGAIN_MS;
    }
  }
  await sql`
    INSERT INTO application.product_tracker (organization_id, product, building_id, identifier)
    SELECT ${row.tenantId}, ${row.product}, ${row.buildingId}, ${row.identifier}
    WHERE NOT EXISTS (
      SELECT 1 FROM application.product_tracker
      WHERE organization_id = ${row.tenantId}
        AND product = ${row.product}
        AND building_id = ${row.buildingId}
        AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
    )
  `;
}

export const trackerMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  await next();

  const tracker = c.get("tracker");
  if (!tracker) return;

  try {
    await insert(tracker, usageKey(c.get("apiKeyId"), c.get("apiKeySource")));
  } catch (err) {
    // Tracking failure must never break the response; it is logged so it can be counted.
    console.error(trackerFailureLine(tracker.product, err));
  }
});

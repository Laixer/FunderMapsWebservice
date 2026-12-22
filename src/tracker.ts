import { createMiddleware } from "hono/factory";
import { sql } from "./db.ts";
import { isDatabaseUnavailable } from "./db-errors.ts";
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

// The waits before a write is tried again after the connection to the database was lost. The statement looks for its own
// row, so trying again never makes a second one, also when the lost try had been committed.
const RETRY_AFTER_MS = [200, 1000, 3000];

// Identical requests that arrive together: each statement runs before the other's row is there, so each would write one.
// They share one write.
const writing = new Map<string, Promise<void>>();

function writeOnce(row: UsageRow): Promise<void> {
  const key = `${row.tenantId}|${row.product}|${row.buildingId}`;
  let write = writing.get(key);
  if (!write) {
    write = insert(row).finally(() => writing.delete(key));
    writing.set(key, write);
  }
  return write;
}

async function insert(row: UsageRow, attempt = 0): Promise<void> {
  try {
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
  } catch (err) {
    const wait = RETRY_AFTER_MS[attempt];
    if (wait !== undefined && isDatabaseUnavailable(err)) {
      await Bun.sleep(wait);
      return insert(row, attempt + 1);
    }
    // Tracking failure must never break the response; it is logged so it can be counted.
    console.error(trackerFailureLine(row.product, err));
  }
}

export const trackerMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  const row = c.get("tracker");
  if (row) await writeOnce(row);
});

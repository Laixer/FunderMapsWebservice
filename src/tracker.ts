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

export const trackerMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  await next();

  const tracker = c.get("tracker");
  if (!tracker) return;

  try {
    await sql`
      INSERT INTO application.product_tracker (organization_id, product, building_id, identifier)
      SELECT ${tracker.tenantId}, ${tracker.product}, ${tracker.buildingId}, ${tracker.identifier}
      WHERE NOT EXISTS (
        SELECT 1 FROM application.product_tracker
        WHERE organization_id = ${tracker.tenantId}
          AND product = ${tracker.product}
          AND building_id = ${tracker.buildingId}
          AND create_date > CURRENT_TIMESTAMP - interval '24 hours'
      )
    `;
  } catch (err) {
    // Tracking failure must never break the response; it is logged so it can be counted.
    console.error(trackerFailureLine(tracker.product, err));
  }
});

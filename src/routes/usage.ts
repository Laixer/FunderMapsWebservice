import { Hono } from "hono";
import { sql } from "../db.ts";
import type { AppEnv } from "../index.ts";

const usage = new Hono<AppEnv>();

// The days and months come from the count per UTC day that a trigger keeps next to the usage record
// (application.product_tracker_count, the rate limit's own source): a few hundred rows instead of every row of the year.
// That count starts on 2026-11-01, so the all-time total still counts the record itself.
usage.get("/", async (c) => {
  const tenantId = c.get("tenantId");

  const [daily, monthly, total] = await Promise.all([
    sql`
      SELECT day AS date, sum(count)::int AS count
      FROM application.product_tracker_count
      WHERE organization_id = ${tenantId}
        AND day >= CURRENT_DATE - 30
      GROUP BY day
      ORDER BY date
    `,
    sql`
      SELECT date_trunc('month', day)::date AS month, sum(count)::int AS count
      FROM application.product_tracker_count
      WHERE organization_id = ${tenantId}
        AND day >= date_trunc('year', CURRENT_DATE)
      GROUP BY date_trunc('month', day)
      ORDER BY month
    `,
    sql`
      SELECT count(*)::int AS count
      FROM application.product_tracker
      WHERE organization_id = ${tenantId}
    `,
  ]);

  return c.json({
    daily,
    monthly,
    total: total[0]?.count ?? 0,
  });
});

export default usage;

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { secureHeaders } from "hono/secure-headers";
import { clampId, errorJson } from "./errors.ts";
import { env } from "./config.ts";
import { sql } from "./db.ts";
import { authMiddleware } from "./auth.ts";
import { trackerMiddleware } from "./tracker.ts";
import productRoutes from "./routes/product.ts";
import usageRoutes from "./routes/usage.ts";
import watchRoutes from "./routes/watch.ts";
import { healthRoutes } from "./routes/health.ts";
import { databaseReady } from "./health.ts";
import { mcpHandler } from "./mcp.ts";
import { versionMiddleware } from "./version.ts";
import {
  DATABASE_RETRY_AFTER_SECONDS,
  handleUnhandledRejection,
  isDatabaseUnavailable,
  logDatabaseUnavailable,
} from "./db-errors.ts";

const shutdown = async () => {
  console.log("Shutting down...");
  await sql.end({ timeout: 5 });
  process.exit(0);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// A database blip must not take the process down — see src/db-errors.ts.
// Only when running as the server: tests import this module and keep the
// test runner's own unhandled-rejection reporting.
if (import.meta.main) {
  process.on("unhandledRejection", (reason) => handleUnhandledRejection(reason));
}

export type AppEnv = {
  Variables: {
    userId: string;
    tenantId: string;
    apiKeyId: string;
    apiKeySource: "ba" | "legacy";
    tracker?: {
      tenantId: string;
      product: string;
      buildingId: string;
      identifier: string;
    };
  };
};

export const app = new Hono<AppEnv>();

app.use("*", logger());

// Security response headers — HSTS, nosniff, frame-options, referrer-policy.
// Same call as FunderMapsApi's middleware stack, deliberately kept identical
// so both surfaces answer with the same header set.
//
// Safe on this surface: every consumer is server-to-server (API-key auth, no
// CORS middleware, so browsers can't call us cross-origin anyway), and these
// headers are browser-enforced only — they change no response body and no
// status code. In particular `cross-origin-resource-policy: same-origin` does
// not affect server-side callers like the banks/NWWI integrations.
app.use("*", secureHeaders());

app.onError((err, c) => {
  // A deliberate HTTP answer keeps its own status and body. The MCP handler
  // (src/mcp.ts) throws one for a request it refuses, an unsupported protocol
  // version among them, which once reached the client as a generic 500 (issue #44).
  if (err instanceof HTTPException) return err.getResponse();
  // The database dropped out from under the request (failover, maintenance):
  // not a bug in this request, so 503 with a retry hint rather than a 500.
  // Nothing was billed — the tracker only runs for a handler that succeeded.
  if (isDatabaseUnavailable(err)) {
    logDatabaseUnavailable("request", err, {
      method: c.req.method,
      path: clampId(new URL(c.req.url).pathname),
    });
    c.header("Retry-After", String(DATABASE_RETRY_AFTER_SECONDS));
    return errorJson(
      c,
      503,
      "service_unavailable",
      `The service is temporarily unavailable. Retry after ${DATABASE_RETRY_AFTER_SECONDS} seconds.`,
    );
  }
  console.error(err);
  return errorJson(
    c,
    500,
    "internal_server_error",
    "An unexpected error occurred. If the problem persists, contact FunderMaps support.",
  );
});

// Liveness for the deployment's own probes (container-direct; the front only
// routes /v4, so it is never public). Dependency-free on purpose — see src/health.ts.
app.get("/health", (c) => c.json({ status: "ok" }));

// Public readiness check for API consumers (issue Laixer/FunderMaps#1014).
// Unauthenticated and outside /v4/product/*, so never tracked or billed.
app.route("/v4/health", healthRoutes(databaseReady));

// versionMiddleware stamps every delivery with the model run it came from (#47).
app.use("/v4/product/*", authMiddleware, trackerMiddleware, versionMiddleware);
app.route("/v4/product", productRoutes);

app.use("/v4/usage/*", authMiddleware);
app.route("/v4/usage", usageRoutes);

// Closing a watch (change notices, API.md §9). Authenticated like every other
// route, but NOT behind trackerMiddleware: it is no product, so it leaves no
// usage row and is never billed.
app.use("/v4/watch/*", authMiddleware);
app.route("/v4/watch", watchRoutes);

// MCP endpoint (Streamable HTTP, stateless). Auth runs here so callers get the
// same JSON 401 as every other route; billing/rate limits run inside the
// in-process dispatch to the product routes — see src/mcp.ts.
app.use("/v4/mcp", authMiddleware);
app.all("/v4/mcp", mcpHandler(app));

app.notFound((c) =>
  errorJson(
    c,
    404,
    "route_not_found",
    `Unknown endpoint: ${c.req.method} ${clampId(new URL(c.req.url).pathname)}`,
  ),
);

export default {
  port: env.PORT,
  fetch: app.fetch,
};

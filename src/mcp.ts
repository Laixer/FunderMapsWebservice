// MCP (Model Context Protocol) surface over the /v4 product API.
//
// `POST /v4/mcp` is a stateless Streamable-HTTP MCP endpoint. Every tool is a
// thin wrapper around an existing /v4 route: the tool handler dispatches an
// in-process request (Hono `app.request()`, no network hop) to the same route
// with the caller's own `Authorization: Bearer` header. That means auth (and
// its 60s cache), `product_tracker` billing, dedup and per-organization rate limits all
// run exactly as they do for a REST call — an agent calling `get_analysis` is
// indistinguishable from a curl to `/v4/product/analysis/:id` in the billing
// data. No SQL is duplicated here; the only query this file owns is the
// (free, untracked) address → building lookup in `find_building`.
//
// Stateless on purpose: no session ids, no SSE keep-alive — nothing for a
// proxy's idle timeout to kill. One POST carries JSON-RPC message(s), one JSON
// body answers them.
//
// The protocol is small enough to speak ourselves (FunderMapsStudio#263: fewer
// packages): `initialize`, `ping`, `tools/list`, `tools/call`, and the
// Streamable HTTP rules for a stateless JSON server (Accept, Content-Type, the
// `mcp-protocol-version` header, batches, notifications → 202). The answers are
// the ones the MCP SDK and @hono/mcp gave before, request for request.

import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { sql } from "./db.ts";
import { clampId } from "./errors.ts";
import { detectFormat } from "./geocoder.ts";
import type { AppEnv } from "./index.ts";

export const MCP_SERVER_NAME = "fundermaps-webservice";
export const MCP_SERVER_VERSION = "4.0.0";

/** Performs an in-process GET against the app, carrying the caller's auth. */
export type Dispatch = (path: string) => Promise<Response>;

const ID_DESCRIPTION =
  "Building or address identifier. Accepted: BAG pand `NL.IMBAG.PAND.{16 digits}`, " +
  "BAG nummeraanduiding `NL.IMBAG.NUMMERAANDUIDING.{16 digits}`, or the legacy 16-digit " +
  "forms. Use `find_building` first if you only have a postal code + house number.";

interface ProductTool {
  name: string;
  title: string;
  path: string;
  description: string;
}

// One tool per billable product route. `path` is the /v4 route prefix the
// tool forwards to; the product string billed is whatever that route sets.
export const PRODUCT_TOOLS: readonly ProductTool[] = [
  {
    name: "get_analysis",
    title: "Full foundation analysis",
    path: "/v4/product/analysis",
    description:
      "Full foundation risk analysis for one building: foundation type, construction year, " +
      "drystand / bio-infection / dewatering-depth risks with reliability, restoration cost " +
      "estimate, recovery type, subsidence velocity, address count. Called with an address id " +
      "(nummeraanduiding) it also gives `restorationCostsResidence`, the part of the costs for " +
      "that one home. Billable (product `analysis3`).",
  },
  {
    name: "get_risk",
    title: "Foundation risk (valuation subset)",
    path: "/v4/product/risk",
    description:
      "Subset of `get_analysis` aimed at valuation chains and dashboards: foundation type, the " +
      "three risk classes with reliability, restoration costs (and, called with an address id, " +
      "the part for that one home), recovery type. Billable (`risk3`).",
  },
  {
    name: "get_light",
    title: "Overall foundation risk (single verdict)",
    path: "/v4/product/light",
    description:
      "Minimal output with one derived `overallRisk` letter (a–e) for the building and its " +
      "reliability, nothing else. Use when you need a single answer. Billable (`light3`).",
  },
  {
    name: "get_facade_scan",
    title: "Façade scan outcome",
    path: "/v4/product/facade_scan",
    description:
      "Outcome of the most recent FunderMaps façade scan (QuickScan) for the building within the " +
      "last 3 years, if any: observed damage and the resulting façade risk, plus a 1-hour signed " +
      "link to the attest (`resource`) when its document is one: at most two pages. Billable (`facade_scan4`).",
  },
  {
    name: "get_foundation_research",
    title: "Foundation research outcome",
    path: "/v4/product/foundation-research",
    description:
      "Outcome of the most recent documented foundation research (funderingsonderzoek) for the " +
      "building within the last 5 years, if any: type, damage cause, recovery advice, contractor. " +
      "A 1-hour signed link to the attest (`resource`) when the document is one (at most two pages); " +
      "the full research report is not part of it. Billable (`foundation_research4`).",
  },
  {
    name: "get_statistics",
    title: "Neighbourhood statistics",
    path: "/v4/product/statistics",
    description:
      "Aggregate foundation statistics for the CBS neighbourhood (`BU{8 digits}`) that contains " +
      "the given building or address, or for a neighbourhood id directly: foundation type, " +
      "construction year and risk distributions, incident / inquiry / recovery counts per year. " +
      "Billable (`statistics3`).",
  },
];

interface ErrorBody {
  code?: string;
  message?: string;
}

// Turns a /v4 response into an MCP tool result. 200 → the JSON body as both
// human-readable text and `structuredContent`; anything else → `isError` with
// the route's structured `code` + `message` so the model can pick a follow-up
// (wrong id vs. no data vs. rate limited) without parsing prose.
export async function toToolResult(res: Response) {
  const body = (await res.json().catch(() => null)) as unknown;
  if (res.ok) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(body) }],
      structuredContent: body as Record<string, unknown>,
    };
  }
  const err = (body ?? {}) as ErrorBody;
  const code = err.code ?? `http_${res.status}`;
  const message = err.message ?? res.statusText;
  const retryAfter = res.headers.get("Retry-After");
  const text =
    res.status === 429 && retryAfter
      ? `${code}: ${message} Retry after ${retryAfter} seconds.`
      : `${code}: ${message}`;
  return {
    isError: true,
    content: [{ type: "text" as const, text }],
    structuredContent: { error: code, message, status: res.status },
  };
}

// Free (untracked) address lookup so an agent holding "3011AD 12" can get to a
// BAG pand id. geocoder.address.building_id already stores the pand external
// id, and address_postal_code_idx makes this one index scan.
export async function findBuilding(postalCode: string, houseNumber: string) {
  const pc = postalCode.replaceAll(" ", "").toUpperCase();
  const nr = houseNumber.replaceAll(" ", "").toLowerCase();
  if (!/^\d{4}[A-Z]{2}$/.test(pc)) {
    return { matches: [], error: "postal_code_invalid" as const };
  }
  const rows = await sql`
    SELECT
      external_id  AS "addressId",
      building_id  AS "buildingId",
      street,
      building_number AS "houseNumber",
      postal_code  AS "postalCode",
      city
    FROM geocoder.address
    WHERE postal_code = ${pc}
      AND (lower(building_number) = ${nr} OR lower(building_number) LIKE ${nr + "%"})
    ORDER BY (lower(building_number) = ${nr}) DESC, building_number
    LIMIT 20
  `;
  return { matches: rows as Record<string, unknown>[] };
}

/** Protocol versions this server speaks; the first is the newest. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]!;
// What a request without an `mcp-protocol-version` header is taken to speak.
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const INSTRUCTIONS =
  "FunderMaps: foundation (fundering) data for buildings in the Netherlands. Identify a " +
  "building by BAG id; if you only have an address, call `find_building` first. A product " +
  "tool takes the building id or the address id; the answer is about the building either " +
  "way, except `restorationCostsResidence`, which needs the address id. Product " +
  "tools are billed per building per 24h, identical to the REST API — prefer `get_light` " +
  "for a single verdict and `get_analysis` when you need the underlying fields. " +
  "Risk letters run a (lowest) to e (highest). `reliability` tells you how the value was " +
  "established: `established` = measured on this building, `indicative` = modelled.";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export interface Tool {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  run: (args: Record<string, unknown>) => Promise<ToolResult>;
}

/** The tool catalogue, bound to one caller's in-process dispatch. */
export function buildTools(dispatch: Dispatch): Tool[] {
  const tools: Tool[] = [
    {
      name: "find_building",
      title: "Find building by postal code + house number",
      description:
        "Resolve a Dutch postal code (e.g. `3011AD`) and house number (e.g. `12` or `25bis`) to " +
        "BAG address and building identifiers. Returns up to 20 matches (exact house number " +
        "first). Free — not a billable product call.",
      input: z.object({
        postalCode: z.string().min(6).max(7).describe("Dutch postal code, e.g. 3011AD or 3011 AD"),
        houseNumber: z.string().min(1).max(16).describe("House number incl. suffix, e.g. 12, 25bis, 15a"),
      }),
      run: async (args) => {
        const { postalCode, houseNumber } = args as { postalCode: string; houseNumber: string };
        const result = await findBuilding(postalCode, houseNumber);
        if ("error" in result) {
          return {
            isError: true,
            content: [{ type: "text", text: `${result.error}: '${clampId(postalCode)}' is not a Dutch postal code.` }],
          };
        }
        if (result.matches.length === 0) {
          return {
            isError: true,
            content: [{ type: "text", text: `address_not_found: no BAG address at ${postalCode} ${houseNumber}.` }],
            structuredContent: { matches: [] },
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result.matches) }],
          structuredContent: { matches: result.matches },
        };
      },
    },
  ];

  for (const tool of PRODUCT_TOOLS) {
    tools.push({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      input: z.object({
        id: z.string().min(1).max(64).describe(
          tool.name === "get_statistics"
            ? ID_DESCRIPTION + " Also accepts a CBS neighbourhood id `BU{8 digits}`."
            : ID_DESCRIPTION,
        ),
      }),
      run: async (args) => {
        const { id } = args as { id: string };
        // Cheap pre-check so a garbage id never reaches the route (the route
        // would 404 anyway; this just saves the in-process round-trip).
        if (detectFormat(id) === "unknown") {
          return {
            isError: true,
            content: [{ type: "text", text: `identifier_invalid: '${clampId(id)}' is not a recognized identifier format.` }],
            structuredContent: { error: "identifier_invalid", status: 404 },
          };
        }
        return toToolResult(await dispatch(`${tool.path}/${encodeURIComponent(id)}`));
      },
    });
  }

  tools.push({
    name: "get_usage",
    title: "API usage for your organisation",
    description:
      "Billable product calls made by your organisation: per day (last 30 days), per month " +
      "(this year) and total. Free.",
    input: z.object({}),
    run: async () => toToolResult(await dispatch("/v4/usage")),
  });

  return tools;
}

/** The `tools/list` entries: JSON Schema (draft-07) of each tool's input. */
export function listTools(tools: Tool[]) {
  return tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input, { target: "draft-7", io: "input" }),
    execution: { taskSupport: "forbidden" },
  }));
}

const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

// A zod issue list as one message, the way the MCP SDK words it: "<message> at <path>" per issue.
function issueText(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((i) => {
      if (!i.path?.length) return i.message;
      const path = i.path.reduce<string>((acc, seg, n) => (n === 0 ? String(seg) : typeof seg === "number" ? `${acc}[${seg}]` : `${acc}.${String(seg)}`), "");
      return `${i.message} at ${path}`;
    })
    .join("\n");
}

/** One `tools/call`: an unknown tool or invalid arguments are a tool error, as is a handler that throws. */
export async function callTool(tools: Tool[], name: string, args: unknown): Promise<ToolResult> {
  try {
    const tool = tools.find((t) => t.name === name);
    if (!tool) return toolError(`MCP error -32602: Tool ${name} not found`);
    const parsed = await tool.input.safeParseAsync(args ?? {});
    if (!parsed.success) {
      return toolError(`MCP error -32602: Input validation error: Invalid arguments for tool ${name}: ${issueText(parsed.error.issues)}`);
    }
    // content, structuredContent, isError: the order the SDK gave its answers in
    const { content, structuredContent, isError } = await tool.run(parsed.data as Record<string, unknown>);
    return { content, ...(structuredContent !== undefined && { structuredContent }), ...(isError !== undefined && { isError }) };
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
}

// --- JSON-RPC ---------------------------------------------------------------

type Id = string | number;
type Message = { jsonrpc: "2.0"; id?: Id; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === "string" || (typeof v === "number" && Number.isInteger(v));
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));

/** Whether a value is one JSON-RPC 2.0 message: a request, a notification, a result or an error. */
function isMessage(m: unknown): m is Message {
  if (!isObject(m) || m.jsonrpc !== "2.0") return false;
  const paramsOk = m.params === undefined || isObject(m.params);
  if (typeof m.method === "string") {
    if ("id" in m) return isId(m.id) && paramsOk && onlyKeys(m, ["jsonrpc", "id", "method", "params"]);
    return paramsOk && onlyKeys(m, ["jsonrpc", "method", "params"]);
  }
  if (!isId(m.id)) return false;
  if ("result" in m) return isObject(m.result) && onlyKeys(m, ["jsonrpc", "id", "result"]);
  if ("error" in m) return isObject(m.error) && Number.isInteger(m.error.code) && typeof m.error.message === "string" && onlyKeys(m, ["jsonrpc", "id", "error"]);
  return false;
}
const isRequest = (m: Message): m is Message & { id: Id; method: string } => typeof m.method === "string" && "id" in m;

// The request shapes the SDK checked. A failure answers -32603 with zod's issue list, as before.
const InitializeRequest = z.object({
  method: z.literal("initialize"),
  params: z.looseObject({
    protocolVersion: z.string(),
    capabilities: z.looseObject({}),
    clientInfo: z.looseObject({ name: z.string(), version: z.string() }),
  }),
});
const CallToolRequest = z.object({
  method: z.literal("tools/call"),
  params: z.looseObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }),
});
const isInitializeRequest = (m: Message) => isRequest(m) && InitializeRequest.safeParse(m).success;

const answer = (id: Id, result: unknown) => ({ result, jsonrpc: "2.0" as const, id });
const failure = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });

/** Answers one request. Methods other than these four are not found. */
export async function handleRequest(request: Message & { id: Id; method: string }, tools: Tool[]) {
  switch (request.method) {
    case "initialize": {
      const p = InitializeRequest.safeParse(request);
      if (!p.success) return failure(request.id, -32603, p.error.message);
      const asked = p.data.params.protocolVersion;
      return answer(request.id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return answer(request.id, {});
    case "tools/list":
      return answer(request.id, { tools: listTools(tools) });
    case "tools/call": {
      const p = CallToolRequest.safeParse(request);
      if (!p.success) return failure(request.id, -32603, p.error.message);
      return answer(request.id, await callTool(tools, p.data.params.name, p.data.params.arguments));
    }
    default:
      return failure(request.id, -32601, "Method not found");
  }
}

// An HTTP-level refusal: a JSON-RPC error without an id, thrown so app.onError returns it as it is.
function refuse(status: 400 | 406 | 415, code: number, message: string, data?: string): never {
  const error = data === undefined ? { code, message } : { code, message, data };
  throw new HTTPException(status, { res: Response.json({ jsonrpc: "2.0", error, id: null }, { status }) });
}

/**
 * Hono handler for `/v4/mcp`. Must run behind `authMiddleware` so that an
 * unauthenticated caller gets the normal JSON 401 instead of an MCP handshake;
 * the validated bearer is then forwarded verbatim on every in-process dispatch.
 */
export function mcpHandler(app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> }) {
  return async (c: Context<AppEnv>) => {
    // Stateless means POST only: there is no session to resume over GET/SSE
    // and nothing to DELETE. Answer the way the MCP spec suggests (405 +
    // JSON-RPC error) instead of opening a stream.
    if (c.req.method !== "POST") {
      return c.json(
        {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed. This MCP endpoint is stateless: POST only." },
          id: null,
        },
        405,
        { Allow: "POST" },
      );
    }

    const accept = c.req.header("Accept") ?? "*/*";
    if (!accept.includes("application/json") && !accept.includes("text/event-stream") && !accept.includes("*/*")) {
      refuse(406, -32000, "Not Acceptable: Client must accept application/json or text/event-stream");
    }
    if (!c.req.header("Content-Type")?.includes("application/json")) {
      refuse(415, -32000, "Unsupported Media Type: Content-Type must be application/json");
    }
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch (err) {
      refuse(400, -32700, "Parse error", String(err));
    }
    const messages = Array.isArray(raw) ? raw : [raw];
    if (!messages.every(isMessage)) refuse(400, -32700, "Parse error", "Not a JSON-RPC 2.0 message.");

    if (messages.some(isInitializeRequest)) {
      if (messages.length > 1) refuse(400, -32600, "Invalid Request: Only one initialization request is allowed");
    } else {
      // The header may list several versions; the last one counts.
      const header = c.req.header("mcp-protocol-version");
      const version = header ? header.split(",").map((v) => v.trim()).pop()! : DEFAULT_PROTOCOL_VERSION;
      if (!SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        refuse(400, -32000, `Bad Request: Unsupported protocol version (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`);
      }
    }

    // Notifications and client responses need no answer.
    const requests = messages.filter(isRequest);
    if (requests.length === 0) return c.body(null, 202, { "Content-Type": "application/json" });

    const authorization = c.req.header("Authorization") ?? "";
    const tools = buildTools(async (path) => app.request(path, { headers: { Authorization: authorization } }));
    const answers = await Promise.all(requests.map((r) => handleRequest(r, tools)));
    return c.json(answers.length === 1 ? answers[0] : answers);
  };
}

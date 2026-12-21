import { sql } from "./db.ts";

// The log line that says why a request was refused with a 401.
//
// The caller is told the same as ever: `missing_api_key` or `invalid_api_key`,
// no reason. The reason goes to our own log, with the organization when the
// key is still in one of the two key tables, so a refused run can be traced
// without asking the caller:
//
//   {"event":"key_refused","why":"expired","refused":1,"organizationId":"…","apiKeyId":"…","apiKeySource":"ba"}
//
// `why`:
// - no_key           no `Authorization: Bearer …`
// - unknown          in neither table: never issued, mistyped, or deleted
// - disabled         switched off
// - expired          past its end date
// - no_organization  the key itself is fine, but its owner is not (or no
//                    longer) a member of the organization it counts for
// - not_checked      the reason was not looked up: the budget below is spent,
//                    or the lookup failed
//
// Never in the line: the key, any part of it, or its hash.
//
// It can never fail or hold up a response, and stays small in a burst:
// - nothing here is awaited by the request, and every failure is caught;
// - one lookup and one line a minute per key: the refusals in between are
//   counted, and the next line's `refused` includes them;
// - at most MAX_LOOKUPS lookups a minute over all keys, MAX_IN_FLIGHT at a
//   time. What is over that shares one `not_checked` line a minute.

export type RefusalReason = "no_key" | "unknown" | "disabled" | "expired" | "no_organization" | "not_checked";

interface KeyRow {
  why: RefusalReason;
  organizationId: string | null;
  apiKeyId: string;
  apiKeySource: "ba" | "legacy";
}

const QUIET_MS = 60_000;
const MAX_LOOKUPS = 60;
const MAX_IN_FLIGHT = 4;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Per subject (a key's hash, or the reason for lines about no single key): when
// its last line was, and how many refusals came after it. In memory only.
const subjects = new Map<string, { at: number; held: number }>();
let minuteStart = 0;
let lookups = 0;
const inFlight = new Set<Promise<void>>();

/** A request without a key was refused. */
export function noteMissingKey(at: number = Date.now()): void {
  noteWithoutLookup("no_key", at);
}

/** A request with a key was refused. Takes the two hashes the key check already made. Returns at once. */
export function noteRefusedKey(keyHashHex: string, keyHashB64Url: string, at: number = Date.now()): void {
  if (holdQuiet(keyHashB64Url, at)) return;

  if (at >= minuteStart + QUIET_MS) {
    minuteStart = at;
    lookups = 0;
  }
  if (lookups >= MAX_LOOKUPS || inFlight.size >= MAX_IN_FLIGHT) {
    noteWithoutLookup("not_checked", at);
    return;
  }
  lookups++;
  const refused = startLine(keyHashB64Url, at);
  const work = explain(keyHashHex, keyHashB64Url, refused).finally(() => inFlight.delete(work));
  inFlight.add(work);
}

function noteWithoutLookup(why: "no_key" | "not_checked", at: number): void {
  if (!holdQuiet(why, at)) write({ why, refused: startLine(why, at) });
}

/** True when this subject had a line less than a minute ago: the refusal is counted for the next one. */
function holdQuiet(subject: string, at: number): boolean {
  const last = subjects.get(subject);
  if (!last || at >= last.at + QUIET_MS) return false;
  last.held++;
  return true;
}

/** Starts a new minute for this subject; how many refusals its line stands for. */
function startLine(subject: string, at: number): number {
  // Forgetting what is over two minutes old keeps the map as small as the lookup budget, and keeps an old burst's
  // remainder out of a line written much later.
  for (const [s, last] of subjects) if (at >= last.at + 2 * QUIET_MS) subjects.delete(s);
  const refused = 1 + (subjects.get(subject)?.held ?? 0);
  subjects.set(subject, { at, held: 0 });
  return refused;
}

async function explain(keyHashHex: string, keyHashB64Url: string, refused: number): Promise<void> {
  try {
    const row = await findKey(keyHashHex, keyHashB64Url);
    write(row ? { why: row.why, refused, organizationId: row.organizationId, apiKeyId: row.apiKeyId, apiKeySource: row.apiKeySource } : { why: "unknown", refused });
  } catch {
    write({ why: "not_checked", refused });
  }
}

// The key's row without the conditions of the check in src/auth.ts, which found
// none that counts. Same tables, same indexes, same choice of organization: the
// one in the key's metadata, else its owner's oldest membership.
async function findKey(keyHashHex: string, keyHashB64Url: string): Promise<KeyRow | null> {
  const rows = await sql`
    (SELECT 'legacy' AS source, ak.id::text AS api_key_id,
            CASE WHEN ak.expires_at <= now() THEN 'expired' ELSE 'no_organization' END AS why,
            (SELECT ou.organization_id::text FROM auth.organization_user ou
             WHERE ou.user_id = ak.user_id
             ORDER BY ou.created_at, ou.organization_id LIMIT 1) AS organization_id
     FROM application.auth_key ak
     WHERE ak.key_hash = ${keyHashHex}
     LIMIT 1)
    UNION ALL
    (SELECT 'ba' AS source, ak.id AS api_key_id,
            CASE WHEN ak.enabled IS FALSE THEN 'disabled'
                 WHEN ak.expires_at <= now() THEN 'expired'
                 ELSE 'no_organization' END AS why,
            COALESCE(
              CASE left(ltrim(ak.metadata), 1)
                WHEN '{' THEN ak.metadata::jsonb ->> 'organizationId'
                WHEN '"' THEN (ak.metadata::jsonb #>> '{}')::jsonb ->> 'organizationId'
              END,
              (SELECT ou.organization_id::text FROM auth.organization_user ou
               WHERE ou.user_id = ak.reference_id
               ORDER BY ou.created_at, ou.organization_id LIMIT 1)
            ) AS organization_id
     FROM auth.apikey ak
     WHERE ak.key = ${keyHashB64Url}
     LIMIT 1)
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    why: row.why,
    // Metadata is free text: only an id goes into the log.
    organizationId: UUID.test(row.organization_id ?? "") ? row.organization_id : null,
    apiKeyId: row.api_key_id,
    apiKeySource: row.source,
  };
}

function write(line: { why: RefusalReason; refused: number } & Partial<KeyRow>): void {
  console.log(JSON.stringify({ event: "key_refused", ...line }));
}

/** Resolves when every lookup that was started has ended. For tests. */
export async function refusedKeysSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/** Forgets every count. For tests. */
export function resetRefusedKeys(): void {
  subjects.clear();
  minuteStart = 0;
  lookups = 0;
}

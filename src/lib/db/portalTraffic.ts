/** AZOX: requests and tokens per connection and model, for the LLM Portal traffic page. */
import { getDbInstance } from "./core";
import { getRawProviderConnections } from "./providers";
import { getProviderNodes } from "./providers/nodes";

interface DbLike {
  prepare: <TRow>(sql: string) => { all: (...params: unknown[]) => TRow[] };
}

export interface PortalTrafficRange {
  /** Unix seconds, included. */
  from: number;
  /** Unix seconds, left out. */
  to: number;
  /** Bucket width in seconds. */
  step: number;
}

export interface PortalTrafficBucket {
  t: number;
  connectionId: string | null;
  provider: string | null;
  model: string | null;
  ok: number;
  failed: number;
  tokensIn: number;
  tokensOut: number;
  cached: number;
  /** Null when a finished request did not report it: a part must not pass for the total. */
  cacheWrite: number | null;
  /** What providers reported, null when none did. Zero is also stored for "not reported". */
  reasoning: number | null;
  durationMs: number;
}

export interface PortalTrafficAccount {
  id: string;
  provider: string;
  providerName: string | null;
  label: string | null;
  authType: string | null;
  active: boolean;
  portalId: number | null;
}

// Drivers bind JS numbers as REAL, which would turn "/" into a fractional division.
// 499 is a client that hung up: neither finished nor failed.
const BUCKETS_SQL = `
  SELECT CAST(strftime('%s', timestamp) AS INTEGER) / CAST(? AS INTEGER) * CAST(? AS INTEGER) AS t,
    connection_id AS connectionId, provider, model,
    SUM(success = 1) AS ok,
    SUM(success = 0) AS failed,
    COALESCE(SUM(tokens_input), 0) AS tokensIn,
    COALESCE(SUM(tokens_output), 0) AS tokensOut,
    COALESCE(SUM(tokens_cache_read), 0) AS cached,
    CASE WHEN SUM(success = 1 AND tokens_cache_creation IS NULL) = 0
      THEN COALESCE(SUM(tokens_cache_creation), 0) END AS cacheWrite,
    NULLIF(SUM(tokens_reasoning), 0) AS reasoning,
    COALESCE(SUM(CASE WHEN success = 1 THEN latency_ms END), 0) AS durationMs
  FROM usage_history
  WHERE timestamp >= ? AND timestamp < ? AND (success = 1 OR status IS NOT '499')
  GROUP BY 1, connection_id, provider, model`;

function portalId(providerSpecificData: unknown): number | null {
  const externalId = (providerSpecificData as { portalExternalId?: unknown } | null)
    ?.portalExternalId;
  const match = typeof externalId === "string" ? /^portal-(\d+)$/.exec(externalId) : null;
  return match ? Number(match[1]) : null;
}

/** OAuth connections can be named after their owner's e-mail, which must not leave the router. */
function publicName(name: unknown): string | null {
  return typeof name === "string" && name && !name.includes("@") ? name : null;
}

export async function getPortalTraffic({ from, to, step }: PortalTrafficRange): Promise<{
  accounts: PortalTrafficAccount[];
  buckets: PortalTrafficBucket[];
  failuresSince: null;
}> {
  const [connections, nodes] = await Promise.all([
    getRawProviderConnections({}, undefined, undefined, [
      "id",
      "provider",
      "auth_type",
      "name",
      "display_name",
      "is_active",
      "provider_specific_data",
    ]),
    getProviderNodes(),
  ]);
  const nodeNames = new Map(nodes.map((node) => [node?.id, node?.name]));
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const db = getDbInstance() as unknown as DbLike;

  return {
    accounts: connections.map((connection) => ({
      id: String(connection.id),
      provider: String(connection.provider),
      providerName: publicName(nodeNames.get(connection.provider)),
      label: publicName(connection.displayName) ?? publicName(connection.name),
      authType: typeof connection.authType === "string" ? connection.authType : null,
      active: Boolean(connection.isActive),
      portalId: portalId(connection.providerSpecificData),
    })),
    buckets: db.prepare<PortalTrafficBucket>(BUCKETS_SQL).all(step, step, iso(from), iso(to)),
    failuresSince: null, // failures have always been recorded here
  };
}

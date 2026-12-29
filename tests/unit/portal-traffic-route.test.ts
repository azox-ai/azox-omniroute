import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-portal-traffic-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.PORTAL_SYNC_TOKEN = "portal-secret-token";

const core = await import("../../src/lib/db/core.ts");
const route = await import("../../src/app/api/internal/portal/traffic/route.ts");

type Row = Record<string, unknown>;
type Body = { accounts: Row[]; buckets: Row[]; failuresSince: number | null };

const FROM = Date.UTC(2026, 11, 28, 10) / 1000;
const RANGE = { from: FROM, to: FROM + 3600, step: 60 };
const AUTH = { authorization: "Bearer portal-secret-token" };

function get(query: Record<string, unknown> = RANGE, headers: Record<string, string> = AUTH) {
  const url = new URL("http://localhost/api/internal/portal/traffic");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  return route.GET(new Request(url, { headers }));
}

async function read(query: Record<string, unknown> = RANGE): Promise<Body> {
  const response = await get(query);
  assert.equal(response.status, 200);
  return (await response.json()) as Body;
}

function insert(table: string, row: Row) {
  const keys = Object.keys(row);
  core
    .getDbInstance()
    .prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}

function addConnection(row: Row) {
  const now = new Date().toISOString();
  insert("provider_connections", {
    provider: "codex",
    auth_type: "oauth",
    is_active: 1,
    created_at: now,
    updated_at: now,
    ...row,
  });
}

function addUsage(second: number, row: Row = {}) {
  insert("usage_history", {
    provider: "codex",
    model: "gpt-a",
    connection_id: "c1",
    tokens_input: 100,
    tokens_output: 10,
    tokens_cache_read: 40,
    tokens_cache_creation: 7,
    status: "200",
    success: 1,
    latency_ms: 500,
    timestamp: new Date((FROM + second) * 1000).toISOString(),
    ...row,
  });
}

function cleanup() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test.beforeEach(() => {
  cleanup();
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});
test.after(cleanup);

test("GET needs the Portal token", async () => {
  assert.equal((await get(RANGE, {})).status, 401);
  assert.equal((await get(RANGE, { authorization: "Bearer nope" })).status, 401);
});

test("GET rejects a range it does not serve", async () => {
  const bad = [
    {},
    { ...RANGE, step: 300 },
    { ...RANGE, from: FROM + 1 },
    { ...RANGE, from: "x" },
    { ...RANGE, from: -3600 },
    { ...RANGE, to: FROM },
    { ...RANGE, to: FROM + 86400 + 60 },
  ];
  for (const query of bad) {
    assert.equal((await get(query)).status, 400, JSON.stringify(query));
  }
  assert.equal((await get({ ...RANGE, to: FROM + 86400 })).status, 200);
});

test("requests are summed per minute, connection and model", async () => {
  addUsage(0);
  addUsage(59, { latency_ms: 700 });
  addUsage(60);
  addUsage(61, { model: "gpt-b" });
  addUsage(62, { connection_id: "c2" });

  const { buckets, failuresSince } = await read();
  assert.equal(failuresSince, null);
  assert.equal(buckets.length, 4);
  assert.deepEqual(
    buckets.find((bucket) => bucket.t === FROM),
    {
      t: FROM,
      connectionId: "c1",
      provider: "codex",
      model: "gpt-a",
      ok: 2,
      failed: 0,
      tokensIn: 200,
      tokensOut: 20,
      cached: 80,
      cacheWrite: 14,
      reasoning: null,
      durationMs: 1200,
    }
  );
});

test("reasoning is what was reported, and null when nothing was", async () => {
  addUsage(0, { tokens_reasoning: 6 });
  addUsage(1, { tokens_reasoning: 0 });
  addUsage(60, { tokens_reasoning: 0 });

  const { buckets } = await read();
  assert.deepEqual(
    buckets.map(({ t, reasoning }) => ({ t, reasoning })).sort((a, b) => Number(a.t) - Number(b.t)),
    [
      { t: FROM, reasoning: 6 },
      { t: FROM + 60, reasoning: null },
    ]
  );
});

test("cache writes are null when a finished request did not report them", async () => {
  addUsage(0);
  addUsage(1, { tokens_cache_creation: null });
  addUsage(60, { tokens_cache_creation: 0 });
  addUsage(61, { success: 0, status: "429", tokens_cache_creation: null });

  const { buckets } = await read();
  assert.deepEqual(
    buckets
      .map(({ t, cacheWrite }) => ({ t, cacheWrite }))
      .sort((a, b) => Number(a.t) - Number(b.t)),
    [
      { t: FROM, cacheWrite: null },
      { t: FROM + 60, cacheWrite: 0 },
    ]
  );
});

test("hour steps start on the hour and the end of the range is left out", async () => {
  addUsage(-1);
  addUsage(3599);
  addUsage(3600);

  const { buckets } = await read({ ...RANGE, step: 3600 });
  assert.deepEqual(
    buckets.map(({ t, ok }) => ({ t, ok })),
    [{ t: FROM, ok: 1 }]
  );
});

test("a failure is counted, a client that hung up is not", async () => {
  addUsage(0);
  addUsage(1, {
    success: 0,
    status: "429",
    tokens_input: 0,
    tokens_output: 0,
    tokens_cache_read: 0,
  });
  addUsage(2, {
    success: 0,
    status: null,
    tokens_input: 0,
    tokens_output: 0,
    tokens_cache_read: 0,
  });
  addUsage(3, { success: 0, status: "499", tokens_input: 7 });

  const { buckets } = await read();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].ok, 1);
  assert.equal(buckets[0].failed, 2);
  assert.equal(buckets[0].tokensIn, 100);
  assert.equal(buckets[0].durationMs, 500, "only finished requests count towards the duration");
});

test("accounts carry the Portal id and node name, never an e-mail or a credential", async () => {
  addConnection({
    id: "c1",
    name: "someone@example.com",
    email: "someone@example.com",
    access_token: "secret-access",
    refresh_token: "secret-refresh",
    provider_specific_data: JSON.stringify({ portalExternalId: "portal-3", workspace: "hidden" }),
  });
  addConnection({
    id: "c2",
    name: "Main key",
    provider: "node-1",
    auth_type: "apikey",
    is_active: 0,
    api_key: "secret-key",
  });
  addConnection({
    id: "c3",
    name: "Other",
    provider_specific_data: JSON.stringify({ portalExternalId: "ext-1" }),
  });
  const now = new Date().toISOString();
  insert("provider_nodes", {
    id: "node-1",
    type: "openai-compatible",
    name: "GreenNode",
    created_at: now,
    updated_at: now,
  });

  const body = await read();
  const byId = Object.fromEntries(body.accounts.map((account) => [account.id, account]));
  assert.deepEqual(byId.c1, {
    id: "c1",
    provider: "codex",
    providerName: null,
    label: null,
    authType: "oauth",
    active: true,
    portalId: 3,
  });
  assert.deepEqual(byId.c2, {
    id: "c2",
    provider: "node-1",
    providerName: "GreenNode",
    label: "Main key",
    authType: "apikey",
    active: false,
    portalId: null,
  });
  assert.equal(byId.c3.portalId, null);
  assert.doesNotMatch(JSON.stringify(body), /@|secret|hidden/);
});

test("a database error is not shown to the caller", async (t) => {
  t.mock.method(console, "error", () => {});
  core.getDbInstance().exec("DROP TABLE usage_history");
  const response = await get();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Could not read traffic" });
});

// ENVIRONMENT NOTE (sandbox better-sqlite3 / glibc limitation, not a code defect):
// This test constructs a real better-sqlite3-backed database. better-sqlite3 is a native
// addon; some sandboxes ship a glibc older than the prebuilt binary requires and it fails to
// dlopen here while passing in CI. See tests/unit/_helpers/betterSqlite3Availability.ts.
/**
 * azox deployment overlay: session affinity is removed from this fork. `getSettings()` forces
 * the three affinity switches off after the persisted rows are merged, so neither a stored
 * value nor a dashboard edit can turn pinning back on. `OMNIROUTE_ALLOW_SESSION_AFFINITY=1` is
 * the escape hatch used by the upstream affinity test suites.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Modules that touch src/lib/db/core.ts resolve DATA_DIR at module-load time, so the override
// must be in place before the dynamic imports below.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-affinity-overlay-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "affinity-overlay-test-secret";

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");

test.beforeEach(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(async () => {
  delete process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("overlay forces session affinity off even when the DB enables it", async () => {
  delete process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY;
  await settingsDb.updateSettings({
    sessionAffinityTtlMs: 60_000,
    promptCacheAffinityEnabled: true,
    disableSessionStickiness: false,
  });

  const settings = await settingsDb.getSettings();
  assert.equal(settings.sessionAffinityTtlMs, 0, "pinning TTL must be forced to 0");
  assert.equal(settings.promptCacheAffinityEnabled, false, "rendezvous must be forced off");
  assert.equal(settings.disableSessionStickiness, true, "combo stickiness must be forced off");
});

test("OMNIROUTE_ALLOW_SESSION_AFFINITY=1 restores the persisted values", async () => {
  process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY = "1";
  try {
    await settingsDb.updateSettings({ sessionAffinityTtlMs: 60_000 });

    const settings = await settingsDb.getSettings();
    assert.equal(settings.sessionAffinityTtlMs, 60_000);
  } finally {
    delete process.env.OMNIROUTE_ALLOW_SESSION_AFFINITY;
  }
});
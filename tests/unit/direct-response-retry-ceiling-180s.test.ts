// The fresh-socket retry ceiling for a direct response-start timeout was a flat
// 600s, so an upstream that accepted the connection and then produced ZERO
// bytes held a fresh socket for ten minutes before the gateway gave up
// (observed: `Direct response-start timeout (30000ms) … retrying on fresh
// no-keep-alive dispatcher` followed by `[STREAM] … 609208ms | disconnect:
// cancelled`). The ceiling now matches the reasoning-readiness TTFB budget
// (180s): the longest a healthy upstream is legitimately allowed to stay silent
// before emitting its first byte.
import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveDirectHeadersTimeoutMs,
  resolveDirectRetryTimeoutMs,
} from "../../open-sse/utils/directResponseStartTimeout.ts";

const FLAT_FLOOR_MS = 30_000;

test("fresh-socket retry ceiling defaults to the 180s reasoning-readiness budget", () => {
  assert.equal(resolveDirectRetryTimeoutMs(FLAT_FLOOR_MS, true, {}), 180_000);
});

test("without a caller deadline the retry keeps the flat pooled floor", () => {
  assert.equal(resolveDirectRetryTimeoutMs(FLAT_FLOOR_MS, false, {}), FLAT_FLOOR_MS);
  // A configured ceiling must not leak onto the no-deadline path.
  assert.equal(
    resolveDirectRetryTimeoutMs(FLAT_FLOOR_MS, false, {
      OMNIROUTE_DIRECT_RESPONSE_RETRY_TIMEOUT_MS: "600000",
    }),
    FLAT_FLOOR_MS
  );
});

test("the env override can raise or lower the ceiling", () => {
  assert.equal(
    resolveDirectRetryTimeoutMs(FLAT_FLOOR_MS, true, {
      OMNIROUTE_DIRECT_RESPONSE_RETRY_TIMEOUT_MS: "600000",
    }),
    600_000
  );
  assert.equal(
    resolveDirectRetryTimeoutMs(FLAT_FLOOR_MS, true, {
      OMNIROUTE_DIRECT_RESPONSE_RETRY_TIMEOUT_MS: "60000",
    }),
    60_000
  );
});

test("an invalid env override falls back to the default instead of 0", () => {
  for (const raw of ["", "   ", "abc", "0", "-5"]) {
    assert.equal(
      resolveDirectRetryTimeoutMs(FLAT_FLOOR_MS, true, {
        OMNIROUTE_DIRECT_RESPONSE_RETRY_TIMEOUT_MS: raw,
      }),
      180_000,
      `raw value ${JSON.stringify(raw)} must not disable the ceiling`
    );
  }
});

test("the ceiling never undercuts a higher flat floor", () => {
  const reasoningFloor = 180_000 * 2;
  assert.equal(
    resolveDirectRetryTimeoutMs(reasoningFloor, true, {
      OMNIROUTE_DIRECT_RESPONSE_RETRY_TIMEOUT_MS: "60000",
    }),
    reasoningFloor
  );
});

test("the retry attempt resolves through the ceiling, the pooled attempt through the flat floor", () => {
  const env = { OMNIROUTE_DIRECT_HEADERS_TIMEOUT_MS: "30000" };
  assert.equal(resolveDirectHeadersTimeoutMs(env, null, 0, true), 30_000);
  assert.equal(resolveDirectHeadersTimeoutMs(env, null, 1, true), 180_000);
  assert.equal(resolveDirectHeadersTimeoutMs(env, null, 1, false), 30_000);
});

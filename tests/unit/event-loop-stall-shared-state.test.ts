// The App Router bundles `src/lib/healthzLag.ts` more than once (instrumentation
// and the route handler each get their own copy). With module-level counters,
// the recorder started by `instrumentation-node.ts` incremented a copy that
// `/api/monitoring/health` never read, so `eventLoopStall` reported
// `{count: 0, maxMs: 0}` while the same process logged multi-second
// `[HEALTHZ] event loop stalled` lines. Recorder state now lives on a
// process-wide object keyed off `globalThis`; this test loads two independent
// module instances (query-string cache bust) and asserts they share it.
import test from "node:test";
import assert from "node:assert/strict";

const copyA = await import("../../src/lib/healthzLag.ts?instance=a");
const copyB = await import("../../src/lib/healthzLag.ts?instance=b");

test("duplicate bundle copies share one stall counter", () => {
  assert.notEqual(copyA, copyB, "the two imports must be distinct module instances");

  let now = 0;
  copyA.resetEventLoopStallStatsForTests();
  try {
    copyA.startEventLoopStallRecorder({
      thresholdMs: 5000,
      now: () => now,
      log: () => {},
    });
    now = 7000;
    copyA.tickEventLoopStallRecorderForTests();

    const written = copyA.getEventLoopStallStats();
    assert.equal(written.count, 1);
    assert.ok(written.maxMs >= 5900 && written.maxMs <= 6750, `maxMs ${written.maxMs}`);

    const readFromOtherCopy = copyB.getEventLoopStallStats();
    assert.equal(
      readFromOtherCopy.count,
      1,
      "a second bundle copy must report the stall its sibling recorded"
    );
    assert.equal(readFromOtherCopy.maxMs, written.maxMs);
  } finally {
    copyA.stopEventLoopStallRecorder();
    copyA.resetEventLoopStallStatsForTests();
  }
});

test("a second copy does not install a second recorder", () => {
  copyA.resetEventLoopStallStatsForTests();
  try {
    copyA.startEventLoopStallRecorder({ thresholdMs: 5000, now: () => 0, log: () => {} });
    const state = (globalThis as Record<string, unknown>)["__omnirouteHealthzLagState__"] as Record<
      string,
      unknown
    >;
    assert.ok(state, "recorder state must live on globalThis");
    const timerAfterFirstStart = state.stallTimer;

    // Same shared state: the sibling copy sees an active recorder and returns
    // without installing another 1s interval.
    copyB.startEventLoopStallRecorder({ thresholdMs: 5000, now: () => 0, log: () => {} });
    assert.equal(state.stallTimer, timerAfterFirstStart);
  } finally {
    copyA.stopEventLoopStallRecorder();
    copyA.resetEventLoopStallStatsForTests();
  }
});

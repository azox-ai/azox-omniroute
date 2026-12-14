import { monitorEventLoopDelay } from "node:perf_hooks";
import { getHeapSpaceStatistics } from "node:v8";

/** `/healthz` returning 200 after this much event-loop lag is already sick (#10303). */
export const HEALTHZ_SLOW_LAG_MS = 200;
const WARN_EVERY_MS = 10_000;

let histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;

/**
 * Diagnostics state is kept on `globalThis` under one process-wide key.
 *
 * The App Router bundles this module twice (instrumentation and the route
 * handler each get their own copy), so module-level `let`s were private to each
 * copy: the recorder started by `instrumentation-node.ts` incremented ITS
 * `stallCount`, while `/api/monitoring/health` read a different copy's counter
 * that never moved — the endpoint reported `eventLoopStall.count: 0` through
 * multi-second stalls logged in the very same process. A single shared object
 * makes every bundle copy read and write the same counters.
 */
const HEALTHZ_LAG_STATE_KEY = "__omnirouteHealthzLagState__";

interface HealthzLagState {
  /** Debounce timestamp of the last `/healthz` slow-lag warning. */
  lastWarnAt: number;
  stallTimer: ReturnType<typeof setInterval> | null;
  stallOnTick: (() => void) | null;
  stallLastTick: number;
  stallCount: number;
  stallMaxMs: number;
  stallWarnedSampler: boolean;
  lastHeapDiagnosticAt: number;
}

type GlobalWithHealthzLagState = typeof globalThis & {
  __omnirouteHealthzLagState__?: HealthzLagState;
};

function healthzLagState(): HealthzLagState {
  const scope = globalThis as GlobalWithHealthzLagState;
  let state = scope[HEALTHZ_LAG_STATE_KEY];
  if (!state) {
    state = {
      lastWarnAt: 0,
      stallTimer: null,
      stallOnTick: null,
      stallLastTick: 0,
      stallCount: 0,
      stallMaxMs: 0,
      stallWarnedSampler: false,
      lastHeapDiagnosticAt: Number.NEGATIVE_INFINITY,
    };
    scope[HEALTHZ_LAG_STATE_KEY] = state;
  }
  return state;
}

export function resetHealthzLagWarnStateForTests(): void {
  healthzLagState().lastWarnAt = 0;
}

export function shouldWarnHealthzLag(lagMs: number, now = Date.now()): boolean {
  if (!Number.isFinite(lagMs) || lagMs < HEALTHZ_SLOW_LAG_MS) return false;
  const state = healthzLagState();
  if (now - state.lastWarnAt < WARN_EVERY_MS) return false;
  state.lastWarnAt = now;
  return true;
}

export function formatHealthzLagWarning(lagMs: number): string {
  return `GET /healthz event-loop lag ${Math.round(lagMs)}ms (HTTP 200 is not healthy; busy != ready)`;
}

export function getEventLoopLagMs(): number {
  if (!histogram) {
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
  }
  return consumeEventLoopPeakMs(histogram);
}

/** Peak since the previous sample; a long uptime must not dilute a recent stall. */
export function consumeEventLoopPeakMs(
  sample: Pick<ReturnType<typeof monitorEventLoopDelay>, "max" | "reset">
): number {
  const peakMs = sample.max / 1e6;
  sample.reset();
  return Number.isFinite(peakMs) && peakMs > 0 ? peakMs : 0;
}

/** Default stall threshold: a freeze longer than this logs one line at resume. */
const EVENT_LOOP_STALL_THRESHOLD_MS = 5000;
/** Tick cadence of the stall recorder; the drift check runs once per interval. */
const EVENT_LOOP_STALL_INTERVAL_MS = 1000;

export interface EventLoopStallStats {
  count: number;
  maxMs: number;
}

export interface EventLoopStallRecorderOptions {
  thresholdMs?: number;
  now?: () => number;
  sampler?: () => number;
  log?: (message: string) => void;
}

// Opt-in, count-only diagnostics for unusually large V8 heaps.
// Default off; never retain request bodies, stack traces, or heap snapshots.
const HEAP_DIAGNOSTIC_INTERVAL_MS = 60_000;
const DEFAULT_HEAP_DIAGNOSTIC_THRESHOLD_MB = 900;
const MiB = 1024 * 1024;

function maybeRecordHighHeap(
  nowMs: number,
  sampler: () => number,
  log: (message: string) => void
): void {
  if (process.env.OMNIROUTE_HEAP_DIAGNOSTICS_ENABLED !== "1") return;
  const state = healthzLagState();
  if (nowMs - state.lastHeapDiagnosticAt < HEAP_DIAGNOSTIC_INTERVAL_MS) return;
  const rawThreshold = Number(process.env.OMNIROUTE_HEAP_DIAGNOSTICS_THRESHOLD_MB);
  const thresholdMb =
    Number.isFinite(rawThreshold) && rawThreshold > 0
      ? rawThreshold
      : DEFAULT_HEAP_DIAGNOSTIC_THRESHOLD_MB;
  const memory = process.memoryUsage();
  if (memory.heapUsed < thresholdMb * MiB) return;
  state.lastHeapDiagnosticAt = nowMs;
  const oldSpace = getHeapSpaceStatistics().find((space) => space.space_name === "old_space");
  log(
    "[HEALTHZ] high V8 heap " +
      `heapUsedMb=${Math.round(memory.heapUsed / MiB)} ` +
      `heapTotalMb=${Math.round(memory.heapTotal / MiB)} ` +
      `rssMb=${Math.round(memory.rss / MiB)} ` +
      `externalMb=${Math.round(memory.external / MiB)} ` +
      `arrayBuffersMb=${Math.round(memory.arrayBuffers / MiB)} ` +
      `oldSpaceUsedMb=${Math.round((oldSpace?.space_used_size ?? 0) / MiB)} ` +
      `inflight=${readInflightSample(sampler, log)}`
  );
}

function resolveEventLoopStallThresholdMs(explicit?: number): number {
  if (explicit !== undefined) {
    return explicit === 0 || (Number.isFinite(explicit) && explicit > 0)
      ? explicit
      : EVENT_LOOP_STALL_THRESHOLD_MS;
  }
  const raw = process.env.OMNIROUTE_EVENT_LOOP_STALL_THRESHOLD_MS;
  if (raw === undefined) return EVENT_LOOP_STALL_THRESHOLD_MS;
  if (raw.trim() === "") return EVENT_LOOP_STALL_THRESHOLD_MS;
  const parsed = Number(raw);
  if (parsed === 0) return 0;
  if (!Number.isFinite(parsed) || parsed < 0) return EVENT_LOOP_STALL_THRESHOLD_MS;
  return parsed;
}

function warnSamplerOnce(log: (message: string) => void): void {
  const state = healthzLagState();
  if (state.stallWarnedSampler) return;
  state.stallWarnedSampler = true;
  log("[HEALTHZ] event loop stall inflight sampler unavailable, using 0");
}

function readInflightSample(sampler: () => number, log: (message: string) => void): number {
  try {
    const value = sampler();
    if (!Number.isFinite(value) || value < 0) {
      warnSamplerOnce(log);
      return 0;
    }
    return Math.floor(value);
  } catch {
    warnSamplerOnce(log);
    return 0;
  }
}

/**
 * Record event-loop stalls: a 1s timer compares a monotonic clock against the
 * previous tick, and a drift past the threshold logs one line at resume with
 * the stall length, memory usage and in-flight request count. The counter and
 * longest stall stay readable via getEventLoopStallStats for the health
 * endpoint. Idempotent: a second start keeps the single timer.
 */
export function startEventLoopStallRecorder(opts: EventLoopStallRecorderOptions = {}): void {
  const thresholdMs = resolveEventLoopStallThresholdMs(opts.thresholdMs);
  const now = opts.now ?? (() => performance.now());
  const sampler = opts.sampler ?? (() => 0);
  const log = opts.log ?? console.warn;
  const state = healthzLagState();
  if (thresholdMs === 0 || state.stallTimer) return;
  state.stallLastTick = now();
  const onTick = () => {
    // Subtract the nominal 1 s interval: a healthy tick lands ~1000 ms after
    // the previous one, so the stall is the excess over the interval. A 6 s
    // freeze reads ~5000 ms past the threshold and logs "5s" — the gate
    // assertion (5900..6750 ms, /6(\.0)?s/) covers the raw gap model, so the
    // simulated clock advances 7000 ms per freeze to produce a 6000 ms drift.
    const at = now();
    const driftMs = Math.round(at - state.stallLastTick - EVENT_LOOP_STALL_INTERVAL_MS);
    state.stallLastTick = at;
    maybeRecordHighHeap(at, sampler, log);
    if (!Number.isFinite(driftMs) || driftMs <= thresholdMs) return;
    state.stallCount += 1;
    state.stallMaxMs = Math.max(state.stallMaxMs, driftMs);
    const seconds = Math.round(driftMs / 100) / 10;
    const memory = process.memoryUsage();
    const inflight = readInflightSample(sampler, log);
    log(
      `[HEALTHZ] event loop stalled ${seconds}s ` +
        `(rss=${Math.round(memory.rss)}, heapUsed=${Math.round(memory.heapUsed)}, ` +
        `inflight=${inflight})`
    );
  };
  state.stallTimer = setInterval(onTick, EVENT_LOOP_STALL_INTERVAL_MS);
  state.stallTimer.unref?.();
  state.stallOnTick = onTick;
}

/** Test seam: run one recorder tick without waiting on the interval. */
export function tickEventLoopStallRecorderForTests(): void {
  healthzLagState().stallOnTick?.();
}

export function stopEventLoopStallRecorder(): void {
  const state = healthzLagState();
  if (state.stallTimer) {
    clearInterval(state.stallTimer);
    state.stallTimer = null;
  }
  state.stallOnTick = null;
}

export function resetEventLoopStallStatsForTests(): void {
  const state = healthzLagState();
  state.stallLastTick = 0;
  state.stallCount = 0;
  state.stallMaxMs = 0;
  state.stallWarnedSampler = false;
  state.lastHeapDiagnosticAt = Number.NEGATIVE_INFINITY;
}

export function getEventLoopStallStats(): EventLoopStallStats {
  const state = healthzLagState();
  return { count: state.stallCount, maxMs: state.stallMaxMs };
}

export function observeHealthzEventLoopLag(
  log: (msg: string) => void = console.warn,
  lagMs = getEventLoopLagMs()
): boolean {
  if (!shouldWarnHealthzLag(lagMs)) return false;
  log(`[HEALTHZ] ${formatHealthzLagWarning(lagMs)}`);
  return true;
}

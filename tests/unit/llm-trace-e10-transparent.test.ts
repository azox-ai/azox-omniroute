import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, observeExecutorDispatch } from "../../src/shared/utils/llmTraceContext.ts";

// E10 (chỉ log, quy tắc 2 và 6): lỗi trong phần truy vết không bao giờ đổi tham số, kết quả hay lỗi của code được bọc.
const g = globalThis as unknown as Record<symbol, unknown>;
const TRACE_STORE = Symbol.for("omniroute.llmTrace.store");
const SCOPE_STORE = Symbol.for("omniroute.llmTrace.dispatchScope");
const broken = { run() { throw new Error("store down"); }, getStore() { throw new Error("store down"); } };
async function withBroken<T>(key: symbol, fn: () => Promise<T>): Promise<T> {
  const saved = g[key];
  g[key] = broken;
  try { return await fn(); } finally { g[key] = saved; }
}
const req = () => new Request("http://localhost/v1/chat/completions", {
  method: "POST", headers: { "x-correlation-id": "e10" }, body: "{}",
});
const enc = new TextEncoder();
const SSE = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const quiet = () => {
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: () => boolean }).write = () => true;
  return () => { (process.stdout as unknown as { write: typeof original }).write = original; };
};
const breakSummary = () => {
  Object.defineProperty(getLlmTrace()!, "attempts", { get() { throw new Error("trace boom"); } });
};

test("a broken trace store runs the handler once, with the same args and the same response", async () => {
  const seen: unknown[] = [];
  const original = new Response("body", { status: 201, headers: { "x-a": "1" } });
  const handler = withLlmTrace("/v1/chat/completions", async (r: Request, extra: string) => { seen.push([r, extra]); return original; });
  const request = req();
  const res = await withBroken(TRACE_STORE, () => handler(request, "ctx"));
  assert.equal(res, original);
  assert.deepEqual(seen, [[request, "ctx"]]);
});

test("a handler error passes through unchanged (same object)", async () => {
  const err = new Error("handler failed");
  const restore = quiet();
  try {
    await assert.rejects(withLlmTrace("/v1/chat/completions", async () => { throw err; })(req()), (e) => e === err);
  } finally { restore(); }
});

test("a broken dispatch-scope store still calls the executor once and returns its exact result", async () => {
  const result = { ok: 1 };
  let calls = 0;
  const restore = quiet();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      const got = await withBroken(SCOPE_STORE, () => observeExecutorDispatch({ provider: "p", model: "m" }, async () => { calls++; return result; }));
      assert.equal(got, result);
      return new Response("x");
    });
    await handler(req());
  } finally { restore(); }
  assert.equal(calls, 1);
});

test("an executor error passes through unchanged (same object)", async () => {
  const err = new Error("vendor down");
  const restore = quiet();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      await assert.rejects(observeExecutorDispatch({ provider: "p", model: "m" }, async () => { throw err; }), (e) => e === err);
      return new Response("x");
    });
    await handler(req());
  } finally { restore(); }
});

test("a throwing summary never errors the client stream: bytes identical, stream closes", async () => {
  const restore = quiet();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      breakSummary();
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(SSE)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
    });
    const res = await handler(req());
    assert.equal(await res.text(), SSE);
  } finally { restore(); }
});

test("a throwing summary never blocks a client cancel from reaching the upstream body", async () => {
  let cancelled: unknown = null;
  const restore = quiet();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      breakSummary();
      return new Response(new ReadableStream({
        pull(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')); },
        cancel(reason) { cancelled = reason; },
      }), { headers: { "content-type": "text/event-stream" } });
    });
    const res = await handler(req());
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("gone");
  } finally { restore(); }
  assert.equal(cancelled, "gone");
});

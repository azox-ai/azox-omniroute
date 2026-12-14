// Review 3 (request-trace plan) — abort
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, enc, sseChunks, SSE, summaries, attempts, streamSummary } from "./llm-trace-r3-helpers.ts";

// ---- 3. client bỏ đi
test("client abort that ends the inner stream with an error -> cancelled", async () => {
  const cap = captureStdout();
  try {
    const ac = new AbortController();
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("", { status: 200 }) });
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"o"}}]}\n\n'));
          ac.signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { headers: SSE });
    });
    const res = await handler(req(ac.signal));
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.read().catch(() => {});
    const s = summaries(cap.lines)[0];
    assert.equal(s.outcome, "cancelled");
    assert.equal(s.termination_reason, "client_disconnected");
    assert.equal(s.observed_direction, "downstream");
  } finally { cap.restore(); }
});

test("client abort that closes the inner stream cleanly (no terminal) -> cancelled", async () => {
  const cap = captureStdout();
  try {
    const ac = new AbortController();
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"o"}}]}\n\n'));
          ac.signal.addEventListener("abort", () => c.close());
        },
      });
      return new Response(body, { headers: SSE });
    });
    const res = await handler(req(ac.signal));
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.read();
    assert.equal(summaries(cap.lines)[0].outcome, "cancelled");
  } finally { cap.restore(); }
});


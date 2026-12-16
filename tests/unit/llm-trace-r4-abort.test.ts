// Review 4 — client bỏ đi: request không-stream, và cancel sau khi stream đã kết thúc hợp lệ.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, enc, SSE, summaries } from "./llm-trace-r3-helpers.ts";

test("non-stream: client aborted and handler answers non-2xx -> cancelled", async () => {
  const cap = captureStdout();
  try {
    const ac = new AbortController();
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", error: new Error("aborted") });
      ac.abort();
      return new Response('{"error":"Request aborted"}', { status: 502, headers: { "content-type": "application/json" } });
    });
    await (await handler(req(ac.signal))).text();
    const s = summaries(cap.lines)[0];
    assert.equal(s.outcome, "cancelled");
    assert.equal(s.termination_reason, "client_disconnected");
  } finally { cap.restore(); }
});

test("non-stream: aborted signal but 200 answer stays success", async () => {
  const cap = captureStdout();
  try {
    const ac = new AbortController();
    const handler = withLlmTrace("/v1/chat/completions", async () => { ac.abort(); return Response.json({ ok: true }); });
    await (await handler(req(ac.signal))).text();
    assert.equal(summaries(cap.lines)[0].outcome, "success");
  } finally { cap.restore(); }
});


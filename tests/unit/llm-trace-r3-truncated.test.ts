// Review 3 (request-trace plan) — truncated
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, enc, sseChunks, SSE, summaries, attempts, streamSummary } from "./llm-trace-r3-helpers.ts";

// ---- 2. truncated theo lần thử
test("earlier attempt truncated, retry delivered cleanly -> success", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("", { status: 200 }) });
      const t = getLlmTrace(); if (t) t.truncated = true;          // stream lần 1 bị cắt (flush)
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("", { status: 200 }) }); // retry
      return new Response(sseChunks(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"]), { headers: SSE });
    });
    await (await handler(req())).text();
    const s = summaries(cap.lines)[0];
    assert.equal(s.outcome, "success");
    assert.equal(s.termination_reason, "completed");
  } finally { cap.restore(); }
});


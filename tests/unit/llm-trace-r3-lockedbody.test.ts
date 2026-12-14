// Review 3 (request-trace plan) — lockedbody
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, enc, sseChunks, SSE, summaries, attempts, streamSummary } from "./llm-trace-r3-helpers.ts";

// ---- 5. body bị khóa khi không dựng được Response mới
test("if the wrapped Response cannot be built, the original body is returned unlocked", async () => {
  const cap = captureStdout();
  try {
    const original = new Response(sseChunks(["data: [DONE]\n\n"]), { headers: SSE });
    Object.defineProperty(original, "status", { value: 204 });   // status cấm có body -> new Response() ném lỗi
    const handler = withLlmTrace("/v1/chat/completions", async () => original);
    const res = await handler(req());
    assert.equal(res.body?.locked ?? false, false, "body must not be locked");
    assert.equal(await res.text(), "data: [DONE]\n\n");
  } finally { cap.restore(); }
});

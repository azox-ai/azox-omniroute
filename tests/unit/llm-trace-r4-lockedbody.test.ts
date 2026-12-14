// Review 4 — dựng Response mới thất bại (không phải do status 204): body gốc còn đọc được, đúng 1 dòng tóm tắt.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, sseChunks, SSE, summaries } from "./llm-trace-r3-helpers.ts";

test("Response constructor throws (invalid statusText): original body readable, one summary", async () => {
  const cap = captureStdout();
  try {
    const original = new Response(sseChunks(["data: [DONE]\n\n"]), { status: 200, headers: SSE });
    Object.defineProperty(original, "statusText", { value: "bad\nstatus" });
    const handler = withLlmTrace("/v1/chat/completions", async () => original);
    const res = await handler(req());
    await new Promise((r) => setTimeout(r, 20));        // để stream mồ côi (nếu có) kịp kéo dữ liệu
    assert.equal(res.body?.locked ?? false, false, "original body must not be locked");
    assert.equal(await res.text(), "data: [DONE]\n\n");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(summaries(cap.lines).length, 1);
  } finally { cap.restore(); }
});

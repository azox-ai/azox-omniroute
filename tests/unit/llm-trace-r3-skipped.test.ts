// Review 3 (request-trace plan) — skipped
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, recordProviderAttempt, markFinalComboResponse } from "../../src/shared/utils/llmTraceContext.ts";
import { unavailableResponse } from "../../open-sse/utils/error.ts";
import { captureStdout, req, enc, sseChunks, SSE, summaries, attempts, streamSummary } from "./llm-trace-r3-helpers.ts";

// ---- 1. lần thử "skipped" giả từ hàm dựng response
test("final unavailableResponse after real dispatched attempts adds no skipped attempt", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "a", response: new Response("{}", { status: 500 }) });
      recordProviderAttempt({ provider: "p", model: "b", response: new Response("{}", { status: 502 }) });
      markFinalComboResponse(); // review 4: combo đánh dấu câu trả lời cuối
      return unavailableResponse(503, "all combo targets failed");
    });
    await (await handler(req())).text();
    const a = attempts(cap.lines);
    assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 0);
    const s = summaries(cap.lines)[0];
    assert.equal(s.attempt_count, 2);
    assert.equal(s.skipped_count, 0);
  } finally { cap.restore(); }
});

test("pure cooldown answer records exactly one skipped attempt even if built twice", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      unavailableResponse(503, "cooling down");
      return unavailableResponse(503, "cooling down");
    });
    await (await handler(req())).text();
    const a = attempts(cap.lines);
    assert.equal(a.length, 1);
    assert.equal(a[0].dispatch_state, "skipped");
    assert.equal(summaries(cap.lines)[0].termination_reason, "no_available_account");
  } finally { cap.restore(); }
});


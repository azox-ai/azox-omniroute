// Review 4 — sau khi đã ghi dòng tóm tắt, lần thử về muộn (executor quá hạn trả về sau) bị bỏ qua.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, recordProviderAttempt, getLlmTrace } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, attempts, summaries } from "./llm-trace-r3-helpers.ts";

test("late attempt after the summary is ignored and does not touch the trace", async () => {
  const cap = captureStdout();
  try {
    let late: (() => void) | null = null;
    let traceRef: ReturnType<typeof getLlmTrace> = null;
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      traceRef = getLlmTrace();
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}", { status: 504 }) });
      const p = new Promise<void>((r) => (late = r)).then(() => {
        recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}", { status: 200 }) });
      });
      void p;
      return new Response('{"error":"timeout"}', { status: 504, headers: { "content-type": "application/json" } });
    });
    await (await handler(req())).text();
    assert.equal(summaries(cap.lines).length, 1);
    if (traceRef) (traceRef as { truncated: boolean }).truncated = true;
    late!();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(attempts(cap.lines).length, 1, "late attempt must not be logged");
    assert.equal((traceRef as unknown as { attempts: unknown[] }).attempts.length, 1);
    assert.equal((traceRef as unknown as { truncated: boolean }).truncated, true, "late attempt must not reset truncation");
  } finally { cap.restore(); }
});

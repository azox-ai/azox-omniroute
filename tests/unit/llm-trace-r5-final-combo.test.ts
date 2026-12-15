// Review 5 — cờ câu trả lời cuối của combo chỉ bỏ "skipped" khi đã có lần gọi thật; khóa gộp skip theo provider/model.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, recordProviderAttempt, markFinalComboResponse } from "../../src/shared/utils/llmTraceContext.ts";
import { unavailableResponse } from "../../open-sse/utils/error.ts";
import { captureStdout, req, attempts, summaries } from "./llm-trace-r3-helpers.ts";

async function run(body: () => Response | Promise<Response>) {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => body());
    await (await handler(req())).text();
    return { a: attempts(cap.lines), s: summaries(cap.lines)[0] };
  } finally { cap.restore(); }
}

test("combo ends with no dispatch at all: final answer is a skip -> no_available_account", async () => {
  const { a, s } = await run(() => {
    markFinalComboResponse();
    return unavailableResponse(503, "All combo models unavailable");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 1);
  assert.equal(s.termination_reason, "no_available_account");
});

test("nested combo, no dispatch anywhere: skips recorded, no_available_account", async () => {
  const { a, s } = await run(() => {
    markFinalComboResponse();                                   // combo con
    unavailableResponse(503, "Inner combo: all models unavailable");
    markFinalComboResponse();                                   // combo ngoài
    return unavailableResponse(503, "Outer combo: all models unavailable");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 2);
  assert.equal(a.filter((x) => x.dispatch_state === "dispatched").length, 0);
  assert.equal(s.termination_reason, "no_available_account");
});

test("combo with real dispatches: final answer still adds no skip", async () => {
  const { a, s } = await run(() => {
    recordProviderAttempt({ provider: "p", model: "a", response: new Response("{}", { status: 500 }) });
    markFinalComboResponse();
    return unavailableResponse(503, "All combo models unavailable");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 0);
  assert.equal(s.termination_reason, "upstream_http_error");
});

test("same provider/model with different error texts is one skip", async () => {
  const { a } = await run(() => {
    unavailableResponse(503, "[p/m] all accounts cooling down (reset after 12s)");
    return unavailableResponse(503, "[p/m] all accounts cooling down (reset after 9s)");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 1);
});

test("unparsable messages still dedupe by message and keep distinct ones", async () => {
  const { a } = await run(() => {
    unavailableResponse(503, "proxy pool exhausted");
    unavailableResponse(503, "proxy pool exhausted");
    return unavailableResponse(503, "no healthy target");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 2);
});

// Review 4 — lần thử "skipped": giữ skip thật sau một lần gọi, không gộp các target khác nhau,
// chỉ bỏ skip giả của câu trả lời CUỐI của combo (cờ một lần do combo đặt).
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, recordProviderAttempt, markFinalComboResponse } from "../../src/shared/utils/llmTraceContext.ts";
import { unavailableResponse, modelCooldownResponse } from "../../open-sse/utils/error.ts";
import { captureStdout, req, attempts } from "./llm-trace-r3-helpers.ts";

async function run(body: () => Response | Promise<Response>) {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => body());
    await (await handler(req())).text();
    return attempts(cap.lines);
  } finally { cap.restore(); }
}

test("dispatch fails -> genuine cooldown skip -> dispatch: the skip is kept", async () => {
  const a = await run(() => {
    recordProviderAttempt({ provider: "p", model: "a", response: new Response("{}", { status: 500 }) });
    unavailableResponse(503, "[p/b] all accounts cooling down");
    recordProviderAttempt({ provider: "p", model: "c", response: new Response("{}", { status: 200 }) });
    return new Response("{}", { status: 200 });
  });
  assert.deepEqual(a.map((x) => x.dispatch_state), ["dispatched", "skipped", "dispatched"]);
  assert.equal(a[1].provider, "p");
  assert.equal(a[1].model, "b");
});

test("two different skipped targets are both recorded", async () => {
  const a = await run(() => {
    unavailableResponse(503, "[p/a] cooling down");
    unavailableResponse(503, "[p/b] cooling down");
    modelCooldownResponse({ model: "x" });
    modelCooldownResponse({ model: "y" });
    return new Response("{}", { status: 503 });
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 4);
});

test("final combo answer after real dispatches adds no skipped attempt", async () => {
  const a = await run(() => {
    recordProviderAttempt({ provider: "p", model: "a", response: new Response("{}", { status: 500 }) });
    recordProviderAttempt({ provider: "p", model: "b", response: new Response("{}", { status: 502 }) });
    markFinalComboResponse();
    return unavailableResponse(503, "All combo models unavailable");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 0);
});

test("the final-combo flag is one-shot", async () => {
  const a = await run(() => {
    recordProviderAttempt({ provider: "p", model: "a", response: new Response("{}", { status: 500 }) }); // review 5: cờ chỉ bỏ skip khi đã có lần gọi thật
    markFinalComboResponse();
    unavailableResponse(503, "All combo models unavailable");
    return unavailableResponse(503, "[p/z] cooling down");
  });
  assert.equal(a.filter((x) => x.dispatch_state === "skipped").length, 1);
});

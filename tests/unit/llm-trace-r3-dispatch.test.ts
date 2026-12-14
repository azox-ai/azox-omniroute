// Review 3 (request-trace plan) — executor tự gọi HTTP (không qua observeProviderHttpSend) vẫn có router_attempt.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, recordProviderAttempt, observeExecutorDispatch } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, summaries, attempts } from "./llm-trace-r3-helpers.ts";

const meta = { provider: "kiro", model: "m", connectionId: "c1" };

test("executor that records nothing itself gets exactly one fallback attempt", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      const r = await observeExecutorDispatch(meta, async () => ({ response: new Response("{}", { status: 429 }) }));
      return r.response;
    });
    await (await handler(req())).text();
    const a = attempts(cap.lines);
    assert.equal(a.length, 1);
    assert.equal(a[0].dispatch_state, "dispatched");
    assert.equal(a[0].provider, "kiro");
    assert.equal(a[0].status, 429);
    assert.equal(summaries(cap.lines)[0].termination_reason, "upstream_http_error");
  } finally { cap.restore(); }
});

test("executor that already records its HTTP send is not double counted", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      const r = await observeExecutorDispatch(meta, async () => {
        recordProviderAttempt({ ...meta, response: new Response("{}", { status: 500 }) }); // base executor
        recordProviderAttempt({ ...meta, response: new Response("{}", { status: 200 }) }); // its own retry
        return new Response("{}", { status: 200 });
      });
      return r;
    });
    await (await handler(req())).text();
    assert.equal(attempts(cap.lines).length, 2);
  } finally { cap.restore(); }
});

test("executor that throws gets one failed attempt and the error propagates", async () => {
  const cap = captureStdout();
  try {
    const boom = new Error("socket hang up");
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      await assert.rejects(observeExecutorDispatch(meta, async () => { throw boom; }), boom);
      return new Response("{}", { status: 502 });
    });
    await (await handler(req())).text();
    const a = attempts(cap.lines);
    assert.equal(a.length, 1);
    assert.equal(a[0].outcome, "failure");
    assert.equal(a[0].error_class, "Error");
  } finally { cap.restore(); }
});

test("concurrent dispatches in one request are scoped separately", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      const slow = observeExecutorDispatch(meta, async () => {
        await new Promise((r) => setTimeout(r, 30));
        return new Response("{}", { status: 200 });                   // records nothing itself
      });
      const fast = observeExecutorDispatch({ ...meta, provider: "openai" }, async () => {
        recordProviderAttempt({ provider: "openai", model: "m", response: new Response("{}", { status: 200 }) });
        return new Response("{}", { status: 200 });
      });
      await Promise.all([slow, fast]);
      return new Response("{}", { status: 200 });
    });
    await (await handler(req())).text();
    const a = attempts(cap.lines);
    assert.equal(a.length, 2);
    assert.deepEqual(a.map((x) => x.provider).sort(), ["kiro", "openai"]);
  } finally { cap.restore(); }
});

test("outside a traced request the executor result passes through untouched", async () => {
  const res = new Response("{}");
  assert.equal(await observeExecutorDispatch(meta, async () => res), res);
});

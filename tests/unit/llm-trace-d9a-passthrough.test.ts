// D9 = (a): stream bodies are never observed. The Response returned by the route handler reaches the caller
// as the same object with the same, untouched body; the summary is written at header time.
import test from "node:test";
import assert from "node:assert/strict";
import { withLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";

import { captureStdout as capture, summaries, req } from "./llm-trace-r3-helpers.ts";

const enc = new TextEncoder();
const sseBody = () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode("data: [DONE]\n\n")); c.close(); } });
const SSE = { "content-type": "text/event-stream" };

test("SSE response is returned as the same Response object with the same, unlocked body", async () => {
  const cap = capture();
  try {
    const body = sseBody();
    const original = new Response(body, { status: 200, headers: SSE });
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}", { status: 200 }) });
      return original;
    });
    const res = await handler(req());
    assert.equal(res, original);
    assert.equal(res.body, body);
    assert.equal(body.locked, false);
    assert.equal(await res.text(), "data: [DONE]\n\n");
  } finally { cap.restore(); }
});

test("summary for an SSE response is written at header time: stream=true, headers_only", async () => {
  const cap = capture();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}", { status: 200 }) });
      return new Response(sseBody(), { headers: SSE });
    });
    await handler(req()); // body not read yet
    const s = summaries(cap.lines);
    assert.equal(s.length, 1);
    assert.equal(s[0].stream, true);
    assert.equal(s[0].http_status, 200);
    assert.equal(s[0].outcome, "unknown");
    assert.equal(s[0].termination_reason, "headers_only");
    assert.equal(s[0].attempt_count, 1);
  } finally { cap.restore(); }
});

test("client cancel reaches the upstream body directly", async () => {
  const cap = capture();
  try {
    let cancelled: unknown = null;
    const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(enc.encode("data: {}\n\n")); }, cancel(r) { cancelled = r; } });
    const handler = withLlmTrace("/v1/chat/completions", async () => new Response(body, { headers: SSE }));
    const res = await handler(req());
    await res.body!.cancel("gone");
    assert.equal(cancelled, "gone");
  } finally { cap.restore(); }
});

test("non-stream and null-body responses are returned as the same object", async () => {
  const cap = capture();
  try {
    for (const original of [Response.json({ ok: true }), new Response(null, { status: 204 })]) {
      const res = await withLlmTrace("/v1/chat/completions", async () => original)(req());
      assert.equal(res, original);
    }
  } finally { cap.restore(); }
});

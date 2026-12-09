import test from "node:test";
import assert from "node:assert/strict";

import {
  withLlmTrace,
  getLlmTrace,
  recordProviderAttempt,
  setLlmTraceCorrelationId,
  setLlmTraceHandlerStatus,
} from "../../src/shared/utils/llmTraceContext.ts";

function captureStdout() {
  const lines: Record<string, unknown>[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    for (const line of String(chunk).split("\n")) {
      if (!line.startsWith("{")) continue;
      try { lines.push(JSON.parse(line)); } catch { /* not ours */ }
    }
    return true;
  };
  return { lines, restore: () => { (process.stdout as unknown as { write: typeof original }).write = original; } };
}

const req = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "x-correlation-id": "corr-1", "x-llm-attempt-id": "litellm-a1", "x-llm-key-alias": "key-a", authorization: "Bearer secret-key", ...headers },
    body: JSON.stringify({ messages: [{ role: "user", content: "private-body" }] }),
  });

const sse = (text: string, close = true) =>
  new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(text)); if (close) c.close(); },
  });

const summaries = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "llm_gateway.request_summary");
const attempts = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "llm_gateway.router_attempt");

test("links vendor attempts to the LiteLLM attempt and writes one summary", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", connectionId: "c1", response: new Response("{}", { status: 500 }) });
      recordProviderAttempt({ provider: "p", model: "m2", connectionId: "c1", response: new Response("{}", { status: 200, headers: { "x-request-id": "req_vendor" } }) });
      return Response.json({ ok: true });
    });
    const res = await handler(req());
    assert.equal(res.status, 200);
    const a = attempts(cap.lines);
    assert.equal(a.length, 2);
    assert.deepEqual(a.map((x) => x.parent_attempt_id), ["litellm-a1", "litellm-a1"]);
    assert.notEqual(a[0].attempt_id, a[1].attempt_id);
    const s = summaries(cap.lines);
    assert.equal(s.length, 1);
    assert.equal(s[0].correlation_id, "corr-1");
    assert.equal(s[0].key_alias, "key-a");
    assert.equal(s[0].outcome, "success");
    assert.equal(s[0].attempt_count, 2);
    assert.equal(s[0].upstream_request_id, "req_vendor");
    assert.doesNotMatch(JSON.stringify(cap.lines), /secret-key|private-body|authorization/i);
  } finally { cap.restore(); }
});

test("uses the handler's generated correlation id when the header is missing", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/messages", async () => { setLlmTraceCorrelationId("generated-1"); return Response.json({}); });
    await handler(new Request("http://localhost/v1/messages", { method: "POST", body: "{}" }));
    assert.equal(summaries(cap.lines)[0].correlation_id, "generated-1");
  } finally { cap.restore(); }
});

test("skipped attempts only: no_available_account", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ model: "m", status: 429, dispatchState: "skipped", reason: "model_cooldown" });
      return Response.json({ error: "cooling down" }, { status: 429 });
    });
    await handler(req());
    assert.equal(attempts(cap.lines)[0].dispatch_state, "skipped");
    const s = summaries(cap.lines)[0];
    assert.equal(s.termination_reason, "no_available_account");
    assert.equal(s.skipped_count, 1);
    assert.equal(s.attempt_count, 0);
  } finally { cap.restore(); }
});

test("upstream error keeps the real http status and reports the vendor status", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}", { status: 503 }) });
      return Response.json({ error: "bad gateway" }, { status: 502 });
    });
    await handler(req());
    const s = summaries(cap.lines)[0];
    assert.equal(s.http_status, 502);
    assert.equal(s.termination_reason, "upstream_http_error");
    assert.equal(s.error_status_from_upstream, 503);
  } finally { cap.restore(); }
});

test("synthesized finish_reason (truncated) is reported as failure despite HTTP 200 and [DONE]", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("", { status: 200 }) });
      const trace = getLlmTrace();
      if (trace) trace.truncated = true;
      return new Response(sse('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'), { headers: { "content-type": "text/event-stream" } });
    });
    const res = await handler(req());
    assert.equal(summaries(cap.lines).length, 0, "summary waits for the stream to end");
    await res.text();
    const s = summaries(cap.lines)[0];
    assert.equal(s.http_status, 200);
    assert.equal(s.outcome, "failure");
    assert.equal(s.termination_reason, "upstream_truncated");
  } finally { cap.restore(); }
});

test("keepalive path: outer 200 stream but handler failed -> failure", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/responses", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}", { status: 500 }) });
      setLlmTraceHandlerStatus(500);
      return new Response(sse(": keepalive\n\n"), { headers: { "content-type": "text/event-stream" } });
    });
    const res = await handler(req());
    await res.text();
    const s = summaries(cap.lines)[0];
    assert.equal(s.http_status, 200);
    assert.equal(s.handler_status, 500);
    assert.equal(s.outcome, "failure");
  } finally { cap.restore(); }
});

test("client cancel is cancelled/client_disconnected", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () =>
      new Response(sse('data: {"choices":[{"delta":{"content":"o"}}]}\n\n', false), { headers: { "content-type": "text/event-stream" } }));
    const res = await handler(req());
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("gone");
    const s = summaries(cap.lines)[0];
    assert.equal(s.outcome, "cancelled");
    assert.equal(s.termination_reason, "client_disconnected");
  } finally { cap.restore(); }
});

test("outside a traced request nothing is emitted", () => {
  const cap = captureStdout();
  try {
    recordProviderAttempt({ provider: "p", model: "m", response: new Response("{}") });
    assert.equal(cap.lines.length, 0);
  } finally { cap.restore(); }
});

// Review 3 (request-trace plan) — sse
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, enc, sseChunks, SSE, summaries, attempts, streamSummary } from "./llm-trace-r3-helpers.ts";

// ---- 4. nhận diện SSE
test("Responses API response.failed followed by [DONE] -> failure", async () => {
  const s = await streamSummary([
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"stream_disconnected","message":"x"}}}\n\n',
    "data: [DONE]\n\n",
  ]);
  assert.equal(s.outcome, "failure");
  assert.equal(s.termination_reason, "upstream_read_error");
});

test("Claude error event -> failure upstream_read_error", async () => {
  const s = await streamSummary([
    'event: message_start\ndata: {"type":"message_start"}\n\n',
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
  ]);
  assert.equal(s.outcome, "failure");
  assert.equal(s.termination_reason, "upstream_read_error");
});

test("error object with nested braces before message, then [DONE] -> failure", async () => {
  const s = await streamSummary(['data: {"error":{"details":{"a":1},"message":"boom"}}\n\n', "data: [DONE]\n\n"]);
  assert.equal(s.outcome, "failure");
});

test("markers inside model text do not count as a terminal event", async () => {
  const s = await streamSummary([
    'data: {"choices":[{"delta":{"content":"print(\\"data: [DONE]\\") then response.completed and message_stop"}}]}\n\n',
  ]);
  assert.equal(s.outcome, "failure");
  assert.equal(s.termination_reason, "upstream_truncated");
});

test("terminal marker split across chunks is still seen", async () => {
  const s = await streamSummary(['data: {"choices":[{"delta":{},"finish_rea', 'son":"stop"}]}\n\ndata: [DO', "NE]\n\n"]);
  assert.equal(s.outcome, "success");
});

test("B3 flag error event is still upstream_truncated", async () => {
  const s = await streamSummary([
    'data: {"choices":[{"delta":{"content":"o"}}]}\n\n',
    'data: {"error":{"message":"Upstream stream closed before a terminal event","type":"server_error","code":"upstream_truncated"}}\n\n',
    "data: [DONE]\n\n",
  ]);
  assert.equal(s.termination_reason, "upstream_truncated");
});

test("Claude message_stop and Responses completed are terminal", async () => {
  assert.equal((await streamSummary(['event: message_stop\ndata: {"type":"message_stop"}\n\n'])).outcome, "success");
  assert.equal((await streamSummary(['event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n'])).outcome, "success");
});


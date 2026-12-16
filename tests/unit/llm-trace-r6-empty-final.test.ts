// Rebase lên v3.8.55-azox.3 — "clean empty SSE từ target cuối của combo" (PR #26): HTTP 200, stream rỗng nhưng kết thúc hợp lệ.
// Dòng tóm tắt phải nói rõ đây là stream rỗng (termination_reason=empty_stream, outcome vẫn success vì client nhận 200),
// không đổi byte gửi client, và không đụng cờ markFinalComboResponse.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, getLlmTrace, markFinalComboResponse, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";
import { createFinalEmptyStream } from "../../open-sse/services/combo/finalEmptyStream.ts";
import { captureStdout, req, summaries, sseChunks, SSE } from "./llm-trace-r3-helpers.ts";

const EMPTY = ['data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"];
const emptySse = () => new Response(sseChunks(EMPTY), { status: 200, headers: SSE });

async function run(build: () => Response | undefined) {
  const cap = captureStdout();
  try {
    let flagAfterTake: boolean | undefined;
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m1", response: new Response("{}", { status: 500 }) }); // target đầu lỗi
      recordProviderAttempt({ provider: "p", model: "m2", response: new Response("", { status: 200 }) }); // target cuối: 200 rỗng
      const r = build() ?? new Response("x", { status: 500 });
      flagAfterTake = getLlmTrace()?.suppressNextBuilderSkip;
      return r;
    });
    const res = await handler(req());
    const body = await res.text();
    return { body, summary: summaries(cap.lines)[0], status: res.status, flagAfterTake };
  } finally { cap.restore(); }
}

test("final empty stream (taken) -> success + termination_reason empty_stream, bytes untouched", async () => {
  const { body, summary, status } = await run(() => {
    const f = createFinalEmptyStream();
    f.beginAttempt().defer(emptySse());
    return f.take();
  });
  assert.equal(status, 200);
  assert.equal(body, EMPTY.join(""), "client bytes are exactly the upstream's empty SSE");
  assert.equal(summary.outcome, "success");
  assert.equal(summary.termination_reason, "empty_stream");
  assert.equal(summary.http_status, 200);
  assert.equal(summary.attempt_count, 2, "both real dispatches are still counted");
});

test("take() does not consume or set the final-combo skip flag", async () => {
  const { flagAfterTake } = await run(() => {
    const f = createFinalEmptyStream();
    f.beginAttempt().defer(emptySse());
    return f.take();
  });
  assert.ok(!flagAfterTake);
});

test("a deferred empty stream that is discarded does not mark later normal streams as empty", async () => {
  const { summary } = await run(() => {
    const f = createFinalEmptyStream();
    f.beginAttempt().defer(emptySse());
    f.discard(); // hedge thua / combo kết thúc theo đường khác
    assert.equal(f.take(), undefined);
    return new Response(sseChunks(['data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"]), { status: 200, headers: SSE });
  });
  assert.equal(summary.termination_reason, "headers_only", "not marked empty; stream end is not observed (D9 = a)");
});

test("final empty stream when the client leaves right after the terminal event is still empty_stream", async () => {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("", { status: 200 }) });
      const f = createFinalEmptyStream();
      f.beginAttempt().defer(emptySse());
      return f.take()!;
    });
    const res = await handler(req());
    const reader = res.body!.getReader();
    await reader.read(); // chunk đầu
    await reader.read(); // [DONE]
    await reader.cancel("client left");
    await new Promise((r) => setTimeout(r, 50));
    const s = summaries(cap.lines);
    assert.equal(s.length, 1);
    assert.equal(s[0].termination_reason, "empty_stream");
  } finally { cap.restore(); }
});

test("markFinalComboResponse still works independently of the empty-stream mark", async () => {
  const cap = captureStdout();
  try {
    let seen: boolean | undefined;
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      markFinalComboResponse();
      seen = getLlmTrace()?.suppressNextBuilderSkip;
      return new Response("{}", { status: 503 });
    });
    await (await handler(req())).text();
    assert.equal(seen, true);
  } finally { cap.restore(); }
});

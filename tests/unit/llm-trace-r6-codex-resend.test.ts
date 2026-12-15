// Rebase lên v3.8.55-azox.3 — Codex tự gửi lại khi SSE quá tải (PR #29) là một lần gửi HTTP mới tới vendor,
// phải có router_attempt riêng (chỉ log; không đổi byte gửi client).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupTempDataDir } from "../_setup/tempDataDir.ts";
import type { ExecuteInput } from "../../open-sse/executors/base.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omr-trace-codex-resend-"));
process.env.DATA_DIR = dataDir;
const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
const { withLlmTrace, observeExecutorDispatch } = await import("../../src/shared/utils/llmTraceContext.ts");
const { captureStdout, req, summaries, attempts } = await import("./llm-trace-r3-helpers.ts");

test.after(() => cleanupTempDataDir(dataDir));

const frame = (type: string, fields: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const overload = frame("error", { error: { code: "server_is_overloaded", message: "Busy" } });
const completion = frame("response.completed", { response: { status: "completed" } });
const enc = new TextEncoder();
const sse = (...chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );

const input: ExecuteInput = {
  model: "gpt-5.5",
  body: { model: "gpt-5.5", input: [{ role: "user", content: "hi" }] },
  stream: true,
  credentials: { accessToken: "test-token", availableAccountCount: 1 },
};

async function run(respond: (n: number) => Response) {
  const originalFetch = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = (async () => respond(++sends)) as typeof fetch;
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/responses", async () => {
      const r = await observeExecutorDispatch(
        { provider: "codex", model: "gpt-5.5", connectionId: "c1" },
        () => new CodexExecutor().execute(input)
      );
      return r.response;
    });
    const res = await handler(req());
    await res.text();
    return { sends, lines: cap.lines, status: res.status };
  } finally {
    cap.restore();
    globalThis.fetch = originalFetch;
  }
}

test("Codex SSE-overload resend: one router_attempt per HTTP send to the vendor", async () => {
  const { sends, lines } = await run((n) => (n === 1 ? sse(overload) : sse(completion)));
  assert.equal(sends, 2, "the vendor really received two sends");
  const a = attempts(lines);
  assert.equal(a.length, 2, "each send has its own router_attempt");
  assert.ok(a.every((x) => x.dispatch_state === "dispatched"));
  assert.equal(summaries(lines).length, 1);
});

test("Codex SSE-overload resend: retries exhausted -> every send is logged, one summary", async () => {
  const { sends, lines, status } = await run(() => sse(overload));
  assert.equal(status, 503);
  assert.equal(attempts(lines).length, sends, "attempt lines == vendor sends");
  assert.ok(sends >= 2);
  assert.equal(summaries(lines).length, 1);
});

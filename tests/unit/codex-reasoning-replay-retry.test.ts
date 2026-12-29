/**
 * Codex rejects replayed reasoning whose encrypted_content this account cannot decrypt
 * (cross-account / cross-model history, or a combo/account fallback) with HTTP 400. Instead of
 * surfacing that 400 to clients that cannot "resend without the reasoning item", the HTTP
 * executor retries ONCE on the same account with the ciphertext stripped. A repeated rejection
 * still reaches the client as the stable `invalid_encrypted_content` 400, and it never rotates
 * accounts (a different account cannot decrypt the foreign ciphertext either).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupTempDataDir } from "../_setup/tempDataDir.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omr-codex-replay-retry-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { CodexExecutor, __setCodexWebSocketTransportForTesting } =
  await import("../../open-sse/executors/codex.ts");
const { readCodexReasoningReplayRejection, stripUndecryptableReasoning } =
  await import("../../open-sse/executors/codex/reasoningReplayRejection.ts");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.ts");

const VERIFY_FAILED =
  "The encrypted content for item rs_0123456789abcdef could not be verified. Reason: Encrypted content could not be decrypted or parsed.";

function upstreamError(error: Record<string, unknown>, status = 400): Response {
  return Response.json({ error }, { status });
}

function replayRejection(status = 400): Response {
  return upstreamError(
    { message: VERIFY_FAILED, type: "invalid_request_error", param: null, code: "" },
    status
  );
}

function sseOk(): Response {
  const event = { type: "response.completed", response: { id: "resp_1", status: "completed" } };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function requestBody() {
  return {
    model: "gpt-5.5",
    input: [
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "keep this summary" }],
        encrypted_content: "foreign-secret",
      },
      { type: "reasoning", id: "rs_dropme", summary: [], encrypted_content: "ciphertext-only" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
  };
}

type Captured = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

async function executeAgainst(
  responses: Response[],
  body: Record<string, unknown> = requestBody(),
  log?: { warn: (...args: unknown[]) => void }
) {
  const executor = new CodexExecutor();
  const originalFetch = globalThis.fetch;
  const calls: Captured[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown; headers?: HeadersInit }) => {
    calls.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra upstream call");
    return next;
  }) as typeof fetch;
  try {
    const result = await executor.execute({
      model: "gpt-5.5",
      body,
      stream: true,
      credentials: { accessToken: "codex-token" },
      log,
    });
    return { result, calls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function encryptedItems(wireBody: Record<string, unknown>): unknown[] {
  return (wireBody.input as Record<string, unknown>[]).filter(
    (item) =>
      item &&
      (item.encrypted_content !== undefined || item.reasoning_encrypted_content !== undefined)
  );
}

test.afterEach(() => __setCodexWebSocketTransportForTesting(undefined));
test.after(async () => {
  await cleanupTempDataDir(TEST_DATA_DIR);
});

test("stripUndecryptableReasoning drops every reasoning item and both ciphertext fields", () => {
  const body = requestBody();
  body.input.push(
    { type: "reasoning", summary: [{ type: "summary_text", text: "summary only" }] },
    {
      type: "message",
      role: "assistant",
      encrypted_content: "other ciphertext",
      reasoning_encrypted_content: "inline ciphertext",
    } as (typeof body.input)[number]
  );
  const original = structuredClone(body);
  const { body: stripped, removed } = stripUndecryptableReasoning(body);
  assert.equal(removed, 4);
  assert.deepEqual((stripped as { input: unknown[] }).input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    { type: "message", role: "assistant" },
  ]);
  assert.deepEqual(body, original, "the caller's body is untouched");

  const plain = { input: [{ type: "message", role: "user", content: "hi" }] };
  assert.deepEqual(stripUndecryptableReasoning(plain), { body: plain, removed: 0 });
  assert.deepEqual(stripUndecryptableReasoning(null), { body: null, removed: 0 });
});

test("retries once on the same account without the ciphertext and returns the success", async () => {
  const warnings: unknown[][] = [];
  const body = requestBody();
  const { result, calls } = await executeAgainst([replayRejection(), sseOk()], body, {
    warn: (...args: unknown[]) => warnings.push(args),
  });

  assert.equal(result.response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(encryptedItems(calls[0].body).length, 2, "first attempt keeps the ciphertext");
  assert.equal(encryptedItems(calls[1].body).length, 0, "retry carries no ciphertext");
  assert.equal(
    (calls[1].body.input as Record<string, unknown>[]).some((item) => item.type === "reasoning"),
    false,
    "retry carries no reasoning item"
  );
  assert.equal(calls[1].url, calls[0].url, "retry reuses the prepared URL");
  assert.deepEqual(calls[1].headers, calls[0].headers, "retry reuses the prepared headers");
  const { input: _firstInput, ...firstRest } = calls[0].body;
  const { input: _retryInput, ...retryRest } = calls[1].body;
  assert.deepEqual(retryRest, firstRest, "only the replayed history changes");
  assert.equal(JSON.stringify(calls[1].body).includes("rs_dropme"), false);
  assert.equal(JSON.stringify(calls[1].body).includes("keep this summary"), false);
  assert.ok(
    (calls[1].body.input as Record<string, unknown>[]).some(
      (item) => item.type === "message" && item.role === "user"
    )
  );
  assert.equal(encryptedItems(body).length, 2, "the caller's body is untouched");
  const logged = JSON.stringify(warnings);
  assert.match(logged, /2 reasoning state item/);
  assert.equal(logged.includes("foreign-secret"), false, "ciphertext never reaches logs");
  assert.equal(logged.includes("ciphertext-only"), false, "ciphertext never reaches logs");
});

test("stops after one retry and relabels a repeated rejection", async () => {
  const { result, calls } = await executeAgainst([replayRejection(), replayRejection()]);
  assert.equal(calls.length, 2);
  assert.equal(result.response.status, 400);
  const body = await result.response.json();
  assert.equal(body.error.code, "invalid_encrypted_content");
  assert.equal(body.error.message.includes("at /"), false);
});

test("does not retry when the rejected history carries no encrypted reasoning", async () => {
  const { result, calls } = await executeAgainst([replayRejection()], {
    model: "gpt-5.5",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
  });
  assert.equal(calls.length, 1);
  assert.equal(result.response.status, 400);
  assert.equal((await result.response.json()).error.code, "invalid_encrypted_content");
});

test("does not retry once request preparation has dropped a summary-only reasoning item", async () => {
  const { result, calls } = await executeAgainst([replayRejection()], {
    model: "gpt-5.5",
    input: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "summary" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    ],
  });
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(calls[0].body.input).includes('"reasoning"'), false);
  assert.equal(result.response.status, 400);
  assert.equal((await result.response.json()).error.code, "invalid_encrypted_content");
});

test("does not resend a non-replayable request", async () => {
  const executor = new CodexExecutor();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return replayRejection();
  }) as typeof fetch;
  try {
    const result = await executor.execute({
      model: "gpt-5.5",
      body: requestBody(),
      stream: true,
      credentials: { accessToken: "codex-token" },
      nonReplayableRequest: true,
    });
    assert.equal(calls, 1);
    assert.equal((await result.response.json()).error.code, "invalid_encrypted_content");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries on the invalid_encrypted_content code even without the verify message", async () => {
  const { result, calls } = await executeAgainst([
    upstreamError({
      message: "bad",
      type: "invalid_request_error",
      code: "invalid_encrypted_content",
    }),
    sseOk(),
  ]);
  assert.equal(calls.length, 2);
  assert.equal(result.response.status, 200);
});

test("an oversized 400 body is not buffered or classified as a replay rejection", async () => {
  const { result, calls } = await executeAgainst([
    upstreamError({ message: VERIFY_FAILED, code: "", padding: "x".repeat(32 * 1024) }),
  ]);
  assert.equal(calls.length, 1);
  assert.equal(result.response.status, 400);
  await result.response.body?.cancel();
});

test("a stalled 400 body does not hang the replay classifier", { timeout: 10_000 }, async () => {
  const stalled = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":{"message":"The encrypted'));
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } }
  );
  const started = Date.now();
  assert.equal(await readCodexReasoningReplayRejection(stalled), null);
  assert.ok(Date.now() - started < 4_000, "classification gives up within its time bound");
  await stalled.body?.cancel().catch(() => undefined);
});

test("does not retry unrelated 400s", async () => {
  const { result, calls } = await executeAgainst([
    upstreamError({ message: "Unknown parameter: input[0].content", code: "unknown_parameter" }),
  ]);
  assert.equal(calls.length, 1);
  assert.equal(result.response.status, 400);
  assert.equal((await result.response.json()).error.code, "unknown_parameter");
});

test("does not retry the same message at a non-400 status", async () => {
  const { result, calls } = await executeAgainst([replayRejection(422)]);
  assert.equal(calls.length, 1);
  assert.equal(result.response.status, 422);
});

test("a final replay rejection never rotates accounts", () => {
  const text = JSON.stringify({
    error: {
      message: VERIFY_FAILED,
      type: "invalid_request_error",
      code: "invalid_encrypted_content",
    },
  });
  const verdict = checkFallbackError(400, text, 0, "gpt-5.5", "codex", null, null, {
    code: "invalid_encrypted_content",
    type: "invalid_request_error",
  });
  assert.equal(verdict.shouldFallback, false);
  assert.equal(verdict.cooldownMs, 0);
  assert.equal(checkFallbackError(400, VERIFY_FAILED, 0, "gpt-5.5", "codex").shouldFallback, false);
});

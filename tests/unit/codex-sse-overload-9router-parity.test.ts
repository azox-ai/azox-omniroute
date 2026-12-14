import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanupTempDataDir } from "../_setup/tempDataDir.ts";
import type { ExecuteInput } from "../../open-sse/executors/base.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omr-codex-sse-retry-"));
process.env.DATA_DIR = dataDir;
const { CodexExecutor, peekCodexSseTransientError } =
  await import("../../open-sse/executors/codex.ts");
const { parseUpstreamError } = await import("../../open-sse/utils/error.ts");
const { shouldRetrySameAccountTransport } =
  await import("../../src/sse/services/sameAccountTransportRetry.ts");

test.after(() => cleanupTempDataDir(dataDir));

const frame = (type: string, fields: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const overload = frame("error", { error: { code: "server_is_overloaded", message: "Busy" } });
const completion = frame("response.completed", { response: { status: "completed" } });
const encoder = new TextEncoder();

function sse(...chunks: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
}

const input: ExecuteInput = {
  model: "gpt-5.5",
  body: { model: "gpt-5.5", input: [{ role: "user", content: "hi" }] },
  stream: true,
  credentials: { accessToken: "test-token", availableAccountCount: 1 },
};

async function withUpstream<T>(
  respond: (attempt: number) => Response,
  run: (calls: { url: string; headers: Headers; body: string }[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: { url: string; headers: Headers; body: string }[] = [];
  globalThis.fetch = async (url, options) => {
    calls.push({
      url: String(url),
      headers: new Headers(options?.headers),
      body: String(options?.body),
    });
    return respond(calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function assertFinalOverload(response: Response) {
  assert.equal(response.status, 503);
  const error = await parseUpstreamError(response, "codex");
  assert.equal(error.errorCode, "service_unavailable");
  assert.equal(error.errorType, "upstream_response_error");
  assert.equal(
    shouldRetrySameAccountTransport({
      provider: "codex",
      status: error.statusCode,
      errorText: error.message,
      errorType: error.errorType,
      errorCode: error.errorCode,
      attempt: 0,
    }),
    false
  );
}

test("detects a split overload frame after more than 8 KiB of handshake metadata", async () => {
  const metadata = frame("response.metadata", { padding: "x".repeat(12 * 1024) });
  const result = await peekCodexSseTransientError(
    sse(metadata, overload.slice(0, 35), overload.slice(35)),
    500
  );
  assert.equal(result.matched, "server_is_overloaded");
});

test("does not inspect overloads beyond the 256 KiB bootstrap budget", async () => {
  const wire = frame("response.metadata", { padding: "x".repeat(256 * 1024) }) + overload;
  const result = await peekCodexSseTransientError(sse(wire), 500);
  assert.equal(result.matched, null);
  assert.ok(result.replacementBody);
  assert.equal(await new Response(result.replacementBody).text(), wire);
});

test("releases the stream after the 17th handshake or comment, before filtering Codex events", async () => {
  const keepalive = ": keep-alive\n\n";
  const metadata = frame("codex.response.metadata");
  await withUpstream(
    () => sse((keepalive + metadata).repeat(8) + keepalive + overload),
    async (calls) => {
      const { response } = await new CodexExecutor().execute(input);
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      assert.match(await response.text(), /server_is_overloaded/);
    }
  );
});

test("does not retry after generated tool output starts", async () => {
  const tool = frame("response.output_item.added", {
    item: { type: "function_call", name: "lookup" },
  });
  await withUpstream(
    () => sse(tool + overload),
    async (calls) => {
      const { response } = await new CodexExecutor().execute(input);
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      assert.match(await response.text(), /lookup/);
    }
  );
});

for (const [name, changes, wire] of [
  ["two accounts", { credentials: { ...input.credentials, availableAccountCount: 2 } }, overload],
  ["unknown account count", { credentials: { accessToken: "test-token" } }, overload],
  ["skipUpstreamRetry", { skipUpstreamRetry: true }, overload],
  ["nonReplayableRequest", { nonReplayableRequest: true }, overload],
  [
    "explicit model capacity",
    {},
    frame("error", { error: { code: "model_at_capacity", message: "Busy" } }),
  ],
  [
    "model capacity message",
    {},
    frame("error", { error: { message: "Selected model is at capacity" } }),
  ],
] as const) {
  test(`${name} hands off a 503 without a transport retry`, async () => {
    await withUpstream(
      () => sse(wire),
      async (calls) => {
        const { response } = await new CodexExecutor().execute({ ...input, ...changes });
        await assertFinalOverload(response);
        assert.equal(calls.length, 1);
      }
    );
  });
}

test(
  "a single account stops after three retries and returns a 503 that chat does not replay",
  { timeout: 15_000 },
  async () => {
    await withUpstream(
      () => sse(overload),
      async (calls) => {
        const { response } = await new CodexExecutor().execute(input);
        await assertFinalOverload(response);
        assert.equal(calls.length, 4);
      }
    );
  }
);

test(
  "an overload retry reuses the stripped wire request after reasoning recovery",
  { timeout: 10_000 },
  async () => {
    const body = {
      model: input.model,
      input: [
        { type: "reasoning", encrypted_content: "test-ciphertext" },
        { role: "user", content: "hi" },
      ],
    };
    await withUpstream(
      (attempt) => {
        if (attempt === 1)
          return Response.json({ error: { code: "invalid_encrypted_content" } }, { status: 400 });
        return sse(attempt === 2 ? overload : completion);
      },
      async (calls) => {
        const { response } = await new CodexExecutor().execute({ ...input, body });
        assert.equal(response.status, 200);
        assert.equal(calls.length, 3);
        assert.match(calls[0].body, /test-ciphertext/);
        assert.doesNotMatch(calls[1].body, /test-ciphertext/);
        assert.equal(calls[2].url, calls[1].url);
        assert.deepEqual(calls[2].headers, calls[1].headers);
        assert.equal(calls[2].body, calls[1].body);
        assert.match(await response.text(), /response.completed/);
      }
    );
  }
);

test(
  "client abort during backoff stops before another upstream send",
  { timeout: 5_000 },
  async () => {
    const controller = new AbortController();
    await withUpstream(
      () => sse(overload),
      async (calls) => {
        const abort = setTimeout(() => controller.abort(), 200);
        try {
          await assert.rejects(
            new CodexExecutor().execute({ ...input, signal: controller.signal }),
            { name: "AbortError" }
          );
          assert.equal(calls.length, 1);
        } finally {
          clearTimeout(abort);
        }
      }
    );
  }
);

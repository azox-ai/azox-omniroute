// chatgpt.com can answer a streaming Codex request with SSE bytes and an empty
// content-type. The executor already peeks that body as SSE (assumeSse, #7536),
// but it forwarded the empty header, so the native empty-turn observer parsed
// the whole stream as one JSON document: eventCount 0, unparsedFrames 1, no
// terminal — and a clean empty `response.completed` could never be recognized.
// 9router treats an empty Codex content-type as SSE (executors/codex.js).
import test from "node:test";
import assert from "node:assert/strict";

import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import {
  markEmptyTurnExecution,
  hasCleanEmptyStreamTerminal,
  getEmptyTurnDiagnostics,
} from "../../open-sse/utils/emptyTurnPolicy.ts";
import { getRegistryEntry } from "../../open-sse/config/providerRegistry.ts";

const completed = {
  type: "response.completed",
  response: {
    id: "resp_fixture",
    status: "completed",
    output: [],
    usage: { input_tokens: 59543, output_tokens: 4 },
  },
};
const sse = `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`;

async function executeWith(body: string, contentType: string, stream: boolean) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(body, { status: 200, headers: { "content-type": contentType } });
  try {
    return await new CodexExecutor().execute({
      model: "gpt-5.5",
      body: { model: "gpt-5.5", input: [{ role: "user", content: "hello" }] },
      stream,
      credentials: { accessToken: "synthetic-fixture-token" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("streaming Codex SSE with an empty content-type is labelled as SSE", async () => {
  const result = await executeWith(sse, "", true);
  assert.equal(result.response.status, 200);
  assert.match(result.response.headers.get("content-type") || "", /text\/event-stream/);

  const observed = markEmptyTurnExecution(result.response, getRegistryEntry("codex")!.baseUrl, {
    connectionId: "fixture",
    accessToken: "synthetic-fixture-token",
  });
  assert.equal((await observed.text()).trim(), sse.trim());
  const diagnostics = getEmptyTurnDiagnostics(observed) as Record<string, unknown>;
  assert.equal(diagnostics.unparsedFrames, 0);
  assert.equal(diagnostics.terminalType, "response.completed");
  assert.equal(hasCleanEmptyStreamTerminal(observed), true);
});

test("non-streaming Codex response with an empty content-type is left untouched", async () => {
  const json = JSON.stringify({ ...completed.response, object: "response" });
  const result = await executeWith(json, "", false);
  assert.equal(result.response.headers.get("content-type") || "", "");
  assert.equal(await result.response.text(), json);
});

test("an explicit JSON content-type on a streaming request is not relabelled", async () => {
  const json = JSON.stringify({ ...completed.response, object: "response" });
  const result = await executeWith(json, "application/json", true);
  assert.match(result.response.headers.get("content-type") || "", /application\/json/);
});

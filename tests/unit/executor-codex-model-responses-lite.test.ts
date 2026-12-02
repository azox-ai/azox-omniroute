import test from "node:test";
import assert from "node:assert/strict";

import { CodexExecutor } from "../../open-sse/executors/codex.ts";

// 9Router selects Responses Lite from model metadata (`responsesLite: true`)
// for the Sol/Luna family. OmniRoute only honored a client header or the
// matching WebSocket client_metadata flag, so the same model left this gateway
// on the regular Responses wire: tools and instructions stayed top-level,
// reasoning kept a summary, and parallel_tool_calls was left untouched.
// Lite models must take the Lite shape even when the caller sends no header.
// A client Lite header on any other model must keep working. Hosted web_search
// cannot run on a Lite prefix, so that request stays on regular Responses.

async function capture(
  model: string,
  body: Record<string, unknown>,
  clientHeaders?: Record<string, string>
): Promise<Record<string, unknown>> {
  const executor = new CodexExecutor();
  const originalFetch = globalThis.fetch;
  let captured: Record<string, unknown> = {};
  globalThis.fetch = async (_url, init) => {
    captured = JSON.parse(String(init?.body || "{}"));
    return new Response(JSON.stringify({ id: "resp_lite", object: "response" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await executor.execute({
      model,
      body,
      stream: true,
      credentials: { accessToken: "codex-token" },
      clientHeaders,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  return captured;
}

test("a Lite-catalog model uses the Responses Lite wire without a client header", async () => {
  const captured = await capture("gpt-6-sol", {
    model: "gpt-6-sol",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
    instructions: "be brief",
    parallel_tool_calls: true,
  });

  const input = captured.input as Array<Record<string, unknown>>;
  assert.equal(Array.isArray(input), true);
  assert.equal(input[0]?.type, "additional_tools");
  assert.equal(captured.tools, null);
  assert.equal(captured.instructions, "");
  assert.equal(captured.parallel_tool_calls, false);
  const reasoning = captured.reasoning as Record<string, unknown>;
  assert.equal(reasoning.context, "all_turns");
  assert.equal("summary" in reasoning, false);
});

test("an effort alias of a Lite model still uses the Lite wire", async () => {
  const captured = await capture("gpt-6-sol-high", {
    model: "gpt-6-sol-high",
    messages: [{ role: "user", content: "hi" }],
  });
  const input = captured.input as Array<Record<string, unknown>>;
  assert.equal(input[0]?.type, "additional_tools");
  assert.equal(captured.parallel_tool_calls, false);
  assert.equal(captured.model, "gpt-6-sol");
});

test("a non-Lite model without the Lite header stays on regular Responses", async () => {
  const captured = await capture("gpt-6-astra", {
    model: "gpt-6-astra",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
  });
  const input = captured.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some((item) => item?.type === "additional_tools"),
    false
  );
  assert.ok(Array.isArray(captured.tools));
  assert.equal(captured.parallel_tool_calls, undefined);
});

test("an explicit Lite header still forces Lite on a non-catalog model", async () => {
  const captured = await capture(
    "gpt-5.4",
    {
      model: "gpt-5.4",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    },
    { "X-OpenAI-Internal-Codex-Responses-Lite": "true" }
  );
  const input = captured.input as Array<Record<string, unknown>>;
  assert.equal(input[0]?.type, "additional_tools");
  assert.equal(captured.parallel_tool_calls, false);
});

test("hosted web_search keeps a Lite-catalog model on regular Responses", async () => {
  const captured = await capture("gpt-6-luna", {
    model: "gpt-6-luna",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    tools: [{ type: "web_search" }],
    instructions: "search first",
  });
  const input = captured.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some((item) => item?.type === "additional_tools"),
    false
  );
  assert.equal(captured.instructions, "search first");
  assert.ok(Array.isArray(captured.tools));
});

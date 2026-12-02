import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeCodexResponsesInput, sanitizeResponsesInputItems } from "../../open-sse/services/responsesInputSanitizer.ts";

// A Responses hop that fans out through more than one gateway can hand a reasoning item back
// with an upstream namespace glued onto its id, e.g.
// `rs_6afd7c8d4956eec622f34216:rs_01a1ee2e904c71e58a47874201f615d1`. `:` is not a legal
// character in a Responses item id, so the next strict upstream rejects the whole request:
// `Invalid 'input[N].id': Expected an ID that contains letters, numbers, underscores, or
// dashes`. Transliterating the colon is worse: the id keeps a valid shape but no longer
// matches the item's encrypted payload, and the request fails with "encrypted content could
// not be verified" instead. A reasoning item's id is bound to its `encrypted_content`, so the
// only safe repair is to drop the item from the replayed history.

const NAMESPACED_ID = "rs_6afd7c8d4956eec622f34216:rs_01a1ee2e904c71e58a47874201f615d1";

test("drops a reasoning item whose id is namespaced with a colon", () => {
  const input = [
    { type: "message", role: "user", content: "hello" },
    { type: "reasoning", id: NAMESPACED_ID, encrypted_content: "opaque" },
    { type: "message", role: "user", content: "world" },
  ];

  const out = sanitizeResponsesInputItems(input, false) as Array<Record<string, unknown>>;

  assert.equal(out.length, 2);
  assert.deepEqual(out, [input[0], input[2]]);
});

test("drops a reasoning item with more than one namespace level", () => {
  const out = sanitizeResponsesInputItems(
    [{ type: "reasoning", id: "rs_a1b2:rs_c3d4:rs_e5f6" }],
    false
  ) as Array<Record<string, unknown>>;

  assert.equal(out.length, 0);
});

test("keeps a plain reasoning id and its encrypted payload", () => {
  const item = {
    type: "reasoning",
    id: "rs_6afd7c8d4956eec622f34216",
    encrypted_content: "opaque",
  };

  const out = sanitizeResponsesInputItems([item], false) as Array<Record<string, unknown>>;

  assert.equal(out.length, 1);
  assert.equal(out[0], item);
  assert.equal(out[0].id, "rs_6afd7c8d4956eec622f34216");
});

test("keeps non-reasoning items, including a colon-bearing function_call id", () => {
  const out = sanitizeResponsesInputItems(
    [
      { type: "message", id: "msg_tmp_e0nft2b6idb", role: "assistant", content: "reply" },
      { type: "function_call", id: "fc_a:fc_b", name: "shell", arguments: "{}" },
    ],
    false
  ) as Array<Record<string, unknown>>;

  // The reasoning-only rule must not widen into the function_call path: tool-call ids are
  // matched by the client, so existing id rewriting stays in charge there.
  assert.equal(out.length, 2);
  assert.equal(out[0].id, "msg_tmp_e0nft2b6idb");
  assert.equal(out[1].type, "function_call");
  assert.equal(out[1].name, "shell");
});

test("does not drop a reasoning item that has no id", () => {
  const out = sanitizeResponsesInputItems(
    [{ type: "reasoning", summary: [{ type: "summary_text", text: "thought" }] }],
    false
  ) as Array<Record<string, unknown>>;

  assert.equal(out.length, 1);
  assert.equal(out[0].type, "reasoning");
});

test("dropNamespacedReasoning:false leaves the namespaced item to the existing id sanitizer", () => {
  const out = sanitizeResponsesInputItems([{ type: "reasoning", id: NAMESPACED_ID }], false, {
    dropNamespacedReasoning: false,
  }) as Array<Record<string, unknown>>;

  assert.equal(out.length, 1);
});

test("the Codex call site drops it too, on both passthrough modes", () => {
  const makeBody = (): Record<string, unknown> => ({
    input: [
      { type: "message", role: "user", content: "hello" },
      { type: "reasoning", id: NAMESPACED_ID, encrypted_content: "opaque" },
    ],
  });

  for (const nativeCodexPassthrough of [false, true]) {
    const body = makeBody();
    sanitizeCodexResponsesInput(body, nativeCodexPassthrough);
    assert.deepEqual(body.input, [{ type: "message", role: "user", content: "hello" }]);
  }
});

test("clones the kept items and never mutates the caller's array", () => {
  const items = [
    { type: "reasoning", id: NAMESPACED_ID },
    { type: "message", role: "user", content: "hi" },
  ];
  const snapshot = structuredClone(items);

  sanitizeResponsesInputItems(items);

  assert.deepEqual(items, snapshot);
});
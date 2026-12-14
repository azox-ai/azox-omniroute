// Review 4 — {"error":null} trong một chunk bình thường không phải sự kiện lỗi.
import test from "node:test";
import assert from "node:assert/strict";

import { streamSummary } from "./llm-trace-r3-helpers.ts";

test('a data line with "error": null is not an error event', async () => {
  const s = await streamSummary([
    'data: {"error":null,"choices":[{"delta":{"content":"o"}}]}\n\n',
    'data: {"error": null, "choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ]);
  assert.equal(s.outcome, "success");
});

test('"error": {...} is still an error event', async () => {
  const s = await streamSummary(['data: {"error":{"message":"boom"}}\n\n', "data: [DONE]\n\n"]);
  assert.equal(s.outcome, "failure");
});

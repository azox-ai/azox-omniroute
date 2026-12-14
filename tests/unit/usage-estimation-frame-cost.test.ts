// Regression for the event-loop stalls caused by per-frame usage estimation.
//
// `createSSEStream` resolves accounting usage for every upstream frame of a
// passthrough stream (`sanitizePassthroughUsage` → `getAccountingUsage`), and
// when the provider did not report input tokens that path estimates them from
// the whole request body. The old estimator serialized + tokenized the entire
// multi-hundred-KB body on every call (~40 ms for a 1.4 MB body), so a stream
// with hundreds of frames pinned the main thread for tens of seconds and
// `/healthz` stalled. The estimator is now a single linear pass and the result
// is cached per request body.
//
// Upstream v3.8.55 (KEA-9197) estimates chat bodies from their prompt fields, so
// the token-count oracle below is compared through the whole-body fallback path:
// a body with no known prompt field (`payload` here) is still estimated from its
// serialized JSON, which is exactly what the legacy estimator did.
import test from "node:test";
import assert from "node:assert/strict";

import { estimateInputTokens } from "../../open-sse/utils/usageEstimation.ts";

/** The previous implementation, kept here as the accuracy oracle. */
function legacyEstimateTokenCount(text: unknown): number {
  if (!text || typeof text !== "string") return 0;
  const cjkMatches = text.match(/[　-鿿豈-﫿\u{20000}-\u{2fa1f}]/gu);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCJK = text.replace(/[　-鿿豈-﫿]/g, " ");
  const tokens = nonCJK
    .split(/(\s+|[^\w\s]|(?<=[a-z])(?=[A-Z]))/)
    .filter((t) => t && t.trim().length > 0);
  return cjkCount + Math.ceil(tokens.length * 1.3);
}

function legacyEstimateInputTokens(body: unknown): number {
  if (!body || typeof body !== "object") return 0;
  const record = body as Record<string, unknown>;
  let toolTokens = 0;
  let messageTokens = 0;
  if (record.tools && Array.isArray(record.tools)) {
    toolTokens = Math.ceil(JSON.stringify(record.tools).length / 6);
    const { tools, ...bodyWithoutTools } = record;
    messageTokens = legacyEstimateTokenCount(JSON.stringify(bodyWithoutTools));
  } else {
    messageTokens = legacyEstimateTokenCount(JSON.stringify(record));
  }
  return messageTokens + toolTokens;
}

/** Deterministic PRNG so a failure is reproducible. */
function createRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

const ALPHABET = [
  "a",
  "B",
  "z",
  "0",
  "_",
  "-",
  ".",
  " ",
  "\n",
  "\t",
  "　",
  "中",
  "あ",
  "한",
  "😀",
  "é",
  "A",
  "x",
  "Y",
  "/",
  "(",
  ",",
  "𐀀",
  "𠀀",
];

test("linear estimator matches the legacy token counts", () => {
  const samples = [
    "hello world",
    "camelCaseIdentifierAndHTTPResponse",
    "你好世界，这是一个测试。Hello 世界!",
    "emoji 😀 test 🎉🎉 done",
    "日本語のテキストとＡＢＣ全角",
    "a_b-c.d e9f 12345 678",
    "𐀀𐀁 astral non-cjk 𠀀𠀁 astral cjk",
    "mixed　ideographic space﻿bom",
    "",
    "   ",
    "line1\nline2\t tabbed\r\nwin",
    JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
  ];
  for (const sample of samples) {
    const body = { payload: [{ role: "user", content: sample }] };
    assert.equal(
      estimateInputTokens(body),
      legacyEstimateInputTokens(body),
      `estimate differs for ${JSON.stringify(sample).slice(0, 60)}`
    );
  }
});

test("linear estimator matches the legacy token counts on random text", () => {
  const random = createRandom(0xc0ffee);
  for (let iteration = 0; iteration < 500; iteration++) {
    let text = "";
    const length = Math.floor(random() * 48);
    for (let index = 0; index < length; index++) {
      text += ALPHABET[Math.floor(random() * ALPHABET.length)];
    }
    const body = { payload: [{ role: "user", content: text }] };
    assert.equal(
      estimateInputTokens(body),
      legacyEstimateInputTokens(body),
      `estimate differs for ${JSON.stringify(text)}`
    );
  }
});

test("tools split is unchanged", () => {
  const body = {
    model: "m",
    tools: [{ type: "function", name: "t", parameters: { type: "object", properties: {} } }],
    payload: [{ role: "user", content: "use the tool" }],
  };
  assert.equal(estimateInputTokens(body), legacyEstimateInputTokens(body));
});

test("repeated estimation of one request body serializes it once", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "stream me a long answer" }],
    tools: [{ type: "function", name: "t" }],
  };
  const originalStringify = JSON.stringify;
  let serializations = 0;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    serializations += 1;
    return (originalStringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;
  try {
    const first = estimateInputTokens(body);
    const serializationsAfterFirstCall = serializations;
    assert.ok(serializationsAfterFirstCall > 0);
    for (let frame = 0; frame < 50; frame++) estimateInputTokens(body);
    assert.equal(estimateInputTokens(body), first);
    assert.equal(
      serializations,
      serializationsAfterFirstCall,
      "every frame after the first must hit the per-body cache"
    );
  } finally {
    JSON.stringify = originalStringify;
  }
});

test("late turns with a fresh body object are still estimated", () => {
  const firstBody = { messages: [{ role: "user", content: "first turn" }] };
  const secondBody = { messages: [{ role: "user", content: "first turn plus much more text" }] };
  assert.ok(estimateInputTokens(secondBody) > estimateInputTokens(firstBody));
});

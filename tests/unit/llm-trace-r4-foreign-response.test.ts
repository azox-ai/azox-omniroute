// Review 4 — kết quả executor là Response của undici (proxy transport), không phải Response toàn cục.
import test from "node:test";
import assert from "node:assert/strict";

import { withLlmTrace, observeExecutorDispatch } from "../../src/shared/utils/llmTraceContext.ts";
import { captureStdout, req, attempts, summaries } from "./llm-trace-r3-helpers.ts";

function foreignResponse(status: number, headers: Record<string, string> = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    [Symbol.toStringTag]: "Response",
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null },
    text: async () => "{}",
    clone() { return this; },
  };
}

for (const shape of ["bare", "wrapped"] as const) {
  test(`foreign (undici) response ${shape}: status and vendor id are recorded`, async () => {
    const cap = captureStdout();
    try {
      const handler = withLlmTrace("/v1/chat/completions", async () => {
        const fr = foreignResponse(200, { "x-request-id": "req_undici" });
        await observeExecutorDispatch({ provider: "p", model: "m" }, async () => (shape === "bare" ? fr : { response: fr }));
        return new Response("{}", { status: 200 });
      });
      await (await handler(req())).text();
      const a = attempts(cap.lines);
      assert.equal(a.length, 1);
      assert.equal(a[0].status, 200);
      assert.equal(a[0].outcome, "success");
      assert.equal(a[0].upstream_request_id, "req_undici");
      assert.equal(summaries(cap.lines)[0].outcome, "success");
    } finally { cap.restore(); }
  });
}

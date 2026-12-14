// Helpers dùng chung cho các test review 3 của llmTraceContext.
import assert from "node:assert/strict";
import { withLlmTrace, recordProviderAttempt } from "../../src/shared/utils/llmTraceContext.ts";

export function captureStdout() {
  const lines: Record<string, unknown>[] = [];
  const original = process.stdout.write.bind(process.stdout);
  // Chỉ giữ dòng log llm_gateway.*; mọi thứ khác (kể cả kết quả test mà runner đọc từ stdout) đi tiếp bình thường.
  (process.stdout as unknown as { write: (...args: unknown[]) => boolean }).write = (chunk: unknown, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
    if (!text.includes('"event":"llm_gateway.')) return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
    for (const line of text.split("\n")) {
      if (!line.startsWith("{")) continue;
      try { lines.push(JSON.parse(line)); } catch { /* not ours */ }
    }
    return true;
  };
  return { lines, restore: () => { (process.stdout as unknown as { write: typeof original }).write = original; } };
}

export const req = (signal?: AbortSignal) =>
  new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "x-correlation-id": "corr-r3", "x-llm-attempt-id": "litellm-a1" },
    body: "{}",
    signal,
  });

export const enc = new TextEncoder();
export const sseChunks = (chunks: string[], close = true) =>
  new ReadableStream<Uint8Array>({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); if (close) c.close(); },
  });
export const SSE = { "content-type": "text/event-stream" };
export const summaries = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "llm_gateway.request_summary");
export const attempts = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "llm_gateway.router_attempt");

export async function streamSummary(chunks: string[]) {
  const cap = captureStdout();
  try {
    const handler = withLlmTrace("/v1/chat/completions", async () => {
      recordProviderAttempt({ provider: "p", model: "m", response: new Response("", { status: 200 }) });
      return new Response(sseChunks(chunks), { headers: SSE });
    });
    const res = await handler(req());
    await res.text();
    const s = summaries(cap.lines);
    assert.equal(s.length, 1);
    return s[0];
  } finally { cap.restore(); }
}


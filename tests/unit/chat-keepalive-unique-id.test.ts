import test from "node:test";
import assert from "node:assert/strict";
import {
  createOpenAIKeepaliveFrame,
  withEarlyStreamKeepalive,
} from "../../open-sse/utils/earlyStreamKeepalive.ts";
import {
  createSseHeartbeatTransform,
  HEARTBEAT_SHAPES,
} from "../../open-sse/utils/sseHeartbeat.ts";

// A gateway in front of OmniRoute takes the first chunk's id as the id of the whole response.
// LiteLLM also uses it as the primary key of its request log and skips duplicates, so one id
// shared by every slow stream left all but the first of them out of that log.

const ids = (text: string) =>
  text
    .split("\n\n")
    .filter((entry) => entry.startsWith("data: {"))
    .map((entry) => JSON.parse(entry.slice(6)))
    .filter((payload) => payload.model === "keepalive")
    .map((payload) => payload.id as string);

async function slowStart(): Promise<string[]> {
  const handler = new Promise<Response>((resolve) => {
    setTimeout(() => resolve(new Response("data: [DONE]\n\n")), 330);
  });
  const response = await withEarlyStreamKeepalive(handler, {
    thresholdMs: 5,
    intervalMs: 250,
    keepaliveFrame: createOpenAIKeepaliveFrame(),
  });
  return ids(await response.text());
}

async function quietStream(): Promise<string[]> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      setTimeout(() => controller.close(), 90);
    },
  });
  const transform = createSseHeartbeatTransform({
    intervalMs: 20,
    shape: HEARTBEAT_SHAPES.OPENAI_CHUNK,
  });
  return ids(await new Response(source.pipeThrough(transform)).text());
}

for (const [name, run] of [
  ["slow start", slowStart],
  ["quiet stream", quietStream],
] as const) {
  test(`${name}: one keepalive id per stream, different between streams`, async () => {
    const [first, second] = await Promise.all([run(), run()]);
    for (const seen of [first, second]) {
      assert.ok(seen.length >= 2, "the stream must repeat its keepalive");
      assert.equal(new Set(seen).size, 1, "one stream keeps one id");
      assert.match(seen[0], /^chatcmpl-keepalive-[0-9a-f-]{36}$/);
    }
    assert.notEqual(first[0], second[0]);
  });
}

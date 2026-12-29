import { decodeCodexSseFrame } from "./ssePeekProgress.ts";
import { CODEX_SSE_MODEL_UNAVAILABLE_PATTERNS } from "./sseModelUnavailable.ts";
import {
  CODEX_OVERLOADED_OUTPUT_MATCH,
  CODEX_OVERLOADED_OUTPUT_MESSAGE,
} from "./sseOverloadedOutput.ts";

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
// rate_limit_* deliberately stays an in-stream verdict (unchanged OmniRoute behavior):
// mapping it to a synthetic status would change account cooldown semantics.
const overloadCodes = new Set(["server_is_overloaded", "service_unavailable_error"]);
const modelCapacityCode = "model_at_capacity";
const genericCodes = new Set([
  "",
  "error",
  "response.failed",
  "server_error",
  "upstream_error",
  "api_error",
]);
const capacityMessage = "selected model is at capacity";
const overloadText = CODEX_OVERLOADED_OUTPUT_MESSAGE.toLowerCase();
const MAX_BOOTSTRAP_FRAMES = 16;

type Decision =
  | {
      kind: "failure";
      matched: string;
      message: string;
      modelUnavailable?: boolean;
      retryable?: boolean;
    }
  | { kind: "handoff" };

const lowerString = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";
const hasKeys = (value: JsonRecord): boolean => Object.keys(value).length > 0;
const isOverloadOutput = (outputText: string): boolean =>
  outputText.trim().toLowerCase() === overloadText;
const overloadFailure = (): Decision => ({
  kind: "failure",
  matched: CODEX_OVERLOADED_OUTPUT_MATCH,
  message: CODEX_OVERLOADED_OUTPUT_MESSAGE,
  retryable: true,
});
const HANDOFF: Decision = { kind: "handoff" };

function isFailureEvent(
  event: JsonRecord,
  response: JsonRecord,
  direct: JsonRecord,
  nested: JsonRecord
): boolean {
  const type = event.type;
  return (
    type === "error" ||
    type === "response.failed" ||
    (response.status === "failed" && hasKeys(nested)) ||
    (!type && hasKeys(direct))
  );
}

function failureMessage(error: JsonRecord, event: JsonRecord): string {
  if (typeof error.message === "string") return error.message;
  return typeof event.message === "string" ? event.message : "";
}

function failureStatus(error: JsonRecord, response: JsonRecord, event: JsonRecord): unknown {
  return (
    error.status_code ?? error.status ?? response.status_code ?? event.status_code ?? event.status
  );
}

/** Startup overload may be retried on the same account; model capacity goes straight to fallback. */
function capacityMatch(
  code: string,
  errorType: string,
  message: string
): { matched: string; retryable: boolean } | null {
  if (overloadCodes.has(code)) return { matched: code, retryable: true };
  if (overloadCodes.has(errorType)) return { matched: errorType, retryable: true };
  if (code === modelCapacityCode || errorType === modelCapacityCode)
    return { matched: modelCapacityCode, retryable: false };
  const lower = message.toLowerCase();
  if (lower.includes(capacityMessage)) return { matched: capacityMessage, retryable: false };
  if (lower.includes("currently overloaded"))
    return { matched: "currently overloaded", retryable: true };
  return null;
}

const isCapacityCode = (value: string): boolean =>
  overloadCodes.has(value) || value === modelCapacityCode;

/** Classify one complete error declaration (the failure branch of the wire walk). */
function classifyFailureEvent(
  event: JsonRecord,
  response: JsonRecord,
  direct: JsonRecord,
  nested: JsonRecord
): Decision {
  // A top-level `{type:"error", code, message}` payload is its own error body.
  const error = hasKeys(direct) ? direct : hasKeys(nested) ? nested : event;
  const message = failureMessage(error, event);
  const code = lowerString(error.code);
  const errorType = lowerString(error.type);
  const status = failureStatus(error, response, event);
  if (typeof status === "number" && status >= 400 && status < 500) return HANDOFF;
  // Input/quota/auth verdicts beat diagnostic prose that quotes overload.
  const concreteNonCapacity = [code, errorType].some(
    (value) => !genericCodes.has(value) && !isCapacityCode(value)
  );
  const unavailable = CODEX_SSE_MODEL_UNAVAILABLE_PATTERNS.find((pattern) =>
    message.toLowerCase().includes(pattern)
  );
  if (unavailable)
    return { kind: "failure", matched: unavailable, message, modelUnavailable: true };
  if (concreteNonCapacity) return HANDOFF;
  const capacity = capacityMatch(code, errorType, message);
  return capacity
    ? { kind: "failure", ...capacity, message: message || capacity.matched }
    : HANDOFF;
}

function isNonEmptyDelta(type: unknown, event: JsonRecord): boolean {
  return (
    typeof type === "string" &&
    type.startsWith("response.") &&
    type.endsWith(".delta") &&
    typeof event.delta === "string" &&
    event.delta.length > 0
  );
}

/** A non-message output item (function/custom tool call, web search, ...) is generated output. */
function isToolItemEvent(event: JsonRecord): boolean {
  const itemType = record(event.item).type;
  return typeof itemType === "string" && itemType !== "message" && itemType !== "reasoning";
}

/** Accumulated output text after this event; null when the stream is real output (handoff). */
function nextOutputText(type: unknown, event: JsonRecord, outputText: string): string | null {
  if (type === "response.output_text.delta" && typeof event.delta === "string") {
    const next = outputText + event.delta;
    const trimmed = next.trim();
    return trimmed && !overloadText.startsWith(trimmed.toLowerCase()) ? null : next;
  }
  return isNonEmptyDelta(type, event) || isToolItemEvent(event) ? null : outputText;
}

/** Wire-order bootstrap inspector, fed incrementally with decoded text.
 * Only complete error declarations can trigger fallback; output already delivered
 * in the same network chunk cannot be replaced by a 503. Keeps the narrow,
 * whole-output fake-200 overload exception. Comments, handshakes and other
 * output-free frames are capped at MAX_BOOTSTRAP_FRAMES (9router parity): the
 * 17th releases the stream so a long keep-alive bootstrap is never held.
 */
export class CodexSsePeekScanner {
  private pending = "";
  private outputText = "";
  private bootstrapFrames = 0;

  push(text: string): Decision | null {
    this.pending += text;
    // Hold back a trailing CR so a CRLF split across chunks is not a boundary.
    const tailCr = this.pending.endsWith("\r") ? "\r" : "";
    const body = tailCr ? this.pending.slice(0, -1) : this.pending;
    const frames = body.replace(/\r\n|\r/g, "\n").split("\n\n");
    this.pending = (frames.pop() ?? "") + tailCr;
    for (const frame of frames) {
      const decision = this.step(frame);
      if (decision) return decision;
    }
    return null;
  }

  end(): Decision | null {
    const tail = this.pending.replace(/\r\n|\r/g, "\n");
    this.pending = "";
    const decision = tail ? this.step(tail) : null;
    if (decision) return decision;
    return isOverloadOutput(this.outputText) ? overloadFailure() : null;
  }

  private step(frame: string): Decision | null {
    const decoded = decodeCodexSseFrame(frame);
    if (decoded.kind !== "event") {
      if (!frame.trim()) return null;
      return ++this.bootstrapFrames > MAX_BOOTSTRAP_FRAMES ? HANDOFF : null;
    }
    const event = decoded.event;
    const type = event.type;
    const response = record(event.response);
    const direct = record(event.error);
    const nested = record(response.error);
    if (isFailureEvent(event, response, direct, nested)) {
      // A partial candidate for the fake-output signature is output too; an
      // unrelated later failure must not replace it.
      if (this.outputText) return HANDOFF;
      return classifyFailureEvent(event, response, direct, nested);
    }
    const next = nextOutputText(type, event, this.outputText);
    if (next === null) return HANDOFF;
    const grew = next !== this.outputText;
    this.outputText = next;
    if (type === "response.completed")
      return isOverloadOutput(this.outputText) ? overloadFailure() : HANDOFF;
    if (!grew && ++this.bootstrapFrames > MAX_BOOTSTRAP_FRAMES) return HANDOFF;
    return null;
  }
}

/** One-shot form of CodexSsePeekScanner (kept for callers/tests inspecting a whole prefix). */
export function inspectCodexSsePeek(text: string, streamEnded = false): Decision | null {
  const scanner = new CodexSsePeekScanner();
  return scanner.push(text) ?? (streamEnded ? scanner.end() : null);
}

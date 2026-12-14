/**
 * Request trace cho LLM gateway (request-trace plan, WP4).
 *
 * - Một trace / request, giữ trong AsyncLocalStorage riêng (không luồn tham số qua các lớp).
 * - Mỗi lần gọi vendor: 1 dòng JSON `llm_gateway.router_attempt` (attempt_id riêng, parent_attempt_id = x-llm-attempt-id).
 * - Lần thử bị bỏ qua trước khi gọi (cooldown / hết account): dispatch_state = "skipped".
 * - Cuối request: đúng 1 dòng `llm_gateway.request_summary`. Với SSE: ghi khi stream thực sự kết thúc.
 *   http_status = mã thực tế đã gửi (stream đã bắt đầu thì 200); kết quả ở outcome / termination_reason.
 * Chỉ metadata: không ghi body, key hay header xác thực. Mọi lỗi của phần này bị nuốt, không ảnh hưởng request.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getProcessStore } from "@/shared/utils/processSingleton";

export type LlmTraceAttempt = {
  attempt_id: string;
  dispatch_state: "dispatched" | "skipped";
  provider: string | null;
  model: string | null;
  account: string | null;
  status: number | null;
  upstream_request_id: string | null;
};

export type LlmTrace = {
  correlationId: string | null;
  parentAttemptId: string | null;
  keyAlias: string | null;
  teamAlias: string | null;
  route: string;
  startedAt: number;
  handlerStatus: number | null;
  truncated: boolean;
  attempts: LlmTraceAttempt[];
  /** Lần thử "skipped" đã ghi (provider|model|reason): hàm dựng response có thể được gọi nhiều lần. */
  skipKeys?: Set<string>;
};

type HeaderBag = { get?: (name: string) => string | null | undefined } | null | undefined;

type Termination = {
  outcome: "success" | "failure" | "cancelled";
  termination_reason: string;
  observed_direction: "upstream" | "downstream" | null;
  error_status_from_upstream: number | null;
};

const MAX_FIELD = 256;
const UPSTREAM_ID_HEADERS = ["x-request-id", "request-id", "x-amzn-requestid", "cf-ray"];
const STREAM_TERMINAL =
  /data:\s*\[DONE\]|"finish_reason"\s*:\s*"[A-Za-z_]+"|response\.completed|response\.incomplete|"message_stop"|"stop_reason"\s*:\s*"[A-Za-z_]+"/;
const STREAM_ERROR = /data:\s*\{\s*"error"\s*:\s*\{[^}]*?"message"\s*:\s*"([^"]{0,200})/;

function traceStore(): AsyncLocalStorage<LlmTrace> {
  return getProcessStore("llmTrace.store", () => new AsyncLocalStorage<LlmTrace>());
}

function bounded(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).replace(/[\r\n]/g, "").trim();
  return text ? text.slice(0, MAX_FIELD) : null;
}

function readHeader(headers: HeaderBag, name: string): string | null {
  try {
    return bounded(headers?.get?.(name));
  } catch {
    return null;
  }
}

function shortId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 16);
}

function emit(record: Record<string, unknown>): void {
  try {
    process.stdout.write(JSON.stringify(record) + "\n");
  } catch {
    /* logging is best effort */
  }
}

export function getLlmTrace(): LlmTrace | null {
  try {
    return traceStore().getStore() ?? null;
  } catch {
    return null;
  }
}

export function setLlmTraceCorrelationId(correlationId: string | null | undefined): void {
  const trace = getLlmTrace();
  const value = bounded(correlationId);
  if (trace && value) trace.correlationId = value;
}

export function setLlmTraceHandlerStatus(status: number | null | undefined): void {
  const trace = getLlmTrace();
  if (trace && typeof status === "number") trace.handlerStatus = status;
}

export function recordProviderAttempt(input: {
  provider?: string | null;
  model?: string | null;
  connectionId?: string | null;
  response?: Response | null;
  error?: unknown;
  startedAt?: number;
  status?: number | null;
  dispatchState?: "dispatched" | "skipped";
  reason?: string | null;
}): void {
  try {
    const trace = getLlmTrace();
    if (!trace) return;
    const dispatchState = input.dispatchState === "skipped" ? "skipped" : "dispatched";
    if (dispatchState === "skipped") {
      // "skipped" được ghi từ hàm dựng response (unavailableResponse / modelCooldownResponse), mà các hàm này
      // cũng dựng câu trả lời CUỐI sau khi đã gọi vendor thật (combo hết target). Khi đó không phải lần thử bị bỏ qua.
      if (trace.attempts.some((a) => a.dispatch_state === "dispatched")) return;
      const key = `${input.provider ?? ""}|${input.model ?? ""}|${input.reason ?? ""}`;
      trace.skipKeys ??= new Set();
      if (trace.skipKeys.has(key)) return;
      trace.skipKeys.add(key);
    }
    const status = input.response ? input.response.status : (input.status ?? null);
    let upstreamRequestId: string | null = null;
    if (input.response && dispatchState === "dispatched") {
      for (const name of UPSTREAM_ID_HEADERS) {
        upstreamRequestId = readHeader(input.response.headers, name);
        if (upstreamRequestId) break;
      }
    }
    const attempt: LlmTraceAttempt = {
      attempt_id: shortId(),
      dispatch_state: dispatchState,
      provider: bounded(input.provider),
      model: bounded(input.model),
      account: bounded(input.connectionId),
      status,
      upstream_request_id: upstreamRequestId,
    };
    if (trace.attempts.length < 200) trace.attempts.push(attempt);
    // Cờ truncated do stream của lần thử trước đặt (lúc flush). Lần gọi vendor mới (retry / target combo khác)
    // sinh stream mới: chỉ stream sau cùng mới là cái client nhận, nên xóa cờ cũ.
    if (dispatchState === "dispatched") trace.truncated = false;
    emit({
      event: "llm_gateway.router_attempt",
      router: "omniroute",
      schema_version: 2,
      correlation_id: trace.correlationId,
      attempt_id: attempt.attempt_id,
      parent_attempt_id: trace.parentAttemptId,
      dispatch_state: dispatchState,
      reason: bounded(input.reason),
      key_alias: trace.keyAlias,
      team_alias: trace.teamAlias,
      provider: attempt.provider,
      model: attempt.model,
      account: attempt.account,
      status,
      outcome: typeof status === "number" && status >= 200 && status < 400 ? "success" : "failure",
      error_class: input.error instanceof Error ? bounded(input.error.name) : null,
      latency_ms: typeof input.startedAt === "number" ? Math.max(0, Date.now() - input.startedAt) : null,
      upstream_request_id: upstreamRequestId,
    });
  } catch {
    /* logging is best effort */
  }
}

function classifyByStatus(status: number, attempts: LlmTraceAttempt[]): Termination {
  const dispatched = attempts.filter((a) => a.dispatch_state === "dispatched");
  const lastFailed = [...dispatched].reverse().find((a) => !(typeof a.status === "number" && a.status >= 200 && a.status < 400));
  if (status >= 200 && status < 400)
    return { outcome: "success", termination_reason: "completed", observed_direction: null, error_status_from_upstream: null };
  if (status === 499)
    return { outcome: "cancelled", termination_reason: "client_disconnected", observed_direction: "downstream", error_status_from_upstream: null };
  if (attempts.length === 0)
    return { outcome: "failure", termination_reason: "rejected_by_gateway", observed_direction: null, error_status_from_upstream: null };
  if (dispatched.length === 0)
    return { outcome: "failure", termination_reason: "no_available_account", observed_direction: null, error_status_from_upstream: null };
  if (lastFailed)
    return { outcome: "failure", termination_reason: "upstream_http_error", observed_direction: "upstream", error_status_from_upstream: lastFailed.status };
  return { outcome: "failure", termination_reason: "unknown", observed_direction: null, error_status_from_upstream: null };
}

function emitSummary(trace: LlmTrace, httpStatus: number | null, stream: boolean, termination: Termination): void {
  const attempts = trace.attempts;
  const dispatched = attempts.filter((a) => a.dispatch_state === "dispatched");
  const last = dispatched[dispatched.length - 1] || attempts[attempts.length - 1] || null;
  emit({
    event: "llm_gateway.request_summary",
    router: "omniroute",
    schema_version: 2,
    correlation_id: trace.correlationId,
    parent_attempt_id: trace.parentAttemptId,
    key_alias: trace.keyAlias,
    team_alias: trace.teamAlias,
    endpoint: trace.route,
    stream,
    http_status: httpStatus,
    handler_status: trace.handlerStatus,
    ...termination,
    attempt_count: dispatched.length,
    skipped_count: attempts.length - dispatched.length,
    final_provider: last?.provider ?? null,
    final_model: last?.model ?? null,
    final_account: last?.account ?? null,
    final_attempt_id: last?.attempt_id ?? null,
    upstream_request_id: last?.upstream_request_id ?? null,
    attempt_ids: attempts.map((a) => a.attempt_id).slice(0, 50),
    total_ms: Math.max(0, Date.now() - trace.startedAt),
  });
}

const CLIENT_DISCONNECTED: Termination = {
  outcome: "cancelled",
  termination_reason: "client_disconnected",
  observed_direction: "downstream",
  error_status_from_upstream: null,
};

function isAbort(signal: AbortSignal | null | undefined, error?: unknown): boolean {
  try {
    if (signal?.aborted) return true;
    return error instanceof Error && error.name === "AbortError";
  } catch {
    return false;
  }
}

function finalizeResponse(trace: LlmTrace, response: Response, signal?: AbortSignal | null): Response {
  try {
    if (!response || typeof response.status !== "number") return response;
    const contentType = response.headers?.get?.("content-type") || "";
    const body = response.body;
    if (!contentType.includes("text/event-stream") || !body || typeof body.getReader !== "function") {
      const status = trace.handlerStatus ?? response.status;
      emitSummary(trace, response.status, false, trace.truncated
        ? { outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream", error_status_from_upstream: null }
        : classifyByStatus(status, trace.attempts));
      return response;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    let sawTerminal = false;
    let errorEvent: string | null = null;
    let done = false;
    const finish = (termination: Termination) => {
      if (done) return;
      done = true;
      emitSummary(trace, response.status, true, termination);
    };
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done: end } = await reader.read();
          if (end) {
            const handlerStatus = trace.handlerStatus ?? response.status;
            // Client bỏ đi: tín hiệu hủy có thể đóng stream bên trong trước khi cancel() của lớp bọc chạy.
            finish(
              isAbort(signal) && !sawTerminal && !errorEvent
                ? CLIENT_DISCONNECTED
                : trace.truncated
                // omniroute tự chèn finish_reason khi vendor không gửi (#7800): stream thực chất bị cắt
                ? { outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream", error_status_from_upstream: null }
                : errorEvent
                  ? { outcome: "failure", termination_reason: /closed before a terminal event/i.test(errorEvent) ? "upstream_truncated" : "upstream_read_error", observed_direction: "upstream", error_status_from_upstream: null }
                  : handlerStatus >= 400
                    ? classifyByStatus(handlerStatus, trace.attempts)
                    : sawTerminal
                      ? { outcome: "success", termination_reason: "completed", observed_direction: null, error_status_from_upstream: null }
                      : { outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream", error_status_from_upstream: null }
            );
            controller.close();
            return;
          }
          if (value && !errorEvent) {
            try {
              tail = (tail + decoder.decode(value, { stream: true })).slice(-4096);
              if (STREAM_TERMINAL.test(tail)) sawTerminal = true;
              const m = tail.match(STREAM_ERROR);
              if (m) errorEvent = m[1] || "error";
            } catch {
              /* chỉ để quan sát */
            }
          }
          controller.enqueue(value);
        } catch (error) {
          finish(
            isAbort(signal, error)
              ? CLIENT_DISCONNECTED
              : { outcome: "failure", termination_reason: "upstream_read_error", observed_direction: "upstream", error_status_from_upstream: null }
          );
          controller.error(error);
        }
      },
      cancel(reason) {
        finish(CLIENT_DISCONNECTED);
        return reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(wrapped, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch {
    return response;
  }
}

/** Bọc route handler: tạo trace từ header của LiteLLM, chạy handler trong trace, ghi dòng tóm tắt. */
export function withLlmTrace<A extends unknown[]>(
  route: string,
  handler: (request: Request, ...rest: A) => Promise<Response> | Response
): (request: Request, ...rest: A) => Promise<Response> {
  return async (request: Request, ...rest: A) => {
    const headers = (request as { headers?: HeaderBag })?.headers;
    const trace: LlmTrace = {
      correlationId: readHeader(headers, "x-correlation-id"),
      parentAttemptId: readHeader(headers, "x-llm-attempt-id"),
      keyAlias: readHeader(headers, "x-llm-key-alias"),
      teamAlias: readHeader(headers, "x-llm-team-alias"),
      route,
      startedAt: Date.now(),
      handlerStatus: null,
      truncated: false,
      attempts: [],
    };
    let response: Response;
    try {
      response = await traceStore().run(trace, () => handler(request, ...rest));
    } catch (error) {
      try {
        emitSummary(trace, 500, false, { outcome: "failure", termination_reason: "unknown", observed_direction: null, error_status_from_upstream: null });
      } catch {
        /* logging is best effort */
      }
      throw error;
    }
    let signal: AbortSignal | null = null;
    try {
      signal = (request as { signal?: AbortSignal })?.signal ?? null;
    } catch {
      signal = null;
    }
    return finalizeResponse(trace, response, signal);
  };
}

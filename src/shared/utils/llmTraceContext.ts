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
  route: string;
  startedAt: number;
  handlerStatus: number | null;
  truncated: boolean;
  attempts: LlmTraceAttempt[];
  /** Lần thử "skipped" đã ghi (provider|model|reason|target): hàm dựng response có thể được gọi nhiều lần. */
  skipKeys?: Set<string>;
  /** Combo sắp dựng câu trả lời CUỐI bằng hàm dựng response: bỏ đúng 1 lần ghi "skipped" kế tiếp. */
  suppressNextBuilderSkip?: boolean;
  /** Đã ghi dòng tóm tắt: lần thử về muộn (executor quá hạn trả về sau, hedge thua) bị bỏ qua. */
  closed?: boolean;
  /** Câu trả lời cuối là "stream rỗng hợp lệ" của combo (HTTP 200, không có nội dung): tóm tắt ghi empty_stream. */
  emptyFinal?: boolean;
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
// Nhận diện kết thúc / lỗi của SSE theo từng DÒNG (neo đầu dòng), không quét chuỗi tùy ý:
// văn bản của model nằm trong JSON (đã escape) nên không bao giờ thành một dòng "data: [DONE]" hay "event: ...".
const SSE_TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "message_stop"]);
const SSE_ERROR_EVENTS = new Set(["error", "response.failed"]);
const SSE_FINISH = /"(?:finish_reason|stop_reason)"\s*:\s*"[A-Za-z_]+"/;
const SSE_TYPE = /"type"\s*:\s*"([A-Za-z_.]+)"/;
const SSE_LINE_HEAD = 4096; // dòng quá dài (nội dung lớn): chỉ giữ đầu + đuôi để phân loại
const SSE_LINE_TAIL = 1024;

function sseErrorMessage(payload: string): string {
  try {
    if (payload.length > 65536) return "error";
    const obj = JSON.parse(payload) as Record<string, any>;
    const err = obj?.error ?? obj?.response?.error;
    const msg = err?.message ?? (typeof err === "string" ? err : null);
    return typeof msg === "string" && msg ? msg.slice(0, 200) : "error";
  } catch {
    return "error";
  }
}

/** Quét SSE theo dòng, giữ phần dòng dở dang giữa các chunk. Đã thấy lỗi thì dừng quét. */
export function createSseOutcomeScanner() {
  let partial = "";
  const state = { sawTerminal: false, errorEvent: null as string | null };
  const onLine = (raw: string) => {
    if (state.errorEvent) return;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("event:")) {
      const name = line.slice(6).trim();
      if (SSE_ERROR_EVENTS.has(name)) state.errorEvent = name;
      else if (SSE_TERMINAL_EVENTS.has(name)) state.sawTerminal = true;
      return;
    }
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      state.sawTerminal = true;
      return;
    }
    if (!payload.startsWith("{")) return;
    if (/^\{\s*"error"\s*:\s*[{"]/.test(payload)) { // "error": null / false không phải sự kiện lỗi
      state.errorEvent = sseErrorMessage(payload);
      return;
    }
    const type = SSE_TYPE.exec(payload.slice(0, 256))?.[1];
    if (type && SSE_ERROR_EVENTS.has(type)) {
      state.errorEvent = sseErrorMessage(payload);
      return;
    }
    if (state.sawTerminal) return;
    if ((type && SSE_TERMINAL_EVENTS.has(type)) || SSE_FINISH.test(payload)) state.sawTerminal = true;
  };
  return {
    state,
    push(text: string) {
      if (state.errorEvent) return;
      const parts = (partial + text).split("\n");
      partial = parts.pop() ?? "";
      if (partial.length > SSE_LINE_HEAD + SSE_LINE_TAIL * 2)
        partial = partial.slice(0, SSE_LINE_HEAD) + partial.slice(-SSE_LINE_TAIL);
      for (const line of parts) onLine(line);
    },
    end() {
      if (partial) onLine(partial);
      partial = "";
    },
  };
}

function traceStore(): AsyncLocalStorage<LlmTrace> {
  return getProcessStore("llmTrace.store", () => new AsyncLocalStorage<LlmTrace>());
}

type DispatchScope = { recorded: boolean };

function dispatchScopeStore(): AsyncLocalStorage<DispatchScope> {
  return getProcessStore("llmTrace.dispatchScope", () => new AsyncLocalStorage<DispatchScope>());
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

/**
 * Response từ undici (proxy transport) không phải Response toàn cục của Node nên `instanceof` trả false.
 * Nhận diện theo hình dạng, cùng tiêu chí với isResponseLike (open-sse/handlers/chatCore/upstreamTimeouts.ts).
 */
function isResponseLike(value: unknown): value is Response {
  if (value instanceof Response) return true;
  if (!value || typeof value !== "object") return false;
  const c = value as { status?: unknown; ok?: unknown; headers?: { get?: unknown } | null; text?: unknown; clone?: unknown };
  return (
    Object.prototype.toString.call(value) === "[object Response]" &&
    typeof c.status === "number" &&
    typeof c.ok === "boolean" &&
    !!c.headers &&
    typeof c.headers.get === "function" &&
    typeof c.text === "function" &&
    typeof c.clone === "function"
  );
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

/** Combo gọi ngay trước khi dựng câu trả lời cuối bằng unavailableResponse / modelCooldownResponse. */
export function markFinalComboResponse(): void {
  const trace = getLlmTrace();
  if (trace) trace.suppressNextBuilderSkip = true;
}

/** Combo trả stream rỗng hợp lệ của target cuối cho client (finalEmptyStream.take()): chỉ ảnh hưởng dòng tóm tắt. */
export function markEmptyFinalStream(): void {
  const trace = getLlmTrace();
  if (trace) trace.emptyFinal = true;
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
  /** Chỉ dùng để phân biệt các lần bỏ qua khác nhau (không ghi ra log). */
  target?: string | null;
}): void {
  try {
    const trace = getLlmTrace();
    // Đánh đổi có chủ ý: sau dòng tóm tắt, lần thử về muộn (executor quá hạn trả về sau, hedge thua chạy tiếp)
    // KHÔNG được ghi router_attempt nữa. Nhờ vậy không có dòng nào thuộc request xuất hiện sau tóm tắt và
    // trace không bị đổi sau khi đã chốt; đổi lại, lần gọi vendor thật của hedge thua sẽ không thấy trong log truy vết
    // (vẫn thấy ở log / usage riêng của omniroute). Tóm tắt phản ánh đúng những gì client đã nhận.
    if (!trace || trace.closed) return;
    const dispatchState = input.dispatchState === "skipped" ? "skipped" : "dispatched";
    if (dispatchState === "skipped") {
      // "skipped" được ghi từ hàm dựng response (unavailableResponse / modelCooldownResponse). Combo cũng dùng các hàm
      // này để dựng câu trả lời CUỐI sau khi đã gọi vendor thật; khi đó combo đặt cờ một lần (markFinalComboResponse)
      // và lần ghi đó không phải lần thử bị bỏ qua. Các lần bỏ qua thật (cooldown giữa chừng) vẫn được ghi.
      // Chỉ bỏ khi request đã có lần gọi thật: combo kết thúc mà chưa gọi target nào (mọi target bị bỏ qua trước khi
      // gọi) thì câu trả lời cuối chính là lần bỏ qua, phải ghi để tóm tắt ra no_available_account.
      if (trace.suppressNextBuilderSkip) {
        trace.suppressNextBuilderSkip = false;
        if (trace.attempts.some((a) => a.dispatch_state === "dispatched")) return;
      }
      // Gộp theo provider/model/lý do khi biết target (thông điệp lỗi có thể khác nhau giữa các lần dựng);
      // chỉ khi không tách được provider/model mới dùng chính thông điệp để phân biệt.
      const key =
        input.provider && input.model
          ? `${input.provider}|${input.model}|${input.reason ?? ""}`
          : `${input.provider ?? ""}|${input.model ?? ""}|${input.reason ?? ""}|${String(input.target ?? "").slice(0, 300)}`;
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
    if (dispatchState === "dispatched") {
      const scope = dispatchScopeStore().getStore();
      if (scope) scope.recorded = true;
    }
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

/**
 * Bọc một lần gọi executor.execute(). Executor dùng HTTP chung (observeProviderHttpSend) tự ghi router_attempt;
 * executor tự gọi HTTP riêng (cursor, kiro, bedrock, web…) thì không. Nếu trong lần gọi này chưa có router_attempt
 * nào được ghi, ghi 1 lần thử từ kết quả / lỗi của executor. Phạm vi theo AsyncLocalStorage riêng cho từng lần gọi,
 * nên các lần gọi song song trong cùng request không lẫn nhau và không đếm trùng. Kết quả / lỗi đi qua nguyên vẹn.
 */
export async function observeExecutorDispatch<T>(
  meta: { provider?: string | null; model?: string | null; connectionId?: string | null },
  execute: () => Promise<T> | T
): Promise<T> {
  if (!getLlmTrace()) return await execute();
  const scope: DispatchScope = { recorded: false };
  const startedAt = Date.now();
  let result: T;
  // invoked: phân biệt lỗi của executor (đi tiếp nguyên vẹn) với lỗi của chính phần truy vết trước khi gọi executor
  let invoked = false;
  try {
    result = await dispatchScopeStore().run(scope, () => {
      invoked = true;
      return execute();
    });
  } catch (error) {
    // Truy vết hỏng trước khi kịp gọi executor: gọi executor y như khi không bọc
    if (!invoked) return await execute();
    if (!scope.recorded) recordProviderAttempt({ ...meta, error, startedAt });
    throw error;
  }
  if (!scope.recorded) {
    try {
      const r = result as unknown as { response?: unknown; status?: unknown } | null;
      const response = isResponseLike(result) ? result : r && isResponseLike(r.response) ? r.response : null;
      recordProviderAttempt({
        ...meta,
        response,
        status: response ? undefined : typeof r?.status === "number" ? r.status : null,
        startedAt,
      });
    } catch {
      /* logging is best effort */
    }
  }
  return result;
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

/** Kết thúc thành công: stream rỗng hợp lệ của combo được ghi riêng để RCA thấy client nhận 200 nhưng không có nội dung. */
function completedTermination(trace: LlmTrace): Termination {
  return {
    outcome: "success",
    termination_reason: trace.emptyFinal ? "empty_stream" : "completed",
    observed_direction: null,
    error_status_from_upstream: null,
  };
}

function emitSummary(trace: LlmTrace, httpStatus: number | null, stream: boolean, termination: Termination): void {
  trace.closed = true;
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

// Status không được có body: không bọc (new Response(body, {status}) sẽ ném lỗi).
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function finalizeResponse(trace: LlmTrace, response: Response, signal?: AbortSignal | null): Response {
  let summarized = false;
  let dead = false; // dựng Response bọc thất bại: lớp bọc bị bỏ, không được đọc body gốc hay ghi tóm tắt
  const summarizeNonStream = () => {
    if (summarized) return;
    summarized = true;
    const status = trace.handlerStatus ?? response.status;
    const ok = status >= 200 && status < 300;
    emitSummary(trace, response.status, false,
      // Client bỏ đi khi đang chờ (vd. LiteLLM hết timeout): lỗi trả về là hệ quả của việc hủy, không phải của upstream.
      !ok && isAbort(signal)
        ? CLIENT_DISCONNECTED
        : trace.truncated
          ? { outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream", error_status_from_upstream: null }
          : classifyByStatus(status, trace.attempts));
  };
  try {
    if (!response || typeof response.status !== "number") return response;
    const contentType = response.headers?.get?.("content-type") || "";
    const body = response.body;
    if (
      !contentType.includes("text/event-stream") ||
      !body ||
      typeof body.getReader !== "function" ||
      NULL_BODY_STATUSES.has(response.status)
    ) {
      summarizeNonStream();
      return response;
    }
    // Chỉ lấy reader khi client bắt đầu đọc: nếu dựng Response mới thất bại, body gốc vẫn chưa bị khóa.
    let lockedReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const getReader = () => (lockedReader ??= body.getReader());
    const decoder = new TextDecoder();
    const scanner = createSseOutcomeScanner();
    let done = false;
    // termination là hàm: phân loại + ghi tóm tắt chạy trong try, lỗi truy vết không bao giờ làm hỏng stream của client
    // hay chặn việc truyền hủy xuống upstream.
    const finish = (termination: () => Termination) => {
      if (done || dead) return;
      done = true;
      try {
        emitSummary(trace, response.status, true, termination());
      } catch {
        /* logging is best effort */
      }
    };
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (dead) return;
        try {
          const { value, done: end } = await getReader().read();
          if (end) {
            try {
              scanner.end();
            } catch {
              /* chỉ để quan sát */
            }
            const { sawTerminal, errorEvent } = scanner.state;
            const handlerStatus = trace.handlerStatus ?? response.status;
            // Client bỏ đi: tín hiệu hủy có thể đóng stream bên trong trước khi cancel() của lớp bọc chạy.
            finish(() =>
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
                      ? completedTermination(trace)
                      : { outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream", error_status_from_upstream: null }
            );
            controller.close();
            return;
          }
          if (value && !scanner.state.errorEvent) {
            try {
              scanner.push(decoder.decode(value, { stream: true }));
            } catch {
              /* chỉ để quan sát */
            }
          }
          controller.enqueue(value);
        } catch (error) {
          finish(() =>
            isAbort(signal, error)
              ? CLIENT_DISCONNECTED
              : { outcome: "failure", termination_reason: "upstream_read_error", observed_direction: "upstream", error_status_from_upstream: null }
          );
          controller.error(error);
        }
      },
      cancel(reason) {
        if (dead) return;
        // Client đóng sau khi stream đã có sự kiện kết thúc hợp lệ (vd. ngay sau [DONE]): request đã hoàn tất.
        const { sawTerminal, errorEvent } = scanner.state;
        const handlerStatus = trace.handlerStatus ?? response.status;
        finish(() =>
          sawTerminal && !errorEvent && !trace.truncated && handlerStatus < 400
            ? completedTermination(trace)
            : CLIENT_DISCONNECTED
        );
        return (lockedReader ? lockedReader.cancel(reason) : body.cancel(reason)).catch(() => {});
      },
    }, { highWaterMark: 0 }); // không kéo trước: chỉ đọc body gốc khi client đọc
    summarized = true; // dòng tóm tắt sẽ do stream ghi khi kết thúc
    return new Response(wrapped, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch {
    // Không dựng được Response bọc: trả nguyên response gốc (body chưa bị đọc). Dòng tóm tắt ghi ngay ở đây theo
    // kiểu không-stream (stream: false, phân loại theo status) — CỐ Ý: không còn lớp bọc để quan sát lúc stream
    // kết thúc, nên chấp nhận mất phân loại theo nội dung SSE để vẫn đảm bảo đúng 1 dòng tóm tắt.
    dead = true;
    try {
      summarized = false;
      summarizeNonStream();
    } catch {
      /* logging is best effort */
    }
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
      route,
      startedAt: Date.now(),
      handlerStatus: null,
      truncated: false,
      attempts: [],
    };
    let response: Response;
    // invoked: lỗi của handler đi tiếp nguyên vẹn; lỗi của phần truy vết trước khi kịp gọi handler thì chạy handler
    // y như khi không bọc (không ném lỗi truy vết ra ngoài).
    let invoked = false;
    try {
      response = await traceStore().run(trace, () => {
        invoked = true;
        return handler(request, ...rest);
      });
    } catch (error) {
      if (!invoked) return handler(request, ...rest);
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

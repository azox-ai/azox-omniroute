import { markEmptyFinalStream } from "@/shared/utils/llmTraceContext";

/** Keep only the latest dispatched attempt's proven clean, empty SSE response. */
export function createFinalEmptyStream() {
  let generation = 0;
  let pending: Response | undefined;

  function discard() {
    generation++;
    const response = pending;
    pending = undefined;
    void response?.body?.cancel().catch(() => {});
    return response !== undefined;
  }

  return {
    beginAttempt() {
      const replaced = discard();
      const current = generation;
      return {
        replaced,
        defer(response: Response) {
          // A hedge can finish after a newer dispatch, or after the combo ended.
          if (current === generation) pending = response;
          else void response.body?.cancel().catch(() => {});
        },
      };
    },
    take() {
      const response = pending;
      pending = undefined;
      if (response) markEmptyFinalStream(); // chỉ log truy vết: câu trả lời cuối là stream rỗng hợp lệ
      return response;
    },
    discard,
  };
}

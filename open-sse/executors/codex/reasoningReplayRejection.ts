import { HTTP_STATUS } from "../../config/constants.ts";
import { errorResponse } from "../../utils/error.ts";
import { readResponseTextWithinCap } from "../../utils/responseBodyCap.ts";
import type { ExecutorLog } from "../base.ts";

export const CODEX_REASONING_REPLAY_ERROR_CODE = "invalid_encrypted_content";

const MAX_MESSAGE_LENGTH = 2_000;
const REPLAY_ERROR_MAX_BYTES = 16 * 1024;
const REPLAY_ERROR_TIMEOUT_MS = 2_000;

const REPLAY_MESSAGE_PATTERN =
  /\bencrypted[ _]content\b.{0,200}\bcould not be (?:verified|decrypted)\b/i;

/** The streaming readiness gate sees the diagnostic message, not the structured code. */
export function matchesReasoningReplayRejectionMessage(text: string): boolean {
  return REPLAY_MESSAGE_PATTERN.test(text);
}

type ReplayRejection = { message: string };

async function inspectReplayRejection(
  response: Response,
  signal?: AbortSignal | null
): Promise<ReplayRejection | null | undefined> {
  if (response.status !== HTTP_STATUS.BAD_REQUEST) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLAY_ERROR_TIMEOUT_MS);
  let text: string;
  try {
    text = await readResponseTextWithinCap(
      response.clone(),
      REPLAY_ERROR_MAX_BYTES,
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    );
  } catch {
    signal?.throwIfAborted();
    return undefined; // Do not ask another recovery to read a body that exceeded the bounds.
  } finally {
    clearTimeout(timer);
  }

  try {
    const parsed = JSON.parse(text) as { error?: Record<string, unknown> } | null;
    const { code, message } = parsed?.error ?? {};
    const diagnostic = typeof message === "string" ? message.slice(0, MAX_MESSAGE_LENGTH) : "";
    return code === CODEX_REASONING_REPLAY_ERROR_CODE ||
      matchesReasoningReplayRejectionMessage(diagnostic)
      ? { message: diagnostic || "Codex rejected a replayed reasoning item" }
      : null;
  } catch {
    return null;
  }
}

export async function readCodexReasoningReplayRejection(
  response: Response
): Promise<ReplayRejection | null> {
  return (await inspectReplayRejection(response)) ?? null;
}

function isReasoningStateItem(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object") return false;
  return (
    (item as Record<string, unknown>).type === "reasoning" ||
    Object.hasOwn(item, "encrypted_content") ||
    Object.hasOwn(item, "reasoning_encrypted_content")
  );
}

/** Drop foreign reasoning state, preserving messages and tool items. */
export function stripUndecryptableReasoning(body: unknown): { body: unknown; removed: number } {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>).input : null;
  if (!Array.isArray(input)) return { body, removed: 0 };
  const removed = input.filter(isReasoningStateItem).length;
  if (removed === 0) return { body, removed };

  const stripped = structuredClone(body) as Record<string, unknown> & { input: unknown[] };
  stripped.input = stripped.input.filter((item) => {
    if (!isReasoningStateItem(item)) return true;
    if (item.type === "reasoning") return false;
    delete item.encrypted_content;
    delete item.reasoning_encrypted_content;
    return true;
  });
  return { body: stripped, removed };
}

/** Reuse the prepared fetch once; return null for ordinary 400s. */
export async function recoverCodexReasoningReplayRejection(
  first: Response,
  body: unknown,
  resend?: (body: unknown) => Promise<Response>,
  log?: ExecutorLog | null,
  signal?: AbortSignal | null
): Promise<{ response: Response; body: unknown } | null> {
  let response = first;
  let rejection = await inspectReplayRejection(response, signal);
  if (rejection === null) return null;
  if (rejection === undefined) return { response, body };

  if (resend) {
    const stripped = stripUndecryptableReasoning(body);
    if (stripped.removed > 0) {
      log?.warn?.(
        "RETRY",
        `CODEX | undecryptable reasoning replay; retrying same account without ${stripped.removed} reasoning state item(s)`
      );
      void response.body?.cancel().catch(() => undefined);
      body = stripped.body;
      response = await resend(body);
      rejection = await inspectReplayRejection(response, signal);
      if (!rejection) return { response, body };
    }
  }

  log?.warn?.("CODEX", "upstream rejected a replayed reasoning item");
  void response.body?.cancel().catch(() => undefined);
  return {
    response: errorResponse(HTTP_STATUS.BAD_REQUEST, rejection.message, {
      type: "invalid_request_error",
      code: CODEX_REASONING_REPLAY_ERROR_CODE,
    }),
    body,
  };
}

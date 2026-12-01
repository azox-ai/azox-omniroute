// Heuristic token estimation constants
const CHARS_PER_TOKEN_SCHEMA = 6; // ~6 chars/token for JSON schemas (more verbose per token)

/**
 * Code points that count as one token each (CJK ideographs, kana, CJK
 * punctuation and the CJK compatibility/fullwidth blocks).
 */
function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x3000 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f)
  );
}

/** ASCII word characters — JavaScript's `\w` without the `u` flag. */
function isWordCodeUnit(unit: number): boolean {
  return (
    (unit >= 0x30 && unit <= 0x39) || // 0-9
    (unit >= 0x41 && unit <= 0x5a) || // A-Z
    (unit >= 0x61 && unit <= 0x7a) || // a-z
    unit === 0x5f // _
  );
}

function isLowerLatin(unit: number): boolean {
  return unit >= 0x61 && unit <= 0x7a;
}

function isUpperLatin(unit: number): boolean {
  return unit >= 0x41 && unit <= 0x5a;
}

/** JavaScript's `\s` whitespace set (U+3000 is handled as CJK above). */
function isWhitespaceCodeUnit(unit: number): boolean {
  return (
    (unit >= 0x09 && unit <= 0x0d) ||
    unit === 0x20 ||
    unit === 0xa0 ||
    unit === 0x1680 ||
    (unit >= 0x2000 && unit <= 0x200a) ||
    unit === 0x2028 ||
    unit === 0x2029 ||
    unit === 0x202f ||
    unit === 0x205f ||
    unit === 0x3000 ||
    unit === 0xfeff
  );
}

/**
 * Improved token estimation heuristic (no dependency).
 * Counts CJK ideographs one-for-one, then splits the remaining text on token
 * boundaries (whitespace, punctuation, camelCase transitions) and applies a
 * sub-word correction factor. Better accuracy for:
 * - English text (~4 chars/token)
 * - CJK text (~1 char/token for ideographs)
 * - Code (~3.5 chars/token, more punctuation-heavy)
 *
 * Single linear pass over the string. The previous implementation split the
 * whole payload into one array element per word/punctuation mark and filtered
 * it again; on a multi-hundred-KB request body (large context + tool schemas)
 * that allocated hundreds of thousands of strings per call, and the passthrough
 * SSE loop calls the usage estimator for every upstream frame — which pinned the
 * event loop for tens of seconds per stream (healthz stalls, #stall-investigation).
 *
 * @param {string} text - Text to estimate tokens for
 * @returns {number} Estimated token count
 */
function estimateTokenCount(text: unknown) {
  if (!text || typeof text !== "string") return 0;

  let cjkCount = 0;
  let boundaryTokens = 0;
  let inWord = false;
  let previousWasLower = false;

  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);

    // Astral code points (surrogate pair): kept in the non-CJK text by the
    // original replace() and split into two punctuation tokens by the
    // non-`u` regex — preserve that count.
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const codePoint = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        if (isCjkCodePoint(codePoint)) cjkCount += 1;
        boundaryTokens += 2;
        inWord = false;
        previousWasLower = false;
        i += 1;
        continue;
      }
    }

    if (isCjkCodePoint(unit)) {
      cjkCount += 1;
      inWord = false;
      previousWasLower = false;
      continue;
    }

    if (isWordCodeUnit(unit)) {
      if (!inWord) {
        boundaryTokens += 1;
        inWord = true;
      } else if (previousWasLower && isUpperLatin(unit)) {
        // camelCase transition splits the word into two sub-word pieces.
        boundaryTokens += 1;
      }
      previousWasLower = isLowerLatin(unit);
      continue;
    }

    if (isWhitespaceCodeUnit(unit)) {
      inWord = false;
      previousWasLower = false;
      continue;
    }

    // Punctuation / symbols are one token each.
    inWord = false;
    previousWasLower = false;
    boundaryTokens += 1;
  }

  // Apply sub-word correction: BPE tokenizers often split long words
  // into sub-word pieces, so raw token count underestimates slightly
  const estimatedNonCJK = Math.ceil(boundaryTokens * 1.3);

  return cjkCount + estimatedNonCJK;
}

// KEA-9197: chat-style requests are estimated from the prompt content, not the serialized
// envelope. Overheads follow the OpenAI cookbook ("How to count tokens with tiktoken"): each
// message costs a few framing tokens for its role and delimiters, and every reply is primed
// with a few more. A system prompt or instructions field counts as one more message.
const TOKENS_PER_MESSAGE = 4;
const TOKENS_REPLY_PRIMING = 3;
// Image, audio and file parts are not text: their base64 payload says nothing about the token
// cost. Same flat per-part figure as IMAGE_TOKEN_ESTIMATE in services/contextManager.ts.
const NON_TEXT_PART_TOKENS = 1200;
const NON_TEXT_PART_TYPES = new Set([
  "image",
  "image_url",
  "input_image",
  "audio",
  "input_audio",
  "file",
  "input_file",
  "document",
]);
const NON_TEXT_PART_KEYS = ["image_url", "input_audio", "inlineData", "fileData", "source"];

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Strings are counted as text; any other JSON value (tool arguments, inputs) as its JSON. */
function estimateJsonOrText(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return estimateTokenCount(value);
  return estimateTokenCount(JSON.stringify(value));
}

function isNonTextPart(part: JsonRecord): boolean {
  if (typeof part.type === "string" && NON_TEXT_PART_TYPES.has(part.type)) return true;
  return NON_TEXT_PART_KEYS.some((key) => part[key] !== undefined);
}

/** Tool calls/results inside a content part (Claude tool_use/tool_result, Gemini functionCall). */
function estimateToolPart(part: JsonRecord): number | null {
  if (part.type === "tool_use" || part.type === "server_tool_use") {
    return estimateJsonOrText(part.name) + estimateJsonOrText(part.input);
  }
  if (part.type === "tool_result") return estimateContent(part.content);
  const call = part.functionCall ?? part.functionResponse;
  if (isRecord(call)) {
    return estimateJsonOrText(call.name) + estimateJsonOrText(call.args ?? call.response);
  }
  return null;
}

function estimatePart(part: unknown): number {
  if (typeof part === "string") return estimateTokenCount(part);
  if (!isRecord(part)) return 0;
  if (typeof part.text === "string") return estimateTokenCount(part.text);
  if (typeof part.thinking === "string") return estimateTokenCount(part.thinking);
  const toolTokens = estimateToolPart(part);
  if (toolTokens !== null) return toolTokens;
  if (isNonTextPart(part)) return NON_TEXT_PART_TOKENS;
  // Unknown part shape: keep the previous whole-JSON estimate rather than dropping it.
  return estimateJsonOrText(part);
}

/** A content value: a string, an array of parts, or one part object. */
function estimateContent(content: unknown): number {
  if (Array.isArray(content)) return content.reduce((sum, part) => sum + estimatePart(part), 0);
  return estimatePart(content);
}

function estimateFunctionCall(call: unknown): number {
  if (!isRecord(call)) return 0;
  return estimateJsonOrText(call.name) + estimateJsonOrText(call.arguments);
}

function estimateToolCalls(toolCalls: unknown): number {
  if (!Array.isArray(toolCalls)) return 0;
  return toolCalls.reduce(
    (sum: number, call) => sum + estimateFunctionCall(isRecord(call) ? call.function : null),
    0
  );
}

/** Reasoning summaries carried back in a Responses input array. */
function estimateSummary(summary: unknown): number {
  return Array.isArray(summary) ? estimateContent(summary) : 0;
}

// Fields of a chat message (OpenAI/Claude), a Responses input item or a Gemini content entry
// that carry prompt text. An item with none of them is estimated from its JSON.
const MESSAGE_FIELD_ESTIMATORS: Array<[string, (value: unknown) => number]> = [
  ["content", estimateContent],
  ["parts", estimateContent],
  ["name", estimateJsonOrText],
  ["tool_calls", estimateToolCalls],
  ["function_call", estimateFunctionCall],
  ["arguments", estimateJsonOrText],
  ["output", estimateContent],
  ["input", estimateJsonOrText],
  ["summary", estimateSummary],
  ["text", estimateJsonOrText],
];

function estimateMessage(message: unknown): number {
  if (typeof message === "string") return TOKENS_PER_MESSAGE + estimateTokenCount(message);
  if (!isRecord(message)) return 0;
  let tokens = 0;
  let recognized = false;
  for (const [field, estimate] of MESSAGE_FIELD_ESTIMATORS) {
    if (message[field] === undefined) continue;
    recognized = true;
    tokens += estimate(message[field]);
  }
  if (!recognized) tokens = estimateJsonOrText(message);
  return TOKENS_PER_MESSAGE + tokens;
}

function estimateMessageList(messages: unknown): number {
  if (typeof messages === "string") return estimateMessage(messages);
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((sum: number, message) => sum + estimateMessage(message), 0);
}

/** system (string or blocks), instructions, systemInstruction ({ parts } or a string). */
function estimateSystemPrompt(value: unknown): number {
  const content = isRecord(value) && value.parts !== undefined ? value.parts : value;
  return TOKENS_PER_MESSAGE + estimateContent(content);
}

const PROMPT_FIELD_ESTIMATORS: Array<[string, (value: unknown) => number]> = [
  ["system", estimateSystemPrompt],
  ["instructions", estimateSystemPrompt],
  ["systemInstruction", estimateSystemPrompt],
  ["system_instruction", estimateSystemPrompt],
  ["messages", estimateMessageList],
  ["input", estimateMessageList],
  ["contents", estimateMessageList],
];

/**
 * Estimate the prompt from its content fields. Returns null when the body has no prompt
 * field this estimator knows, so the caller can fall back to the whole-body estimate.
 */
function estimatePromptContent(record: JsonRecord): number | null {
  let tokens = 0;
  let recognized = false;
  for (const [field, estimate] of PROMPT_FIELD_ESTIMATORS) {
    const value = record[field];
    if (value === undefined || value === null) continue;
    recognized = true;
    tokens += estimate(value);
  }
  return recognized ? tokens + TOKENS_REPLY_PRIMING : null;
}

/** Tool definitions are JSON schemas: verbose, so they use a chars-per-token ratio. */
function estimateToolDefinitions(record: JsonRecord): number {
  let tokens = 0;
  for (const field of ["tools", "functions"]) {
    const value = record[field];
    if (Array.isArray(value)) {
      tokens += Math.ceil(JSON.stringify(value).length / CHARS_PER_TOKEN_SCHEMA);
    }
  }
  return tokens;
}

// #20086: callers outside the stream (cursor executor, finalizeStreamingUsage, estimateUsage)
// re-estimated the whole request body on every call. Memoize per body object; entries go
// away with the body.
const estimatedInputTokensCache = new WeakMap<object, number>();

/**
 * Estimate input tokens from request body.
 * Counts the prompt content (system/instructions, messages, Responses input, Gemini contents,
 * tool calls and results) rather than the serialized envelope (model, stream, max_tokens, ...),
 * so a one-line test send is not metered as ~80 tokens (KEA-9197). Tool definitions are
 * estimated separately as JSON schemas. A body with no known prompt field falls back to
 * estimating its whole JSON, so an unknown format never estimates to 0.
 */
export function estimateInputTokens(body: unknown) {
  if (!body || typeof body !== "object") return 0;
  const cached = estimatedInputTokensCache.get(body);
  if (cached !== undefined) return cached;

  const record = body as JsonRecord;

  try {
    const toolTokens = estimateToolDefinitions(record);
    let messageTokens = estimatePromptContent(record);
    if (messageTokens === null) {
      const { tools, functions, ...bodyWithoutTools } = record;
      messageTokens = estimateTokenCount(JSON.stringify(bodyWithoutTools));
    }

    const result = messageTokens + toolTokens;
    estimatedInputTokensCache.set(body, result);
    return result;
  } catch {
    // Fallback if stringify fails
    estimatedInputTokensCache.set(body, 0);
    return 0;
  }
}

/**
 * Estimate output tokens from content length.
 * Uses improved heuristic when possible, falls back to length-based estimation.
 */
export function estimateOutputTokens(contentLength: number | null | undefined) {
  if (!contentLength || contentLength <= 0) return 0;
  // When we only have a character count, use 4 chars/token with sub-word correction
  return Math.max(1, Math.ceil(contentLength / 3.5));
}

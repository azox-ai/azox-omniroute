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

/**
 * Per-body-object estimate cache. `estimateInputTokens` is called from the
 * streaming usage path for every upstream frame with the SAME parsed request
 * body; serializing and tokenizing that body each time is what stalled the
 * event loop. Request bodies are not mutated while a response streams, so the
 * estimate is cached by object identity and paid once per request.
 * A WeakMap keeps the cache bounded — an entry dies with its request body.
 */
const inputEstimateCache = new WeakMap<object, number>();

/**
 * Estimate input tokens from request body.
 * Separates tool definitions (JSON schemas) from message content
 * for more accurate estimation since JSON schemas are more verbose but
 * compress into fewer tokens than plain text.
 */
export function estimateInputTokens(body: unknown) {
  if (!body || typeof body !== "object") return 0;

  const cached = inputEstimateCache.get(body);
  if (cached !== undefined) return cached;

  const record = body as Record<string, unknown>;
  let estimate = 0;

  try {
    let toolTokens = 0;
    let messageTokens = 0;

    // Separate tool definitions from the rest of the body
    if (record.tools && Array.isArray(record.tools)) {
      const toolStr = JSON.stringify(record.tools);
      toolTokens = Math.ceil(toolStr.length / CHARS_PER_TOKEN_SCHEMA);
      // Estimate messages without tools
      const { tools, ...bodyWithoutTools } = record;
      messageTokens = estimateTokenCount(JSON.stringify(bodyWithoutTools));
    } else {
      messageTokens = estimateTokenCount(JSON.stringify(record));
    }

    estimate = messageTokens + toolTokens;
  } catch {
    // Fallback if stringify fails
    estimate = 0;
  }

  inputEstimateCache.set(body, estimate);
  return estimate;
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

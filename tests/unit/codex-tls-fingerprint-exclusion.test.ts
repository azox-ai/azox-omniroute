import test from "node:test";
import assert from "node:assert/strict";

import { tlsFingerprintProviderAllowed } from "../../open-sse/utils/tlsFingerprintExclusions.ts";

// Codex traffic from this gateway identifies itself as the Codex CLI (originator
// codex_cli_rs, Codex user-agent). Chrome TLS impersonation sends a browser
// fingerprint with those CLI headers. Groq is already excluded the same way
// because a spoofed browser fingerprint is rejected upstream. Codex must stay on
// the plain dispatcher even when TLS_FINGERPRINT_PROVIDERS lists it or the
// legacy direct-only default would impersonate every direct Codex call.

const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";

test("Codex direct traffic never uses Chrome TLS impersonation", () => {
  const previous = process.env.TLS_FINGERPRINT_PROVIDERS;
  delete process.env.TLS_FINGERPRINT_PROVIDERS;
  try {
    assert.equal(tlsFingerprintProviderAllowed("codex", false, CODEX_URL), false);
    assert.equal(tlsFingerprintProviderAllowed("cx", false, CODEX_URL), false);
  } finally {
    if (previous === undefined) delete process.env.TLS_FINGERPRINT_PROVIDERS;
    else process.env.TLS_FINGERPRINT_PROVIDERS = previous;
  }
});

test("an explicit TLS allowlist cannot re-enable Chrome impersonation for Codex", () => {
  const previous = process.env.TLS_FINGERPRINT_PROVIDERS;
  process.env.TLS_FINGERPRINT_PROVIDERS = "codex,cx,openai";
  try {
    assert.equal(tlsFingerprintProviderAllowed("codex", false, CODEX_URL), false);
    assert.equal(tlsFingerprintProviderAllowed("cx", true, CODEX_URL), false);
    assert.equal(
      tlsFingerprintProviderAllowed("codex", false, "https://chatgpt.com/backend-api/codex"),
      false
    );
  } finally {
    if (previous === undefined) delete process.env.TLS_FINGERPRINT_PROVIDERS;
    else process.env.TLS_FINGERPRINT_PROVIDERS = previous;
  }
});

test("the Codex exclusion does not change TLS eligibility for other providers", () => {
  const previous = process.env.TLS_FINGERPRINT_PROVIDERS;
  delete process.env.TLS_FINGERPRINT_PROVIDERS;
  try {
    assert.equal(tlsFingerprintProviderAllowed("openai", false), true);
    assert.equal(tlsFingerprintProviderAllowed("openai", true), false);
    assert.equal(
      tlsFingerprintProviderAllowed("groq", false, "https://api.groq.com/openai/v1"),
      false
    );
  } finally {
    if (previous === undefined) delete process.env.TLS_FINGERPRINT_PROVIDERS;
    else process.env.TLS_FINGERPRINT_PROVIDERS = previous;
  }
});

# AZOX customizations

## Portal-managed OAuth credentials — upgrade critical

> **Do not drop or weaken this contract during an upstream upgrade.** Review the
> implementation and regression tests explicitly on every upstream merge,
> rebase, reset, authentication refactor or credential-health change.

LLM Portal is the sole owner of rotating Codex and Claude OAuth refresh tokens.
OmniRoute must receive only the current access token, expiry, monotonic token
version and safe identity metadata. Sharing the rotating refresh token with
multiple routers would let one process invalidate the others.

Portal-managed connections are identified by a nonempty string in
`providerSpecificData.portalExternalId`. The following behavior is mandatory:

- Never locally refresh a Portal-managed row.
- Never classify its intentionally absent refresh token as `no_refresh_token`,
  `expired` or a re-auth requirement.
- Never increment expired retries or deactivate it from the credential health
  sweep, a manual connection test or a reactive refresh. Recovery authority
  belongs to the next Portal push.
- Clear stale error, retry and terminal health fields on every Portal push, so
  rows poisoned by an older release heal automatically.
- Preserve normal local refresh behavior for direct-login OAuth rows that do
  not have `portalExternalId`.
- Never accept or persist the Portal refresh token.

### Status in this upgrade

| Area                                                                                  | Status | Files                                                                                                         |
| ------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------- |
| Marker and recovery helper (D1)                                                       | Ported | `src/lib/providers/portalManagedConnection.ts`                                                                |
| Health sweep guard (D1)                                                               | Ported | `src/lib/tokenHealthCheck.ts`                                                                                 |
| Reactive refresh and manual test guards (D1)                                          | Ported | `open-sse/services/tokenRefresh.ts`, `src/app/api/providers/[id]/test/route.ts`                               |
| Large terminal SSE event fix, F4 (D1)                                                 | Ported | `open-sse/utils/earlyStreamKeepalive.ts`                                                                      |
| Internal Portal route, DB upsert, management-auth carve-out, `PORTAL_SYNC_TOKEN` (D2) | Ported | `src/app/api/internal/portal/connections/[externalId]/route.ts`, `src/proxy.ts`, `src/lib/auth/portalSync.ts` |

`PUT` calls `buildPortalRecoveryUpdate()` to heal stale error and retry state.
The route rejects refresh tokens on the raw body, clears legacy stored refresh tokens,
and resets the connection-scoped runtime refresh breaker after a successful push.

### Skip contract for Portal rows

- A Portal row's connection test returns `skipped: true` with diagnosis code
  `portal_managed` and writes nothing. `src/lib/credentialHealth/scheduler.ts`
  honors `skipped` by not caching an `error`, so these skips do not cause
  `checkCredentialGate` to block a Portal row. Pre-existing cached errors are
  not cleared by a skip. Returning plain `valid: false` would make the scheduler
  cache `error` and the combo gate skip the row.
- `getAccessToken` answers `NO_REFRESH_NEEDED` for Portal rows. `refreshWithRetry`
  treats that sentinel as nothing attempted, so repeated 401s on Portal rows do
  not trip the provider-scoped refresh breaker for direct-login rows.
- `CodexExecutor.refreshCredentials` returns that sentinel before checking for a
  missing refresh token, including the Portal contract's `refreshToken: null`.
  Fixtures exercise the real executor through `refreshWithRetry` seven times,
  check no fetch/persist or row mutation, and contrast direct-login failure and
  successful refresh. Run these fixtures and the route tests before rollout.
- Known gap: `open-sse/executors/antigravity.ts` `refreshCredentials` calls the
  refresh endpoint without `getAccessToken` and has no Portal guard. The
  Portal contract provisions only `claude` and `codex` rows, and Portal rows
  carry no refresh token (that executor returns early), so D1 leaves it
  unchanged. Revisit if Portal ever manages Antigravity rows.

### Nested state checklist

`expiredRetry` and `refreshCircuit` live inside `providerSpecificData`, not in
top-level columns. Any recovery write must replace the whole
`providerSpecificData` with `buildPortalRecoveryUpdate(...).providerSpecificData`
(both keys removed) in addition to clearing top-level error fields. The
per-connection runtime refresh breaker is reset with `resetPortalRefreshCircuit`.
Re-check this list whenever upstream changes expired-retry, refresh-backoff or
circuit-breaker storage.

### SSE terminal events (F4)

`earlyStreamKeepalive` decides on the slow path whether a Responses stream sent
`response.completed`, `response.failed` or `response.incomplete`. An event over
65,536 characters before its blank-line terminator is classified from its
retained header (`event:` line or leading `data: {"type"`) before the buffer is
truncated, so a large terminal event no longer gets a false `response.failed`
with `stream_disconnected`. The buffer limit is unchanged.

### Required regression coverage

- `tests/unit/portal-managed-connection-health.test.ts`
- `tests/unit/earlyStreamKeepalive-terminal.test.ts`
- `tests/unit/token-health-no-refresh-token-expired-5326.test.ts`

Also run `tests/unit/portal-sync-route.test.ts`, `tests/unit/portal-sync-metadata.test.ts`,
and the existing direct-login refresh tests before rollout.

### Upstream upgrade checklist

1. Confirm `portalExternalId` remains the marker through schema and
   serialization changes.
2. Confirm the sweep, reactive refresh and manual test paths still return before
   any refresh endpoint call for Portal rows.
3. Confirm nested `expiredRetry` and `refreshCircuit` are cleared on recovery.
4. Confirm direct-login OAuth refresh tests remain unchanged and passing.
5. Confirm a large terminal Responses event produces no extra `response.failed`.
6. Before rollout, smoke one Codex and one Claude request through the gateway.

### Rebase log

#### v3.8.54 (`1c880c5c95`)

Nine files conflicted when the overlay was replayed. Resolution policy: take
upstream where v3.8.54 already fixed the same defect, otherwise keep both
sides.

Adopted from upstream (the azox variant is gone):

- `open-sse/handlers/chatCore/providerExecutionPipeline.ts` — the 401/403
  refresh block is now upstream's `tryAuthenticationRefresh` helper. The
  portal skip still fires because the helper calls
  `shouldSkipCredentialRefresh(provider, response, credentials)`.
- `src/lib/apiBridgeServer.ts` — upstream destroys the client on an upstream
  error instead of only piping.
- `open-sse/utils/earlyStreamKeepalive.ts` — upstream's boundary-aware error
  framing (#18773) for chat and Anthropic streams: a read failure that lands
  on a finished SSE event emits one error frame and closes cleanly instead of
  rejecting the transport.

Kept from azox:

- `open-sse/utils/earlyStreamKeepalive.ts` — the Responses terminal contract
  (F4). A Responses stream still ends on a parseable `event: response.failed`
  terminal, including after a mid-frame read failure, and a large terminal
  event is classified from its retained header before truncation.
- `src/sse/services/tokenRefresh.ts` — the portal early return moved inside
  `checkAndRefreshTokenInner`, so it still runs under the upstream codex
  connection fence and covers every caller of `checkAndRefreshToken`.
- `src/lib/db/providers.ts` — both sides' imports are used by the merged code
  path.

#### v3.8.54 core overlay (`feat/v3.8.54-azox-core`)

Principal decision (2026-11-18): rebuild the overlay on the upstream tag
`v3.8.54` keeping only these contracts:

1. Portal-managed OAuth (D1).
2. Portal push API (D2).
3. F4 large terminal SSE event.
4. Codex `web_search_preview` canonicalization (`open-sse/executors/codex/tools.ts`).
5. Responses web-search fallback server-owned tool loop.

Dropped and restored to upstream behavior: 9Router trace header forwarding in
`open-sse/executors/default.ts`, `AFFINITY_TRACE` headers and log
(`src/sse/handlers/chat.ts`, `chatHelpers.ts`), the API-bridge `Connection`
header removal, the namespaced reasoning-id drop in
`responsesInputSanitizer.ts`, the azox Docker low-memory profile and
`scripts/build/docker-image.sh`, traffic-inspector port validation, and
cosmetic/test-only adjustments not owned by contracts 1–5.

6. Display build version (principal request 2026-12-01): the dashboard sidebar
   shows `APP_CONFIG.displayVersion`, inlined from the `OMNIROUTE_DISPLAY_VERSION`
   Docker build arg (`--build-arg OMNIROUTE_DISPLAY_VERSION=3.8.54-azox.N`, the
   git tag without `v`). `package.json` and `APP_CONFIG.version` stay upstream, so
   update checks, outbound client headers and MCP/A2A metadata are unchanged.
   Files: `Dockerfile`, `next.config.mjs`, `src/shared/constants/appConfig.ts`,
   `src/shared/components/Sidebar.tsx`, `tests/unit/azox-display-version.test.ts`.

#### v3.8.55 (`07315b10ac3293c54187b125a8041b097937bd19`)

The overlay carries all six contracts listed above. Key integration points:

| Contract                      | v3.8.55 adaptation                                                                                                                               | Regression coverage                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| D1: Portal-managed OAuth      | Keep upstream Codex PAT refresh handling; Portal-managed OAuth still delegates refresh to Portal.                                                | `portal-managed-connection-health.test.ts`, `token-health-no-refresh-token-expired-5326.test.ts`                           |
| D2: Portal push API           | Keep the upstream headless and quota-panel gates. Only the internal Portal route uses the Portal sync token in place of dashboard authorization. | `portal-sync-route.test.ts`, `portal-sync-metadata.test.ts`                                                                |
| F4: Large terminal SSE events | Carry large terminal-event detection and upstream midstream-failure handling.                                                                    | `earlyStreamKeepalive-terminal.test.ts`, `early-stream-midstream-failure-17292.test.ts`                                    |
| Codex web search              | Carry the `web_search_preview` canonicalization.                                                                                                 | `codex-web-search-compat.test.ts`                                                                                          |
| Responses web-search fallback | Carry the server-owned tool loop and follow-up wire metadata.                                                                                    | `server-owned-tool-loop-gate.test.ts`, `server-owned-tool-loop-wire.test.ts`, `web-search-follow-up-wire-metadata.test.ts` |
| Build version display         | Keep the upstream collapsed-sidebar accessibility label and display the Azox build version without changing protocol version metadata.           | `azox-display-version.test.ts`                                                                                             |

The five v3.8.54-azox.5 runtime fixes below also carry forward. Apply the Azox
session-affinity override after upstream merges stored settings. Retain upstream's
prompt-content accounting (KEA-9197) and per-body cache (#20086), and use the Azox
linear scan for text token estimation. The legacy tokenizer oracle applies to the
whole-body fallback, not to chat bodies with recognized prompt fields.

Before rollout, rehearse the upstream database migrations and restore a pre-upgrade
backup with the prior image. Do not assume an older image can open the upgraded DB.

## Portal traffic endpoint (not released yet)

`GET /api/internal/portal/traffic?from=&to=&step=` gives LLM Portal the requests,
failures and tokens per connection and model from `usage_history`, plus the
connection list. It is guarded by `PORTAL_SYNC_TOKEN` like the connection sync.

- Files: `src/lib/db/portalTraffic.ts`,
  `src/app/api/internal/portal/traffic/route.ts`. No schema change.
- `from` and `to` are Unix seconds, `step` is 60 or 3600, one call covers at most a day.
- Status 499 (the client hung up) counts neither as finished nor as failed.
- Connection columns are read by name, without decrypting anything. A connection
  name containing `@` is returned as `null`. No e-mail, key or credential leaves.
- `cacheWrite` is `null` when a finished request in the bucket did not report cache
  writes (GreenNode never does), so a part never passes for the total.
- `reasoning` is the sum that providers reported, `null` when it is zero: a provider
  that reports none is stored as 0. It is part of `tokensOut` and can be too low.
- The response has the same shape as in `azox-9router`; change both together.

Regression test: `tests/unit/portal-traffic-route.test.ts`.

## v3.8.55-azox.4 — Codex SSE with an empty content-type (2026-12-14)

On 2026-12-14 around 11:00 UTC, route `omnirouter-code--high` (one target,
`cx/gpt-6.2-sol`) returned 502 `Provider returned empty content` after three
attempts on one account. Each attempt was HTTP 200 with 4 output tokens. The
native empty-turn observer recorded `eventCount: 0`, `unparsedFrames: 1` and
no terminal, so the clean-empty-terminal contract (PR #26) could not apply.

Cause: chatgpt.com can answer a streaming request with SSE bytes and an empty
`content-type`. `handleCodexHttpResponse` already peeks that body as SSE
(`assumeSse`, #7536) but forwarded the empty header. The observer then parsed
the whole stream as one JSON document. 9router treats an empty Codex
content-type as SSE (`open-sse/executors/codex.js`).

Fix (`open-sse/executors/codex.ts`): a peeked streaming reply with no
`content-type` is labelled `text/event-stream`. Non-streaming replies and an
explicit `application/json` are unchanged. The PR #26 gate is unchanged: a
malformed or truncated stream still does not become a successful empty 200. A
genuinely empty `response.completed` now reaches the existing final-empty
policy instead of a 502.

Regression coverage: `tests/unit/codex-empty-content-type-sse-observer.test.ts`.

Deployment (2026-12-14): PR #31, merge `2ee96a3d`, tag `v3.8.55-azox.4`. zbs0
runs image `llm-gateway/omniroute:3.8.55-azox.4-2ee96a3d`, built from the tag
archive. The rollout recreated only the `omniroute` service of Compose project
`llm-gateway` at 12:10:01 UTC; it kept the Compose inputs and changed neither
routes nor Codex accounts. Before the switch, the SQLite DB was backed up under
`/srv/llm-gateway/backups/omniroute-pre-azox.4-2ee96a3d-20261214T120141Z`. Both
the `.4` canary and a rollback to `.3` ran offline on copies of that data with
the volume owned by `1000:1000`: both healthy, and `integrity_check` returned
`ok`. Rollback image: `llm-gateway/omniroute:3.8.55-azox.3-6548c7ee`.

Post-deploy check at 12:28:50 UTC (about 19 minutes): container healthy, 0
restarts, not OOM-killed. Every logged request returned 200: 24 Codex, 19
Claude, 1 OpenAI. No log line contained `Provider returned empty content`.
That window does not prove the empty-content-type stream appeared again live;
the regression test covers it.

Before this deploy, between 11:50 and 11:56 UTC, `.3` logged 11 upstream Codex
attempts that returned 400 on one connection (combo `omnirouter-mix--high`). In
10 of the 11 cases, the next client-level Codex request returned 200. The
remaining one was followed by a client 502, `wreq-js response body failed`, a
different error from the empty-content failure fixed here. The logs do not
record the cause of the 400s. No upstream-attempt 400 appeared after the deploy.

## v3.8.55-azox.3 — Codex HTTP recovery parity with 9router (2026-12-14)

Traffic could not switch from azox-9router to OmniRoute for Codex because
OmniRoute surfaced two upstream failures that 9router recovers from: a 400
`invalid_encrypted_content` on replayed reasoning items, and an overload error
delivered inside an HTTP 200 SSE stream. This release ports the 9router
behavior for both (PR #29, tag `v3.8.55-azox.3` = `6548c7ee`):

1. **Reasoning replay rejection: strip and retry once on the same account**
   (`open-sse/executors/codex/reasoningReplayRejection.ts`,
   `open-sse/executors/codex.ts`, `open-sse/executors/base.ts`). Only an HTTP 400
   body is inspected, bounded to 16 KiB and 2 s. When it matches the
   undecryptable-reasoning rejection, the executor clones the input, drops
   `reasoning` items and strips `encrypted_content` /
   `reasoning_encrypted_content`, then resends once using the exact prepared
   request (same URL, headers and serialized body apart from the stripped
   items). If the retry is rejected again, or the request cannot be replayed,
   the client gets a stable 400 with `code: "invalid_encrypted_content"`. The
   account is not rotated.
2. **SSE overload inside HTTP 200** (`open-sse/executors/codex.ts`
   `peekCodexSseTransientError`, `open-sse/executors/codex/ssePeekFailure.ts`,
   `open-sse/executors/codex/ssePeekProgress.ts`). Before the nonstandard-event
   filter, the raw stream is peeked up to 256 KiB / 16 output-free bootstrap
   frames, and the peeked bytes are preserved for the client. It counts as overload
   when the stream carries `server_is_overloaded`, `service_unavailable_error`,
   "currently overloaded" or the known fake-overload output text.
   - Single-account pool (`availableAccountCount <= 1`, computed in
     `src/sse/services/auth.ts` and passed through
     `open-sse/executors/base/validationDispatch.ts`) with an exact replay: retry
     up to 3 times with an abortable 2000 ms backoff.
   - Otherwise, or after the retries: return a synthetic HTTP 503 with
     `code: "service_unavailable"` and `type: "upstream_response_error"`, so
     combo/account fallback moves on.
   - `model_at_capacity` goes straight to the 503 fallback path without retry.
   - `skipUpstreamRetry` and `nonReplayableRequest` always block the replay.

Upgrade notes: keep the bounded peek ahead of `filterNonstandardCodexSse`, keep
the replay byte-exact, and keep the pool-size guard; retrying on a multi-account
pool hides a fallback that 9router would take.

Deployment: zbs0 ran image `llm-gateway/omniroute:3.8.55-azox.3-6548c7ee` until
`.4` replaced it; that image is kept for rollback. After
traffic moved, Codex requests from LiteLLM (`omnirouter-*` deployments →
`http://omniroute:20129`) returned 200 with no Codex non-2xx in OmniRoute.
The two recovery branches were not triggered live during that window; unit
tests cover them. Rollback keeps the prior image. Before rolling back, rehearse
the DB restore with the data volume owned by `1000:1000`.

Regression coverage: `tests/unit/codex-reasoning-replay-retry.test.ts`,
`tests/unit/codex-sse-overload-9router-parity.test.ts`,
`tests/unit/sse-auth-codex-account-pool.test.ts`.

## v3.8.55-azox.2 — strict inactive Codex pins and terminal safety stops (2026-12-08)

On 2026-12-07, LiteLLM returned HTTP 400 for `cx/gpt-6.2-sol` with the legacy
OpenAI message `This request was blocked by our safety systems. Reason:
Potentially unintended activity.`. The OmniRoute logs place those 400s on a
Codex connection marked inactive. The 9router fork never selects inactive
connections. This contract is opt-in and does two things:

1. **No credentials for inactive Codex pins** (`src/sse/services/auth.ts`).
   When `AZOX_DISABLE_EXPLICIT_INACTIVE_PROBE=1`, a Codex `forcedConnectionId`
   pointing to an inactive row skips the upstream explicit inactive probe. The
   request then takes the existing missing-pin path and fails as ineligible. It
   does not use the inactive credentials and does not reroute to another
   account. Active pins, leases and allowlists do not change. Other providers
   keep the upstream probe.
2. **A safety refusal never rotates accounts** (`markAccountUnavailable`).
   When upstream `PROVIDER_SAFETY_STOPS_TERMINAL` is enabled, a classified
   provider safety refusal returns `{ shouldFallback: false }` before any check
   on account state or the Codex write fence. Before this change, a connection
   already terminal (for example `banned`) took a fallback branch first, so a
   request-scoped refusal could still move to another account. The refusal now
   goes back to the client as-is. Identity, headers and accounts are not
   altered to bypass the block.

Deployment: set `AZOX_DISABLE_EXPLICIT_INACTIVE_PROBE=1` and enable
`PROVIDER_SAFETY_STOPS_TERMINAL`. A DB feature-flag override takes precedence over
the env value, so verify the effective value after rollout. Regression coverage:
`tests/unit/sse-auth-codex-account-pool.test.ts` (`Azox strict Codex mode …`,
`terminal legacy safety refusal …`).

## v3.8.54-azox.5 — event-loop stall fixes (2026-12-02)

Production (server 152) and lab zbs2 both logged repeated multi-second event-loop
stalls: `/healthz` went silent for 11–22 s while the process kept serving. These
five fixes are the deployment fork's response; each one is independent and has
its own regression test.

1. **Per-frame usage estimation stall** (`open-sse/utils/usageEstimation.ts`,
   `tests/unit/usage-estimation-frame-cost.test.ts`). Passthrough streams call
   `sanitizePassthroughUsage` → `getAccountingUsage` for **every** upstream SSE
   frame, and when the provider omits input tokens that path estimates them from
   the whole request body. The estimator serialized and regex-tokenized the
   multi-megabyte body on every call (~40 ms for 1.4 MB), so a ~300-frame stream
   pinned the main thread for 11–22 s (~99% of profiler samples inside
   `estimateInputTokens`). Replaced with a single allocation-free linear pass and
   memoized per request body, so the cost is paid once per request.

2. **Stall counters were invisible** (`src/lib/healthzLag.ts`,
   `tests/unit/event-loop-stall-shared-state.test.ts`). The App Router bundles the
   module more than once (instrumentation vs route handler), so the recorder
   incremented a private copy while `/api/monitoring/health` read another that
   stayed at zero — the endpoint reported `eventLoopStall.count: 0` through real
   stalls. State moved to one `globalThis` object shared by every bundle copy.

3. **Session affinity forced off in this fork** (`src/lib/db/settings.ts`,
   `tests/unit/session-affinity-overlay-disabled.test.ts`). `getSettings()` forces
   `sessionAffinityTtlMs = 0`, `promptCacheAffinityEnabled = false` and
   `disableSessionStickiness = true` after persisted rows merge, so neither a
   stored value nor a dashboard edit can re-enable pinning.
   `OMNIROUTE_ALLOW_SESSION_AFFINITY=1` is the escape hatch used by the upstream
   affinity suites. The old overlay's per-request `AFFINITY_TRACE` log line stays
   removed (upstream never shipped it).

4. **Zero-byte upstream held a fresh socket for 10 min**
   (`open-sse/utils/directResponseStartTimeout.ts`,
   `tests/unit/direct-response-retry-ceiling-180s.test.ts`). The fresh-socket retry
   after a pooled response-start timeout used a flat 600 s ceiling; production
   logged `[STREAM] ... 609208ms | disconnect: cancelled`. Default capped at 180 s
   (the reasoning-readiness TTFB budget); `OMNIROUTE_DIRECT_RESPONSE_RETRY_TIMEOUT_MS`
   still raises/lowers it and the ceiling never undercuts a higher flat floor.

5. **Namespaced reasoning ids rejected upstream**
   (`open-sse/services/responsesInputSanitizer.ts`,
   `tests/unit/responses-input-sanitizer-namespaced-reasoning-id.test.ts`). A Responses hop
   through more than one gateway can return a reasoning item id like
   `rs_<hex>:rs_<uuid>`; a colon is illegal in an item id and upstream rejects the
   whole request. The item is dropped in the shared `sanitizeResponsesInputItems`
   loop (rewriting the id is not a repair: the id is bound to
   `encrypted_content`). Note this re-adds a behavior the v3.8.54 core overlay had
   explicitly dropped — it is a live gateway defect, so it is back on purpose.

Env/docs updated in the same change: `.env.example` and
`docs/reference/ENVIRONMENT.md` document `OMNIROUTE_ALLOW_SESSION_AFFINITY` and the
new 180 s retry default.

## Keepalive id per stream

Slow OpenAI chat streams start with a keepalive chunk, and its id was always
`chatcmpl-keepalive`. A gateway in front takes the first chunk's id as the response id.
LiteLLM also uses it as the primary key of its request log and skips duplicates, so slow
requests after the first one were missing from that log, with their tokens.

- `createOpenAIKeepaliveFrame` (`open-sse/utils/earlyStreamKeepalive.ts`) builds one frame per
  request for `/v1/chat/completions`; the heartbeat in `open-sse/utils/sseHeartbeat.ts` picks one
  id per stream.
- Test: `tests/unit/chat-keepalive-unique-id.test.ts`.
- Drop this change when upstream stops sharing one id between streams.

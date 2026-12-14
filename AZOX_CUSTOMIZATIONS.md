# AZOX customizations

> **Deployment record, not a code merge.** This document records the
> `v3.8.55-azox.4` rollout from `feat/v3.8.55-azox-core`. The Codex fix remains
> on that branch; this update does not bring it into the v3.8.50 `main` base.
> See the [core customization inventory][core-inventory] for the full contracts.

## Deployed releases

| Tag              | Source                   | Status on zbs0 (2026-12-14) |
| ---------------- | ------------------------ | --------------------------- |
| `v3.8.55-azox.4` | PR #31, merge `2ee96a3d` | Running                     |
| `v3.8.55-azox.3` | merge `6548c7ee`         | Rollback image              |

## v3.8.55-azox.4 — Codex SSE with an empty content-type (2026-12-14)

On 2026-12-14 around 11:00 UTC, a Codex request returned HTTP 502
`Provider returned empty content` after three attempts. The empty-turn
observer recorded `eventCount: 0`, `unparsedFrames: 1` and no terminal event.

The regression test reproduces those parser symptoms with an SSE reply whose
`content-type` is empty: `handleCodexHttpResponse` recognizes the body as SSE
but forwards the empty header, so the observer tries to parse the whole stream
as JSON. The incident logs did not retain the original upstream header.

Fix (`open-sse/executors/codex.ts` on the core branch): a peeked streaming reply
with no `content-type` is labelled `text/event-stream`. Non-streaming replies
and an explicit `application/json` are unchanged. A malformed or truncated
stream still does not become a successful empty 200. Regression coverage:
`tests/unit/codex-empty-content-type-sse-observer.test.ts`.

Deployment: image `llm-gateway/omniroute:3.8.55-azox.4-2ee96a3d`, built from the
tag archive. The rollout at 12:10:01 UTC recreated only the `omniroute` service
of Compose project `llm-gateway`; it kept the Compose inputs and changed neither
routes nor Codex accounts. The SQLite DB was backed up first. A `.4` canary and
a rollback to `.3` were rehearsed offline on copies of that data; both were
healthy and `integrity_check` returned `ok`.

Post-deploy check at 12:28:50 UTC (about 19 minutes): container healthy, 0
restarts, not OOM-killed. Every logged request returned 200: 24 Codex, 19
Claude, 1 OpenAI. No log line contained `Provider returned empty content`. That
window does not prove the empty-content-type stream appeared again live; the
regression test covers it.

Before this deploy, between 11:50 and 11:56 UTC, `.3` logged 11 upstream Codex
attempts that returned 400 on one connection. In 10 of the 11 cases, the next
client-level Codex request returned 200. The remaining one was followed by a
client 502, `wreq-js response body failed`, a different error from the one
fixed here. The logs do not record the cause of the 400s. No upstream-attempt
400 appeared in the post-deploy window above.

Full record, including the backup location: [PR #32][pr-32] on the core branch.

[core-inventory]: https://github.com/azox-ai/azox-omniroute/blob/feat/v3.8.55-azox-core/AZOX_CUSTOMIZATIONS.md
[pr-32]: https://github.com/azox-ai/azox-omniroute/pull/32

# Stage 13 — Server Forge & interactive AI

**Статус:** in progress. Stage 13.1 implementation is committed; no public operation endpoint or generation worker is enabled yet.

## 1. Цель и границы

Перенести ручные Forge/Refine/Vision запросы в server-owned execution. Dashboard передаёт только пользовательскую инструкцию и разрешённые параметры. Owner/channel identity, chat history, transcript, stream metadata, memory, provider choice, credentials and policy remain server-authoritative.

Ручной Forge/Refine — явное действие оператора. Оно не запускает autonomous local decision model; сервер вызывает paid generation напрямую только после authorization, context validation and budget gates. Autonomous Twitch participation remains Stage 14 and must retain the separate local-decision → paid-generation pipeline.

Stage 13 does not require a live Twitch broadcast for its recent-chat workflow. Live context and frame capture remain separately gated. No production AI/media flags are changed by this stage.

## 2. Stage 13.1 — Durable operation ledger

**Реализовано в code slice:**

- Migration 0015_ai_operations_foundation.sql adds owner-scoped ai_operations and append-only ai_operation_events.
- Every operation belongs to one owner, one channel and one exact channel session generation. Database foreign keys keep operation/event links in the same owner/channel scope.
- Supported initial operation types are forge.generate and forge.refine. Input is strict and bounded: instruction, recent/live context mode and operation-specific candidate data only. Browser-supplied provider, owner, channel, transcript, screenshot or credentials are rejected by the repository input normalizer.
- Idempotency is enforced by PostgreSQL uniqueness on (owner_id, operation_type, idempotency_key). A matching request hash returns the existing operation; a different payload under the same key is a conflict.
- The repository creates the operation and its initial event in one transaction, returns owner-scoped read models and records queued/running cancellation requests without inventing terminal success.
- The schema reserves fenced claim fields and states queued, running, cancel_requested, succeeded, failed, cancelled, indeterminate. Provider-attempt count is bounded to one; the next worker slice must never automatically retry after the provider request may have started.
- Request/result/event JSON payload sizes, usage fields, error codes, operation types and statuses are constrained in PostgreSQL.

**Это ещё не end-to-end Forge.** Stage 13.1 does not expose a public route, claim jobs, call a paid provider, build chat context, persist generated candidates or send a Twitch message. No provider request is made by this slice.

## 3. Safety requirements carried forward

- Exact Dashboard Origin + HttpOnly owner session for future public routes; derive owner and channel scope server-side.
- API keys remain in the existing encrypted provider repository and never enter operation payloads, events or read models.
- Same Idempotency-Key + same canonical request returns the original job. Reuse with different content returns conflict.
- Cancellation of queued work can be terminal. Cancellation after provider handoff may be billed and must not trigger an automatic retry.
- A lost worker lease after a possible provider side effect becomes indeterminate, not a retry.
- Generated candidates remain operator-reviewed. Selection/edit/send must reuse the existing durable Twitch sender lane; no parallel sender is allowed.
- Vision upload is not included in 13.1. It requires a distinct bounded upload/reference contract and one-shot image handling; never store raw screenshots in operation JSON.
- Import migrations are forward-only and must not be deployed to production before the separate Stage 12 operator reconciliation.

## 4. Remaining Stage 13 slices

1. **Stage 13.2 — Operation API and worker:** POST create, GET owner-scoped status/history, cancel route, Runtime claim/lease worker, event updates, shutdown/fencing and provider-attempt indeterminate semantics.
2. **Stage 13.3 — Server context and Forge:** authoritative recent-chat/persona/memory context, bounded prompt construction, paid generation, strict candidate parsing, token usage persistence and reconnect-safe result reads.
3. **Stage 13.4 — Refine and vision:** refine contract and safe context handling; separate upload reference if approved; one-shot vision request, size limits and cleanup.
4. **Stage 13.5 — Dashboard cutover:** use the operation API, restore jobs after reload, candidate review/edit/manual send, remove provider SDK calls only after parity and regression acceptance.

Synthesis/briefing operations remain deferred until their server-side context/data owners are available.

## 5. Verification checkpoint

Stage 13.1 requires the server unit suite, TypeScript typecheck/build, migration idempotency and PostgreSQL/Redis/Compose integration. The workflow expected migration/table counts have been updated from 14/29 to 15/31.

A green code CI does not mean the real owner-channel UI smoke or production migration is complete. Do not apply migration 0015 to production until the Stage 12 operator reconciliation and deployment review are complete. Stage 11 live-stream smoke remains separately deferred.

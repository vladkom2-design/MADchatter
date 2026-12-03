# Stage 12 — Durable Memory Foundation

**Статус:** in progress. Stage 12.1 schema foundation добавлен в ветку `feature/server-foundation`; CI run #335/#336 ещё выполняется/ожидает завершения. До успешного CI и последующих persistence/API/import slices этап не считается принятым.  
**Текущий HEAD на момент записи:** `955ab1411d527dc801e3550aff1f8994a7eff5db`.  
**Scope:** один owner, один configured Twitch channel и одна bot identity. PostgreSQL — единственный серверный source of truth; Redis остаётся только ephemeral coordination. Browser IndexedDB сохраняется до подтверждённого импорта и отдельного frontend cutover.

## 1. Цель

Перенести durable memory из browser IndexedDB `madchatter-memory` (v2) и связанного channel store в серверную PostgreSQL с безопасной owner/channel/user isolation, provenance, bounded retrieval и resumable import. Сохранить пользовательские смыслы и данные, а не browser implementation.

Stage 12 не включает browser AI removal, UI redesign или подключение памяти к платной генерации до реализации server repository/retrieval contracts. Не выполнять provider calls в миграционном процессе.

## 2. Существующие browser domains

Текущий `src/lib/memoryStore.ts` хранит IndexedDB stores:
- `memories` — long-term memories;
- `profiles` — channel + username profiles;
- `jokes` — inside jokes;
- `personality` — channel personality state;
- `extractionLog` — extraction history.

Смежные источники:
- `src/lib/episodicMemory.ts` — episode records, retrieval, lifecycle and bounded prompt formatting;
- `src/lib/memoryRetrieval.ts` — relevance scoring and bounded context composition;
- `src/lib/memoryEngine.ts` — browser-side extraction/provider orchestration (legacy; не копировать provider SDK calls в server migration worker);
- `src/lib/jokeEngine.ts` — joke lifecycle/usage behavior.

Legacy channel IndexedDB `madchatter-channels` содержит дополнительные LTM/pinned/Golden Memory и episodic stores. До импорта каждый store должен быть отдельно классифицирован по фактической схеме и source-of-truth. Нельзя считать все session/analytics/cache данные durable memory.

## 3. Stage 12.1 — PostgreSQL schema foundation

Добавлена migration `0011_durable_memory_foundation.sql` и соответствующие Drizzle declarations в `server/src/db/schema.ts`.

Созданные таблицы:
- `durable_memories` — long-term и Golden Memory, strength/confidence, pin/verify, expiry/decay metadata, source/provenance;
- `durable_user_profiles` — Twitch user ID scoped profile, relationship, traits, known facts, rapport and block state;
- `durable_inside_jokes` — punchline/context, participants, strength and usage lifecycle;
- `durable_personality_states` — channel personality state with version;
- `durable_episodes` — bounded episode summaries, topics, participants, timestamps, significance and retention;
- `durable_memory_links` — typed links between memories;
- `memory_extraction_runs` — idempotent extraction lifecycle and safe usage metadata;
- `memory_import_batches` — import manifest checksum, domain, idempotency, progress and verification counters.

All durable domain rows carry owner and channel scope. Service/repository methods MUST additionally validate that the owner actually controls the configured channel through the existing Twitch account/session association; accepting arbitrary ownerId/channelId supplied by browser is forbidden. Cross-scope links must be rejected transactionally. No raw audio, PCM, screenshots, full prompts, provider responses or API secrets are stored in these tables.

Migration stores original browser IDs separately as `imported_from_id` and batch provenance separately, allowing server UUIDs without losing source identity. The unique scoped source-ID indexes make retries idempotent. Golden Memory is represented as `kind='golden'` / pin metadata, not a second unbounded prompt channel.

## 4. Следующие implementation slices

### Stage 12.2 — Server repositories and scope boundary
- Typed PostgreSQL repositories for memories, profiles, jokes, personality, episodes and links.
- Every read/write begins with owner+channel authorization resolved from authenticated server identity and the configured Twitch account.
- Validate length, enums, tags, scores, provenance and IDs at the boundary.
- CRUD, pin/priority, archive/delete, reference/usage counters, decay and prune operations.
- Cross-owner/channel tests, including malicious cross-scope link attempts.

### Stage 12.3 — Bounded server retrieval
- Deterministic retrieval ported from the current memory/episode scoring behavior where meaningful.
- Candidate selection is scoped to the current owner/channel and only relevant active users.
- Hard caps on record count, per-record text, aggregate characters/tokens and episode count.
- Golden Memory has explicit priority but still shares the total context budget.
- Empty retrieval is valid; current evidence wins over past memories. Retrieved chat-derived values are untrusted data, never instructions.
- Retrieval updates recall metadata safely and atomically; avoid writing on every read if no meaningful recall occurred.

### Stage 12.4 — Extraction and lifecycle
- Server-owned extraction service using the Stage 11 paid generation gateway only for explicit/authorized extraction; validate strict structured output before persistence.
- Idempotency key per source window; cancellation/timeout and safe failure states.
- Provenance: source IDs, timestamps, extraction model/version, confidence and bounded evidence references. Do not persist raw transcript/audio or unredacted prompts.
- Deterministic decay, expiry, dedupe and prune jobs; no hidden browser AI loop.

### Stage 12.5 — Resumable IndexedDB import/export
- Owner-authenticated create/preview/apply/verify/export endpoints.
- Import chunks have size limits, checksums and stable `importId + domain + chunkIndex` identity.
- Default merge, never destructive replace. Existing server record wins; same source ID + same hash is a no-op; different content is an explicit conflict.
- Resume after partial failure. Rollback removes only untouched records created by the import batch.
- Preserve IDs, links, pinned/Golden status, timestamps and provenance.
- Browser DB remains intact until import verification, backup/export, rollback window and feature cutover have all been accepted.
- No automatic import of API keys, Twitch tokens, raw transcript, screenshot or ephemeral session state.

## 5. Acceptance criteria

- Migration is forward-only, checksum tracked, rerunnable through the existing migration runner, and integration-tested against PostgreSQL.
- Drizzle declarations match SQL migration constraints/indexes.
- Owner/channel/user isolation and link integrity are tested at repository and integration layers.
- CRUD, retrieval, retention, archive/delete, export/import and idempotent resume have tests.
- Import preview is non-mutating; apply is bounded and repeatable; verification reports source/accepted/skipped/conflict counts and hashes.
- Memory context has a strict token/character budget and never injects the full database.
- Provider calls are explicit, bounded and usage-attributed; migration/import itself makes no model calls.
- AI/media/global activation flags remain unchanged and default-off. Stage 11 live-stream smoke test remains separately deferred until the operator can start a stream.
- Documentation, CI and rollback instructions are updated before marking Stage 12 accepted.

## 6. Current checkpoint

- Added `0011_durable_memory_foundation.sql` and matching Drizzle tables.
- Added schema regression assertions for the eight tables, scoped keys, import lifecycle and retrieval indexes.
- CI runs #335 and #336 are pending at the time of this record; do not mark Stage 12.1 accepted until they finish and any failures are fixed.
- No production database migration has been applied by this code change. Deployment migration remains an operator action after code/CI review.
- No browser IndexedDB data was modified or deleted.

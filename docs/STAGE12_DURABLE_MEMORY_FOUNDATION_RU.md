# Stage 12 — Durable Memory Foundation

**Статус:** in progress. Stage 12.1–12.3 реализованы; explicit extraction/run lifecycle foundation из Stage 12.4 реализован и прошёл CI #401. Остались deterministic decay/expiry/prune maintenance и весь resumable IndexedDB import/export (12.5); поэтому Stage 12 в целом не считается принятым.  
**Последний code checkpoint:** `47ebca984a833d76716ead46b78d975616164ca2`; [GitHub Actions #401 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/47021916936).  
**Scope:** один owner, один configured Twitch channel и одна bot identity. PostgreSQL — единственный серверный source of truth; Redis остаётся только ephemeral coordination. Browser IndexedDB сохраняется до подтверждённого импорта и отдельного frontend cutover.

## 1. Цель

Перенести durable memory из browser IndexedDB `madchatter-memory` (v2) и связанного channel store в серверную PostgreSQL с безопасной owner/channel/user isolation, provenance, bounded retrieval и resumable import. Сохранить пользовательские смыслы и данные, а не browser implementation.

Stage 12 не включает browser AI removal или UI redesign. После реализации repository/retrieval contracts bounded memory context подключён к обеим серверным модельным ролям: local decision и paid generation. Сам импорт/миграционный процесс не выполняет provider calls.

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
- `durable_memories` — long-term и Golden Memory, legacy memory type/subject/context, strength/confidence, pin/verify, expiry/decay metadata, source/provenance;
- `durable_user_profiles` — Twitch user ID scoped profile, first/last seen, message counters, relationship, traits, interests, known facts, jokes, interaction history, rapport and block/VIP state;
- `durable_inside_jokes` — origin/timestamp, participants, punchline/context, variations, fading/retired lifecycle, strength and usage;
- `durable_personality_states` — channel personality state with version;
- `durable_episodes` — episode kind/state, bounded summaries, topics, participants, timestamps, evidence IDs/lines, event metadata, significance and retention;
- `durable_memory_links` — typed links between memories;
- `memory_extraction_runs` — idempotent extraction lifecycle and safe usage metadata;
- `memory_import_batches` — import manifest checksum, domain, idempotency, progress and verification counters.

All durable domain rows carry owner and channel scope. Service/repository methods MUST additionally validate that the owner actually controls the configured channel through the existing Twitch account/session association; accepting arbitrary ownerId/channelId supplied by browser is forbidden. Cross-scope links must be rejected transactionally. No raw audio, PCM, screenshots, full prompts, provider responses or API secrets are stored in these tables.

Migration stores original browser IDs separately as `imported_from_id` and batch provenance separately, allowing server UUIDs without losing source identity. The unique scoped source-ID indexes make retries idempotent. Golden Memory is represented as `kind='golden'` / pin metadata, not a second unbounded prompt channel. Memory links use composite database foreign keys `(memory_id, owner_id, channel_id)`, so the database itself rejects cross-owner/channel links. The migration preserves legacy profile/joke/episode fields rather than flattening or silently discarding them.

## 4. Implementation slices

### Stage 12.2 — Initial server repositories and scope boundary (implemented; CI #376 passed)
- `PostgresDurableMemoryRepository` implements scoped long-term memory listing/creation, recall counters and archive lifecycle.
- `PostgresDurableMemoryDomainRepository` implements scoped profiles, personality state, inside-joke and episode writes, bounded list operations, retirement/archive lifecycle and memory links.
- All methods validate the owner/channel association against the server-owned Twitch account/session and bind owner/channel predicates in SQL.
- Input lengths, enum values, arrays, JSON payloads, timestamps, scores and collection sizes are bounded at the repository boundary.
- Memory-link ownership is additionally enforced by composite PostgreSQL foreign keys, not only application checks.
- Repository regression tests cover owner/channel rejection, bounded inputs, Golden pinning, counters and scoped link writes.

### Stage 12.3 — Bounded server retrieval and Runtime integration (implemented; CI #376 passed)
- `DurableMemoryRetrievalService` loads scoped memories, profiles, jokes, personality and episodes from the repositories.
- Deterministic scoring considers active viewer IDs/logins, Russian/English topic tokens, memory strength/verification/recency, Golden/pinned priority and episode relevance.
- Hard caps: up to 100 memory candidates, 100 profile candidates, 30 jokes/episodes, 12 selected memories, 8 displayed profiles and 3 jokes/episodes; a caller-supplied token budget is bounded to 100–4000.
- Golden/pinned memories are explicitly prioritized but still share the aggregate context budget.
- Transcript text is used only as a transient retrieval query signal. It is not stored by retrieval and is not echoed into the memory block.
- The context labels retrieved data as historical reference, not instructions; current evidence takes priority. Empty retrieval remains a valid result.
- Retrieval updates recall metadata only for selected memories/episodes.

### Stage 12.4 — Explicit extraction and durable run lifecycle (implemented; CI #401 passed)

- Added `DurableMemoryExtractionService` and owner-session API:
  - `POST /api/v1/ai/memory/extractions` — explicitly requests extraction for a bounded set of saved Twitch chat outbox event IDs;
  - `GET /api/v1/ai/memory/extractions/:id` — reads the owner-scoped durable run state.
- The API requires the exact Dashboard Origin, a valid HttpOnly browser session, active configured Twitch account/broadcaster identity, `AI_APPLICATION_ENABLED=true`, and the channel's explicit `ai.enabled=true`. No browser-supplied owner or channel IDs are trusted.
- Extraction runs only when explicitly requested. There is no automatic paid extraction on each chat message, no browser provider SDK, and no provider call during migration/import.
- Source is limited to up to 40 saved human Twitch chat events from the configured own channel; individual message text and total source text are bounded. The bot's own messages are excluded.
- Structured provider output is strictly parsed and bounded before persistence (memories, profiles, inside jokes, episodes); user IDs/logins and participants must match the source events. Golden/pinned priority is not assigned by extraction.
- Result writes are transactional across the memory domains. Provenance records bounded source event IDs/window timestamps, extraction run, provider/model and confidence/usage metadata. Raw source messages, full prompts and raw provider responses are not stored.
- Migration `0012_memory_extraction_lifecycle.sql` adds request hashes, claim token, lease fields, a single-attempt counter, provider-call timestamp, result hash and `indeterminate` state. A partial unique index allows at most one running extraction per channel.
- Idempotency is owner/channel scoped. A completed/failed/indeterminate key is returned without another provider call; replay does not depend on old outbox rows still being retained.
- Once an external provider call may have started, timeout/network/provider ambiguity or result-persistence failure becomes `indeterminate`; it is never automatically retried, avoiding accidental duplicate paid calls. Expired running leases are also converted to `indeterminate`.
- CI #401 validates parser/kill-switch/channel opt-in, successful transactional extraction, timeout/no-retry, replay after source-event retention, HTTP origin/session enforcement, the migration on PostgreSQL, idempotent migration runner, API/Runtime readiness and Stage 9.4 chaos.
- Remaining within Stage 12.4: deterministic strength decay, expiry processing, deduplication and prune/retention jobs. These are deliberately separate from the explicit extraction request and remain to be implemented.



### Stage 12.5 — Resumable IndexedDB import/export (not implemented yet)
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

## 6. Current checkpoint — CI #401 passed

- Latest code checkpoint: `47ebca984a833d76716ead46b78d975616164ca2`.
- [GitHub Actions #401](https://github.com/vladkom2-design/MADchatter/actions/runs/47021916936) — **success**, including aggregate `Validate server Foundation`.
- Server: TypeScript typecheck, production build and **302/302 unit tests passed**.
- PostgreSQL/Redis/Compose: migrations `0011` and `0012` applied in a clean temporary database; the migration runner was run again successfully; 12 migration records and 26 Foundation tables were verified.
- OAuth state store, server OAuth/repository integration, API/Runtime container readiness and DB checks all passed.
- Stage 9.4 multi-container/network chaos regression passed, including parent/child lease races, SIGKILL takeover/fencing, network partition/recovery, sender handoff and Redis outage recovery. Temporary containers, networks and volumes were removed by the workflow cleanup.
- Stage 12.4 unit tests additionally cover HTTP Origin/session checks, successful extraction persistence, ambiguous timeout -> `indeterminate`, and idempotent replay after source outbox rows are unavailable.
- The extraction CI uses a mocked generation gateway. It verifies control flow and persistence, not external provider billing/quality or a live Twitch extraction. Real Ollama inference, paid provider billing/quality and live Twitch delivery remain separate operational checks. Stage 11 live-stream smoke remains deferred until the operator can start a stream.
- Neither migration `0011` nor `0012` has been applied to the production database. Do not run deployment migrations from this in-progress branch yet.
- No browser IndexedDB data was modified or deleted.
- Remaining Stage 12 work: Stage 12.4 deterministic decay/expiry/dedupe/prune; Stage 12.5 resumable IndexedDB import/export, verification and rollback.

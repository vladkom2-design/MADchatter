# Stage 12 — Durable Memory Foundation

**Статус:** Stage 12.1–12.4 реализованы; Stage 12.5 import/export foundation, UI и PostgreSQL integration реализованы и прошли server CI #430. Stage 12 в целом остаётся in progress до ручного smoke переноса/экспорта через Dashboard на настроенном Twitch-канале и окончательной сверки результата.  
**Последний проверенный server checkpoint:** `8eeca49c085b65984c5bacefc07dd0b77a2426d9`; [GitHub Actions #430 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/47087124914). Dashboard UI/typecheck/regression/build прошли [CI #429](https://github.com/vladkom2-design/MADchatter/actions/runs/47086579819) на предшествующем клиентском checkpoint.  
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
- Added `DurableMemoryMaintenanceService`, invoked by the server Runtime once after the authorized session starts and every six hours thereafter. The task is tied to the active Runtime session identity/lease, coalesces overlapping local runs, validates the owner/channel/account/generation/lease in PostgreSQL, and acquires a per-owner/channel transaction-scoped advisory lock.
- Maintenance makes no AI/provider/Redis calls. Every run is bounded per domain (default 250 rows), uses row locks with `SKIP LOCKED`, and executes in one PostgreSQL transaction.
- Expired memories are archived when their explicit `expires_at` is reached. Non-pinned/non-Golden memories decay with a deterministic 90-day half-life; very weak memories are archived. Inside jokes decay with a 30-day half-life and transition to `fading` or `retired`.
- Golden and pinned memories are excluded from strength decay and dedup keeper selection favours pinned/verified/stronger/older records. An explicit expiry timestamp still wins over pinning.
- Previous-session `retention='session'` episodes are archived. Memory and joke deduplication uses normalized content/participants, merges tags, confidence/strength, references/usage and timestamps into the keeper, and archives/retires duplicates with provenance linking to the keeper.
- Maintenance does not hard-delete rows (`deletedRows=0`); this slice preserves the historical record for audit and future owner-controlled retention/export. Archive/retire state prevents duplicate/expired content from being treated as active memory.
- Runtime clears the maintenance timer on session shutdown and awaits any in-flight transaction before releasing its session lease. Failures are logged with a safe code and the next scheduled run can retry.
- CI #404 proves the maintenance service with unit tests and a real PostgreSQL integration test seeded with expired/weak/Golden/duplicate memories, duplicate/old jokes and current/previous-session episodes. It also re-runs migration 0011/0012 and passes API/Runtime readiness plus Stage 9.4 multi-container/network chaos regression.



### Stage 12.5 — Resumable IndexedDB import/export (implementation + CI complete; operator smoke pending)

**Server schema and journal**
- Migrations `0013_resumable_memory_import_journal.sql` and `0014_import_batch_record_links.sql` extend the import batch state machine, add durable chunk and operation journals, persist legacy channel notes (LTM, pinned memory metadata and Golden ID), and attach existing imported-record batch IDs to their rollback FK/indexes.
- The migration runner applies all 14 migrations and was executed a second time successfully on clean CI PostgreSQL. The Foundation schema check verifies 29 expected tables.
- Import domains: `memories`, `profiles`, `jokes`, `personality`, `episodes`, `channel_notes`, `links`.

**API and safety**
- Exact Dashboard Origin + HttpOnly browser owner session protect all `/api/v1/memory/imports` and `/api/v1/memory/export/:domain` routes. Owner, channel and Twitch identity are derived server-side; the browser cannot select another owner/channel.
- Endpoints: create/read import; upload an immutable indexed chunk; preview; apply; verify; rollback; paginated per-domain export.
- Chunks are limited to 100 records and 256 KiB by default; each source record has a 32 KiB bound. Canonical JSON SHA-256 checksums cover every chunk and the complete domain payload.
- Stable identity is `importId + domain + chunkIndex`. Replaying an identical chunk is a no-op; reusing its index with different content is a conflict. The client stores only the `importId` and idempotency key in localStorage so it can resume after reload; memory payloads are not stored there.
- Preview verifies the complete chunk sequence, per-chunk and manifest checksums, source IDs and existing destination conflicts. Preview does not mutate durable memory rows.
- Apply processes bounded chunks in individual PostgreSQL transactions and writes an operation journal. Existing server data wins: a matching source ID/hash is skipped, a different payload is reported as a conflict, and no existing record is overwritten.
- Verify re-reads inserted rows and compares destination fingerprints. Rollback only removes records created by that batch if their current fingerprint still matches the post-import value; user-edited rows are preserved and reported as rollback conflicts. Links are rolled back before their referenced memories.
- Import does not call a model/provider. Recursive validation removes/rejects secrets, tokens, transcript fields, screenshots and image URLs before durable persistence.

**Legacy data mapping and browser behavior**
- The client reads one channel from the existing unified IndexedDB export: memories, profiles (including Twitch IDs/VIP flag), inside jokes, personality state, episodic history, LTM, pinned memories, Golden ID and memory links.
- Legacy creation/last-used timestamps, archived state, VIP flags, source IDs and link references are mapped to the server representation. Server export is paginated and rebuilds the unified backup envelope.
- AutoForge activity/analytics events and ephemeral room/session state are not durable-memory domains and remain in the local unified backup; they are not silently imported into PostgreSQL.
- The Streamer Data UI exposes Prepare/Resume Preview, Apply, Verify, Rollback and Export server actions. Apply and rollback are separate explicit actions; a successful upload/preview never triggers apply automatically.
- The browser IndexedDB stores are read-only during this workflow and are never cleared or modified by server import/verification. A separate local export remains available as a backup. No automatic cutover or local data deletion occurs in Stage 12.5.
- Dashboard checks passed CI #429 (typecheck, regression suite and production build). Server and PG/Redis/Compose integration, including the import lifecycle integration test, API/Runtime readiness and Stage 9.4 chaos passed CI #430.
- Operator smoke is still pending: use the Dashboard against the configured live owner/channel, prepare preview, inspect per-domain insert/skip/conflict counts, explicitly apply, verify, then test server export. Confirm the local IndexedDB remains intact before any future cutover.




## 5. Acceptance criteria

- Migration is forward-only, checksum tracked, rerunnable through the existing migration runner, and integration-tested against PostgreSQL.
- Drizzle declarations match SQL migration constraints/indexes.
- Owner/channel/user isolation and link integrity are tested at repository and integration layers.
- CRUD, retrieval, retention, archive/delete, export/import and idempotent resume have tests.
- Import preview is non-mutating; apply is bounded and repeatable; verification reports source/accepted/skipped/conflict counts and hashes.
- Memory context has a strict token/character budget and never injects the full database.
- Provider calls are explicit, bounded and usage-attributed; migration/import itself makes no model calls.
- AI/media/global activation flags remain unchanged and default-off. The deferred live-stream AI/chat/media validation is tracked separately in [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md); it is not part of Stage 12 memory import acceptance.
- Documentation, CI and rollback instructions are updated before marking Stage 12 accepted.

## 6. Current checkpoint — server CI #430 passed

- Latest server code checkpoint: `8eeca49c085b65984c5bacefc07dd0b77a2426d9`.
- [GitHub Actions #430](https://github.com/vladkom2-design/MADchatter/actions/runs/47087124914) — **success**, including aggregate `Validate server Foundation`.
- Server: TypeScript typecheck, production build and **314/314 unit tests passed**.
- PostgreSQL/Redis/Compose: migrations `0001`–`0014` applied on a clean temporary database; the existing migration runner was run a second time successfully. Import integration verifies create/upload/preview/apply/verify/export/rollback and preserves a record edited after import.
- API and Runtime containers reached readiness. Stage 9.4 multi-container/network chaos regression passed; temporary containers, volumes and networks were removed by workflow cleanup.
- [GitHub Actions #429](https://github.com/vladkom2-design/MADchatter/actions/runs/47086579819) passed Dashboard typecheck, regression tests and production build for the Streamer Data transfer UI and client helper.
- The Dashboard test is not a real operator migration. No real owner-channel IndexedDB data was transferred in CI or deleted; the operator smoke/record-count reconciliation remains pending.
- No production database has received migrations `0013` or `0014`. Do not deploy/apply this branch's migrations to the production database until Stage 12 acceptance and deployment review.
- Real Ollama inference, paid provider billing/quality and live Twitch delivery remain separate operational checks under [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md). Stage 12 operator import/export smoke and reconciliation remain independent.
- Remaining Stage 12 work: operator smoke and reconciliation for Stage 12.5, final rollback/cutover decision and any fixes exposed by the real channel data.
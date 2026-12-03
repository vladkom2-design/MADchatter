# Stage 12 — Durable Memory Foundation

**Статус:** in progress. Stage 12.1 schema, Stage 12.2 scoped repositories и Stage 12.3 bounded retrieval + Runtime/model-context integration реализованы и прошли selective CI. Stage 12 не считается принятым: extraction/lifecycle (12.4) и resumable IndexedDB import/export (12.5) ещё впереди.  
**Последний code checkpoint:** `e2b56fa827073cfdbd3b198ac17df3e0226d6110`; [GitHub Actions #382 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/47018660711).  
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

### Stage 12.4 — Extraction and lifecycle (not implemented yet)
- Server-owned extraction service using the Stage 11 paid generation gateway only for explicit/authorized extraction; validate strict structured output before persistence.
- Idempotency key per source window; cancellation/timeout and safe failure states.
- Provenance: source IDs, timestamps, extraction model/version, confidence and bounded evidence references. Do not persist raw transcript/audio or unredacted prompts.
- Deterministic decay, expiry, dedupe and prune jobs; no hidden browser AI loop.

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

## 6. Current checkpoint — CI #376 passed

- Latest code checkpoint: `e2b56fa827073cfdbd3b198ac17df3e0226d6110`.
- [GitHub Actions #382](https://github.com/vladkom2-design/MADchatter/actions/runs/47018660711) — **success**, including the aggregate `Validate server Foundation`.
- Server: TypeScript typecheck, production build and **293/293 unit tests passed**.
- The latest refinement normalizes PostgreSQL `numeric` fields to JavaScript numbers before memory/profile/episode scoring, and skips retrieval when either model gateway is not configured.
- PostgreSQL/Redis/Compose integration: migration `0011` applied in a clean temporary database; the existing migration runner was run again successfully; 11 migration records and 26 Foundation tables were verified.
- Runtime integration: API and Runtime containers reached readiness. The real PostgreSQL consumer integration inserted a scoped memory record, retrieved it, and verified that both the local decision model request and paid generation request received the bounded memory text while neither received the internal `ownerId`.
- Stage 9.4 multi-container/network chaos regression passed; temporary containers, volumes and networks were removed by the workflow cleanup.
- Retrieval remains deterministic and bounded. Transcript is used only as a transient query signal; no raw transcript/audio, screenshots, full prompts or provider secrets are written to memory storage.
- The CI uses mocked decision/generation gateways. It verifies context routing, not real Ollama inference, paid-provider billing/quality or live Twitch delivery. The Stage 11 live-stream smoke test remains separately deferred until the operator can start a stream.
- The migration has **not** been applied to the production database. Do not run deployment migrations from this in-progress branch yet.
- No browser IndexedDB data was modified or deleted.
- Remaining Stage 12 work: Stage 12.4 extraction/decay/expiry/prune lifecycle and Stage 12.5 resumable IndexedDB import/export, verification and rollback.

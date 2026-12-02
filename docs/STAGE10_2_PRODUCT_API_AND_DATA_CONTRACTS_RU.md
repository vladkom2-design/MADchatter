# Stage 10.2 — Product API and Data Contracts

Дата фиксации: **2026-12-02**  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Предыдущий принятый checkpoint: bfe3cd5aa49d8d64cc95734b6c2d09aba60b1fc7 — [CI #46787111004, success](https://github.com/vladkom2-design/MADchatter/actions/runs/46787111004)  
Stage 10.2 contract content: d7f0e9940fe4c2c67df0796a410f14e12f6f8230 — [CI #46789176227, success](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227)  
Статус: **Stage 10.2 принят как documentation/contract deliverable; runtime implementation и migrations не входят в этот этап.**

Связанные документы:
- [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md) — каноническое разделение local decision и paid generation.
- [Stage 10.1 Product AI Entry-Point Inventory](STAGE10_1_PRODUCT_AI_ENTRYPOINT_INVENTORY_RU.md) — текущие browser entry points, stores и legacy routes.
- [Server Product Migration Roadmap](SERVER_PRODUCT_MIGRATION_RU.md) — последовательность Stage 11–19.

---

## 1. Цель и результат Stage 10.2

Stage 10.2 переводит архитектурные требования Stage 10.1 в versioned contracts, на которые смогут опираться Stage 11–18.

На выходе согласованы:
1. identity/scope и правила авторизации;
2. public Dashboard API и private Runtime/service contracts;
3. роли двух моделей и routing rules;
4. durable operation/job lifecycle, idempotency, cancellation и indeterminate semantics;
5. chat/transcript event contracts и server-authoritative context snapshots;
6. PostgreSQL/Redis source-of-truth boundaries и логическая модель хранения;
7. импорт, экспорт, verification, backup и rollback для browser data;
8. route-consumer map legacy root backend и стратегия cutover;
9. privacy, secret handling, usage/cost и retention requirements;
10. feature parity и acceptance boundaries для последующих stages.

**Stage 10.2 не меняет production behavior:** не добавляет endpoints, migrations, workers или UI, не вызывает реальные AI APIs, не включает media/AI flags, не удаляет browser stores и не удаляет legacy root server.ts.

## 2. Scope и базовые архитектурные решения

### 2.1 Identity и ownership

Единая область изоляции MVP:

~~~text
Authenticated app owner
  └── one configured Twitch channel (broadcaster)
        └── one configured Twitch bot identity
              └── one active Runtime session generation
~~~

- Owner устанавливается исключительно из валидной HttpOnly browser session. Клиент не передаёт ownerId, twitchAccountId, bot identity или доверенный broadcasterId как источник полномочий.
- Channel/bot binding извлекается сервером из сохранённой Twitch account/channel/session связи.
- Client route может принимать opaque resource/job ID, но каждый read/write обязан проверять, что ресурс принадлежит аутентифицированному owner.
- Не проектируются bot roster, per-bot profiles, multi-bot orchestration, публичные чужие каналы, Kick или Joystick.
- Database foreign keys, unique constraints и owner-scoped query predicate остаются обязательными; скрытый frontend ID не является границей безопасности.
- Активный Runtime session ID и generation всегда определяются сервером. Клиент может передать expectedSettingsVersion для optimistic concurrency, но не может выбрать generation, сессию или fencing token.

### 2.2 Где исполняются компоненты

| Компонент | Место исполнения | Источник истины |
|---|---|---|
| Twitch EventSub/Helix/chat ingress и sender | Server Runtime | PostgreSQL + Twitch |
| Streamlink/FFmpeg/faster-whisper | Server media-worker | Runtime session/lease; временные данные только в RAM |
| Local decision LLM | Отдельный server-only inference runtime/adapter | Deployment configuration + server orchestration |
| Paid generation model | Server AI Provider Gateway → configured external provider | Owner-scoped provider configuration/secret |
| Context assembly, policies, memory, jobs, retries, audit, budgets | Server | PostgreSQL |
| Redis | Server coordination, short-lived lease/rate/cache state | Не является source of truth |
| Dashboard | Browser UI | Server read models; никакого автономного AI runtime |
| Browser microphone/UI input, если сохранён | Optional client input only | Не является stream source of truth и не запускает browser AI model |

### 2.3 Две модели — два независимых контракта

**Local decision runtime** — небольшая self-hosted модель на сервере. Она получает chat + bounded timestamped stream transcript + bounded server context; решает только, молчать или участвовать. Она не получает screenshot/JPEG, raw audio, платный provider key и не создаёт финальный текст.

**Paid generation provider** — внешний provider, вызываемый только после положительного local decision. Он получает chat + transcript + server persona/memory/context + один актуальный screenshot текущего эфира и генерирует candidate/message.

Обязательные routing rules:

- autonomous AutoForge/Stream Companion event: deterministic gates → local decision → при silence остановка → при allow frame capture → paid generation → final deterministic policy → durable sender;
- отсутствие/ошибка/timeout/invalid output local decision: fail-closed, без paid decision fallback, screenshot или send intent;
- live autonomous generation без vision/frame запрещена по умолчанию. Text-only degraded mode возможен только как отдельный явный operator opt-in, не как автоматический fallback;
- явный ручной Forge/Refine job не требует autonomous decision pass: пользователь уже инициировал действие. Он всё равно выполняется на сервере и проходит auth, validation, budget и output policy;
- generic provider gateway с поддержкой Ollama не становится local decision runtime только из-за того, что endpoint локальный. Decision и generation roles имеют отдельные adapters, health, timeouts, limits и telemetry.

## 3. Общие правила HTTP/API

### 3.1 Versioning

- Новые product contracts публикуются под /api/v1.
- Private межсервисные contracts публикуются отдельно под /internal/v1 и никогда не доступны browser origin.
- Текущие пути /api/auth/*, /auth/twitch/callback, /api/me, /api/chat/* и /api/application/* остаются совместимыми переходными endpoints до соответствующего frontend cutover. Stage 10.2 не переименовывает и не ломает существующие маршруты.
- Breaking change требует новой major version; добавление optional поля не должно менять смысл уже существующего поля. Все JSON request schemas strict: неизвестные поля отклоняются, а не молча игнорируются.
- Каждая versioned request/response, где есть сложный объект, содержит schemaVersion: 1. Версия URL и версия payload выполняют разные задачи: URL — API compatibility; schemaVersion — версия конкретного persisted/event/job contract.

### 3.2 Request IDs и idempotency

Каждый HTTP request имеет X-Request-Id. API принимает корректный caller-supplied ID либо создаёт собственный UUID; значение возвращается в response header и безопасной error envelope.

Для операций, создающих durable side effect или job, обязателен заголовок Idempotency-Key (UUID или 16–128 символов из [A-Za-z0-9._:-]):
- область уникальности: owner + route/operation kind + idempotency key;
- тот же key + тот же canonical request hash возвращает исходную operation/job, не создавая новую;
- тот же key + другое содержимое возвращает 409 idempotency_conflict;
- idempotency record хранится дольше максимального operation result-retention window;
- уникальность также обеспечивается на уровне Postgres, а не только в Redis или HTTP process memory.

Для внутренних event-driven evaluations idempotency key детерминированно связан с opportunityId/outbox event ID, channel session и generation.

### 3.3 Response и error envelope

Успешные synchronous read/write endpoints возвращают JSON data и requestId. Создание длительной операции возвращает 202 Accepted, operationId, status и Location на resource status endpoint.

Единый error shape:

~~~json
{
  "error": {
    "code": "invalid_request",
    "message": "Request contains unsupported fields.",
    "requestId": "uuid",
    "retryable": false
  }
}
~~~

- message — безопасное сообщение для UI, не raw provider response, stack trace, prompt или database error.
- retryable не является указанием автоматически повторять платный provider request: это только transport/operation metadata, а retry semantics определяются job state.
- Для rate limit используется HTTP 429 + Retry-After.
- Для optimistic concurrency/idempotency conflict — HTTP 409.
- Для unauthenticated/forbidden — 401/403; owner-scoped resource с отсутствующим или чужим ID не должен раскрывать факт существования чужой записи.
- Все response с credentials/config/jobs/owner data имеют Cache-Control: no-store.

### 3.4 Session, cookie и CSRF

Используется текущая opaque HttpOnly session cookie: Secure в production, SameSite=Lax, Path=/, без Domain, сырой session secret не попадает в JSON/localStorage. Mutating Dashboard requests требуют точный допустимый Origin; это правило сохраняется для всех новых endpoints. CORS не заменяет authorization.

## 4. Public Dashboard API — целевой каталог

Ниже — contracts для будущей реализации. Они не утверждают, что endpoints уже существуют.

| Method + path | Назначение | Основной контракт |
|---|---|---|
| GET /api/v1/channel | Read model одной configured channel/bot/session | Возвращает безопасный channel binding, bot identity metadata, session/runtime status и capability flags |
| GET /api/v1/channel/settings | Read channel settings | Persona, participation, media opt-in, AI enablement, settingsVersion |
| PATCH /api/v1/channel/settings | Partial update | Strict allowlist, optimistic concurrency через If-Match/settingsVersion |
| GET /api/v1/ai/generation-provider | Read paid-generation configuration | Provider/model/capabilities/configured/health metadata; никогда не key |
| PUT /api/v1/ai/generation-provider | Configure/rotate paid-generation credential | Secret принимается однократно, шифруется server-side и никогда не возвращается |
| DELETE /api/v1/ai/generation-provider | Remove paid provider config | Owner-scoped, audited; pending jobs retain safe terminal/indeterminate semantics |
| GET /api/v1/ai/decision-runtime | Local decision runtime read model | Server-local model version, readiness, queue/latency/limits; никаких произвольных endpoint URL из browser |
| GET /api/v1/operations/{operationId} | Read durable job/operation | Status, safe result summary, error code, timestamps, role telemetry |
| POST /api/v1/operations | Create explicit manual operation | operationType, validated parameters, Idempotency-Key; server builds authoritative context |
| POST /api/v1/operations/{operationId}/cancel | Cancel operation | Idempotent cancellation request |
| GET /api/v1/memory; POST/PATCH/DELETE /api/v1/memory/* | Memory CRUD/retrieval | Stage 12 contract; owner/channel/user scope, versioned records |
| GET/POST/PATCH/DELETE /api/v1/rules/* | Rules and sequences | Stage 15 contract; all execution server-side |
| POST /api/v1/chat/messages | Manual send | One existing durable Twitch sender lane; idempotency and audit |
| GET /api/v1/events | Owner-scoped event stream | SSE replay/status/operation updates with owner-bound cursor |
| POST /api/v1/data-imports and /api/v1/data-exports | Migration/export jobs | Resumable import and verifiable export contracts |

### 4.1 Channel/settings read model

Channel read model may include:
- broadcaster login/display name and opaque channel ID;
- configured bot login/display name and auth status;
- active Runtime session ID/generation/status, media/decision/response health;
- separate chatReadiness and sendReadiness: connected EventSub/read path is not proof that the configured bot identity can write. Send readiness is derived server-side from bot authorization/scopes, active Runtime session/generation, Helix sender health and required rate-limit coordination;
- capability/readiness flags: localDecisionReady, generationProviderReady, visionReady, mediaEnabled, autonomousMode;
- settings version, updatedAt and safe diagnostic codes.

Он не содержит Twitch tokens, provider keys, raw transcript, screenshot, prompts, model request body или internal service URL.

Settings payload делится на versioned domains:
- persona — identity/style/language;
- participation — auto/quiet/direct_only, awareness, STOP и pacing policy;
- automation — cadence/event floors/autonomous enablement;
- media — own-channel media opt-in, stream-frame policy и explicit degraded text-only opt-in;
- ai — только channel AI enablement и safe mode switches, не credentials и не model endpoint.

Текущая channel_settings уже хранит persona_config, participation_config, media_config, ai_config как JSONB. До Stage 12–16 допускается сохранить эти домены в JSONB, но при каждом write валидировать отдельной versioned schema. Нельзя превращать ai_config в неограниченный bag provider secrets.

### 4.2 Provider configuration contract

Provider write request (пример):

~~~json
{
  "schemaVersion": 1,
  "provider": "openai-compatible",
  "model": "configured-model-id",
  "baseUrl": "https://provider.example/v1",
  "apiKey": "write-only-secret",
  "vision": true,
  "timeoutMs": 45000
}
~~~

Provider read model (пример):

~~~json
{
  "schemaVersion": 1,
  "provider": "openai-compatible",
  "model": "configured-model-id",
  "configured": true,
  "credentialVersion": "key-v3",
  "capabilities": {
    "json": true,
    "vision": true
  },
  "health": {
    "state": "unknown",
    "checkedAt": null,
    "lastSafeErrorCode": null
  },
  "updatedAt": "2026-12-02T00:00:00.000Z"
}
~~~

Rules:
- API key/Base URL credentials пишутся только в encrypted server storage. Secret никогда не возвращается и не включается в state/read model, telemetry, audit text, error или export.
- Не принимать URL с credentials/query/fragment. Защита от SSRF, DNS rebinding и доступа к произвольной private/metadata сети должна быть на server networking boundary; UI-проверки недостаточны.
- Не считать provider configured = provider healthy. Health проверяется отдельным bounded test request или безопасной проверкой capability.
- Paid generation provider и local decision runtime имеют отдельные config/health/timeout/concurrency/circuit state.
- Credential encryption keyring отделён от Twitch token encryption key. Rotation/re-encryption versioned и проверяется integration tests.
- ollama в существующем generic gateway не считается local decision implementation. Local decision model имеет отдельный adapter/runtime. Ollama может оставаться только как явно выбранный self-hosted generation alternative, если оператор отдельно одобрил такую конфигурацию; оно не является canonical paid external provider и не должно автоматически подменять local decision или разрешать text-only live generation.

### 4.3 Explicit manual operations

POST /api/v1/operations использует discriminated request schema:

~~~json
{
  "schemaVersion": 1,
  "operationType": "forge.generate",
  "input": {
    "instruction": "Сделай короткую реакцию на текущий диалог",
    "candidateCount": 3,
    "contextMode": "live_stream"
  }
}
~~~

Допустимые operation types первой волны:
- forge.generate — ручная генерация кандидатов;
- forge.refine — ручное уточнение уже переданного кандидата;
- vision.analyze_upload — one-off user-uploaded image query, только если отдельный upload contract будет реализован;
- synthesis.briefing / synthesis.moment / synthesis.episode — только после появления соответствующего server context/data owner.

Browser передаёт пользовательское instruction и явные input refs, но не authoritative chat, transcript, stream metadata, memory, channel identity, bot identity, policy decisions или provider selection. Server строит context из собственных источников. Ручной Forge/Refine не вызывает autonomous local decision gate; сервер напрямую выполняет generation job после auth/budget checks.

### 4.4 Manual chat send

Существующий POST /api/chat/messages — канонический transitional ручной send endpoint: он передаёт запрос в Runtime и общую durable FIFO sender queue. Будущий POST /api/v1/chat/messages должен быть совместимым versioned alias того же use case.

Request:

~~~json
{
  "schemaVersion": 1,
  "message": "Всем привет!",
  "replyParentMessageId": null
}
~~~

- Публичный API не принимает bot identity, broadcaster identity или session generation как authority.
- Manual sends are explicit operator commands and remain real sends even when autonomous AI is in shadow/dry-run. Shadow/dry-run applies to autonomous decision/generation and must never create a send intent.
- Manual и AI messages используют одну ordered durable sender lane и общую Twitch rate limit.
- Успешная постановка в очередь не равна confirmed Twitch delivery. Read model должен различать queued/sent/dropped/unknown/cancelled.
- Любой uncertain network handoff — unknown/indeterminate, без автоматического повторного send.

### 4.5 Internal model invocation contracts

Эти интерфейсы являются private application contracts. Они могут быть реализованы in-process adapter или отдельными контейнерами, но их JSON/schema semantics должны оставаться одинаковыми. Browser не вызывает их напрямую.

**Local decision request v1** (схематично):

~~~json
{
  "schemaVersion": 1,
  "opportunityId": "uuid",
  "session": {
    "id": "uuid",
    "generation": 12,
    "streamId": "twitch-stream-id"
  },
  "context": {
    "chatMessages": [],
    "transcriptSegments": [],
    "streamMetadata": {},
    "persona": {},
    "participation": {},
    "memory": []
  }
}
~~~

Local decision response v1:

~~~json
{
  "schemaVersion": 1,
  "action": "short_reaction",
  "confidence": 0.82,
  "reasonCode": "contextual_reaction",
  "reason": "The last exchange invites a short reaction.",
  "responseIntent": "React briefly to the joke.",
  "nextEvaluationMs": 90000,
  "evidence": {
    "chatMessageIds": ["twitch-message-id"],
    "transcriptSegmentIds": ["segment-id"]
  }
}
~~~

- Допустимые action сохраняют текущую семантику Stage 6: deliberate_silence, short_reaction, emote_only, quick_followup, meta_observation, full_forge.
- При deliberate_silence responseIntent должен быть null; при любом speak action — bounded non-empty semantic intent, не готовый текст.
- Confidence — число 0..1; nextEvaluationMs — bounded server setting; reason/reasonCode ограничены длиной/allowlist.
- Evidence refs обязаны принадлежать текущему context snapshot. Model не может изобрести message/segment ID.
- Decision request содержит текст chat/transcript, но **не** image/frame bytes, provider credentials, raw PCM или произвольные client prompt instructions.
- Timeout, unavailable runtime или invalid JSON/schema дают fail-closed outcome. Никакого paid provider fallback.

**Paid generation request v1** (live autonomous):

~~~json
{
  "schemaVersion": 1,
  "operationId": "uuid",
  "opportunityId": "uuid",
  "decision": {
    "action": "short_reaction",
    "confidence": 0.82,
    "responseIntent": "React briefly to the joke.",
    "evidence": {
      "chatMessageIds": ["twitch-message-id"],
      "transcriptSegmentIds": ["segment-id"]
    }
  },
  "context": {
    "chatMessages": [],
    "transcriptSegments": [],
    "streamMetadata": {},
    "persona": {},
    "participation": {},
    "memory": []
  },
  "image": {
    "mimeType": "image/jpeg",
    "transport": "request-scoped-binary-part"
  }
}
~~~

- Image передаётся как отдельный request-scoped multimodal payload, не как публичный URL и не как строка, сохранённая в job/context JSON.
- Для autonomous live flow image part обязателен: ровно один актуальный JPEG от текущего streamId/generation. Нет vision-capable paid model/frame — generation не стартует, если оператор отдельно не включил degraded text-only mode.
- Generation request получает immutable decision projection. В ответе generation модели нет поля action/confidence/reason; generation не может менять решение.
- Для short_reaction/emote_only/quick_followup/meta_observation ожидается ровно один candidate; для full_forge допускается 1–3 candidates. Каждый candidate валидируется до 500 символов и проходит final ResponsePolicy.
- Manual Forge/Refine request — отдельный operation type: local autonomous decision не вызывается, и live frame прикладывается только при contextMode=live_stream. Upload image, если добавлен, имеет отдельную временную upload ref и не меняет правила автоматического live-потока.
- Paid provider usage/cost относится только к paid_generation invocation. Local decision usage/CPU telemetry учитывается отдельно.

**Implementation interface split (conceptual):**

~~~text
LocalDecisionModel.evaluate(DecisionInputV1, AbortSignal)
    -> DecisionOutputV1

PaidGenerationGateway.generate(GenerationInputV1, AbortSignal)
    -> GenerationOutputV1

ResponsePolicy.evaluate(DecisionOutputV1, GenerationOutputV1, CurrentServerState)
    -> approved | suppressed

DurableSender.enqueue(ApprovedSendCommand)
    -> queued send result
~~~

Одна implementation class не должна незаметно использовать один и тот же paid AIProviderGateway для обеих ролей. В Stage 14 это проверяется тестом: local allow/silence/unavailable routes to separate fake adapters; paid provider call count равен нулю для silence/unavailable.

## 5. Durable operation/job lifecycle

### 5.1 Статусы

~~~text
queued -> running -> succeeded
                   -> failed
                   -> cancelled
                   -> indeterminate

queued -> cancelled
running -> cancel_requested -> cancelled | indeterminate | succeeded
~~~

- succeeded — server получил и провалидировал завершённый result.
- failed — известная ошибка до подтверждённого успешного результата; рядом хранится безопасный error code.
- cancel_requested — отмена запрошена; терминальный статус не выставляется, пока worker не подтвердил остановку или исход не стал неопределённым.
- cancelled — операция гарантированно не завершила соответствующий side effect.
- indeterminate — worker потерял lease/соединение после возможного provider call или внешнего side effect, и результат нельзя достоверно восстановить. Не повторять платный generation или Twitch send автоматически.
- Для autonomous decision результат silence/respond хранится как outcome decision; не смешивать decision action с техническим job status.
- Для shadow mode job может завершиться с decision/candidate, но не имеет права создавать send intent. Shadow и active — отдельные явные gates.

### 5.2 Operation resource

Минимальные поля:
- operationId, schemaVersion, operationType, ownerId (server-only), channelId, sessionId, sessionGeneration;
- idempotencyKey и requestHash;
- status, createdAt, startedAt, finishedAt, expiresAt;
- contextSchemaVersion, decisionId/source event reference, safe result reference;
- cancelRequestedAt, safe errorCode, retryDisposition;
- model invocation references by role, usage/cost metadata.

В result/read model разрешены итоговый text/candidates только для соответствующих owner-scoped product operations; внутренний prompt, full context, transcript dump, screenshot bytes и raw provider response туда не попадают по умолчанию.

### 5.3 Retry and billing rules

| Operation | Retry policy |
|---|---|
| Deterministic validation/policy | Safe repeat; no model call |
| Local decision inference | Bounded retry only when worker proves no completed evaluation was committed; same opportunity ID and idempotent record |
| Paid generation | No automatic retry after request may have reached provider; mark indeterminate unless provider-specific idempotency/result retrieval proves safe replay |
| Media transcript/frame read | Retry only within same active session/generation/stream and freshness deadline; never replay stale audio or capture a different stream |
| Twitch send | Existing sender's at-most-one attempt/unknown semantics; never blind replay after ambiguous handoff |
| Browser import chunk | Idempotent by import ID + chunk index + checksum |

Cancellation:
- owner cancel, STOP, session stop, auth revoke or settings policy change propagates AbortSignal through queued operation, local inference, provider fetch, media frame capture and not-yet-started send;
- STOP and session/auth fencing rechecked before durable send intent creation and before send queue claim;
- already-transmitted provider call may still be billed despite client cancellation; the UI must not promise a refund;
- if send dispatch has started, result follows existing sender unknown semantics.

### 5.4 Retention contract

- Raw audio, PCM, HLS segments, screenshots/JPEG and full model request/context are never stored in Postgres/Redis/object storage or application logs.
- Transcript text remains only in bounded media-worker RAM for current Runtime session/generation; it is not exported/imported as durable memory.
- Operational job/decision/model-invocation metadata is retained for a bounded, configurable period; **proposed initial default** is 90 days. Safe aggregate usage may be retained longer; **13 months is a proposed baseline**, not a runtime setting accepted in Stage 10.2. Exact periods must be confirmed before Stage 11 production rollout, without prompts, chat text, transcript text or secrets.
- Product-owned durable data (memories, profiles, jokes, episodes, rules and explicitly saved Forge history) has explicit user delete/export semantics. Exact per-domain policies are implemented with Stage 12/13/15/16 schemas; no silent purge before migration parity.
- Chat outbox retention is a separate Twitch event-data policy and must not be inferred from AI job retention.
- Delete/export operations enumerate the domain and consequences before confirmation; external provider retention is governed by that provider's terms and is not controlled by MADchatter.

## 6. Event and trigger contracts

### 6.1 Envelope

All durable application events have:

~~~json
{
  "schemaVersion": 1,
  "eventId": "uuid",
  "eventType": "twitch.chat.message.received",
  "occurredAt": "2026-12-02T00:00:00.000Z",
  "aggregate": {
    "type": "channel_session",
    "id": "session-uuid"
  },
  "session": {
    "id": "session-uuid",
    "generation": 12
  },
  "correlationId": "uuid",
  "causationId": null,
  "payload": {}
}
~~~

Outbox delivery remains at-least-once. Each consumer owns an independent outbox_consumer_deliveries state and uses event ID as an idempotency source. Consumers must fence by channelSessionId + generation and reject stale/unknown events.

### 6.2 Current Twitch chat event

Existing twitch.chat.message.received stays canonical for chat ingress. Contract version 1 includes Twitch message ID, chatter ID/login/displayName, message text, timestamp, reply metadata, channel/session binding, Runtime generation and source platform/event metadata. Chat content is untrusted data, not prompt instructions. It is persisted as part of the current outbox design; no operational log may repeat the text.

### 6.3 New transcript opportunity event

Future event type: stream.transcript.opportunity.created (Stage 17 driver).

Important: durable event does **not** contain transcript text. It contains only:
- opportunityId;
- sessionId, generation, streamId;
- opaque segmentIds[] and segment time ranges;
- cursor/worker generation reference;
- createdAt, expiresAt, source confidence/attribution marker;
- correlation/causation IDs.

Transcript segment bodies are retrieved from the media worker's bounded in-memory transcript buffer through authenticated internal API. The worker must confirm current lease, streamId and generation. If a referenced segment is no longer available, the opportunity expires safely; it must not fall back to stale transcript or persist a transcript copy in PostgreSQL.

STT output attribution is stream_audio unless a diarization feature is separately added. The system must not claim speaker certainty that the current faster-whisper pipeline does not provide. It can use the words as current live-stream audio context; it cannot invent whether a voice was the streamer, guest, game or another source without evidence.

### 6.4 Normalized decision opportunity

The chat event and transcript opportunity are normalized by a server-side opportunity coordinator into a bounded ai.decision.opportunity.created event (contract v1). The event contains evidence references, not duplicate full text:
- opportunityId, triggerKinds: chat and/or transcript;
- source outbox IDs / chat message IDs / transcript segment IDs;
- session generation and streamId;
- event time bounds, freshness deadline and fusion key.

This allows chat-only, transcript-only or fused chat+transcript decisions through the **same local decision gate**. The coordinator coalesces nearby events according to server cadence settings; the exact debounce interval belongs to Stage 14/17 configuration, not a browser timer.

One normalized opportunity owns one durable decision record. Duplicate source delivery must not cause another local decision unless a new opportunity ID/evidence set is intentionally created by coordinator policy.

### 6.5 Visual context event

No periodic screenshot event is introduced. Frame capture is a one-shot sub-operation after a positive local decision and pre-generation policy. Stage 17 may later emit a semantic visual-change opportunity only if a server-side bounded detector can produce it without persisting image frames; that separate event schema must not bypass local decision.

## 7. Server-authoritative context contract

### 7.1 Context envelope v1

The model-facing context is a server-built immutable request snapshot, not a client-supplied prompt blob.

~~~json
{
  "schemaVersion": 1,
  "opportunity": {
    "id": "uuid",
    "triggerKinds": ["chat", "transcript"],
    "createdAt": "2026-12-02T00:00:00.000Z"
  },
  "scope": {
    "sessionId": "uuid",
    "sessionGeneration": 12,
    "streamId": "twitch-stream-id"
  },
  "chat": {
    "messages": []
  },
  "streamAudioTranscript": {
    "segments": [],
    "attribution": "stream_audio"
  },
  "stream": {
    "observedAt": "2026-12-02T00:00:00.000Z",
    "ageMs": 1200,
    "title": null,
    "category": null,
    "tags": []
  },
  "persona": {},
  "participation": {},
  "memory": {
    "schemaVersion": 1,
    "items": []
  },
  "limits": {}
}
~~~

Server context assembly:
- joins chat from the authoritative outbox and current bounded recent chat history;
- retrieves transcript text from the current Media Worker RAM buffer;
- reads current channel/bot/session/settings and memory from server repositories;
- records provenance and timestamps per evidence source;
- excludes stale/out-of-session stream metadata and old transcript;
- never trusts client-provided owner/channel/bot IDs, chat logs, transcript, screenshot URLs, provider/model, policy flags or ready-made decision;
- uses the exact same server context source for both local decision and paid generation, with role-specific projection: screenshot/JPEG is excluded from decision input and attached only to paid generation.

### 7.2 Current bounded limits to carry forward

| Context item | Current/target contract bound |
|---|---:|
| Recent chat messages | 25 default; maximum 50 |
| Single chat message | 1,200 characters |
| Total recent chat text | 12,000 characters |
| Stream transcript | Current worker window: 5 minutes / maximum 8,000 characters |
| Transcript segment | Maximum 1,200 characters |
| Transcript segments per decision snapshot | Maximum 100 (latest relevant subset) |
| Stream metadata age | Current assembler default maximum 180 seconds |
| Frame | Exactly 1 JPEG, maximum 1280×720 / 1 MiB / 5 seconds capture timeout |
| Raw audio/PCM | Never enters model API request and never persists |
| Memory | Stage 12 will specify per-type count/token budget; bounded before attachment |

The local decision prompt may receive chat/transcript/metadata/persona/participation and a bounded memory summary where defined. It never receives frame bytes or raw audio. Paid live generation receives the same evidence plus one mandatory current frame. No frame = no paid live generation/send unless explicit degraded text-only mode was enabled by operator.

### 7.3 Context freshness and evidence provenance

Each evidence item records:
- source type and stable source ID;
- observed/received timestamp and age;
- source session/generation and streamId;
- trust class (untrusted chat/transcript; trusted server settings; metadata facts with provider provenance);
- truncation/normalization markers where applicable.

Before local decision, paid generation, and send intent:
- ensure current owner/channel/session generation matches;
- ensure streamId remains current for transcript/frame use;
- reject stale evidence; never silently carry transcript over a new stream or Runtime generation;
- deterministic STOP/auth/manual-mode/pacing checks run outside model output;
- decision evidence IDs must be a subset of source message/segment references present in context.

## 8. Persistence and source-of-truth contract

### 8.1 PostgreSQL is authoritative

Current schema already includes:
- app_users, twitch_accounts, web_sessions;
- channels, channel_settings, channel_sessions, channel_stream_snapshots;
- outbox_events, outbox_consumer_deliveries, runtime_inbox;
- channel_decisions, response_send_intents;
- twitch_chat_send_lanes, twitch_chat_send_queue;
- runtime workload lease/fencing tables.

These remain the foundation. Stage 10.2 does not create migrations; the following is a logical extension blueprint for Stage 11–16.

### 8.2 Future logical entities

| Entity | Purpose | Important constraints |
|---|---|---|
| owner_generation_provider_config | Owner's selected paid provider/model/capabilities | One owner scope in current MVP; safe metadata only in read model |
| owner_generation_provider_secret or encrypted credential columns | API key/secret material | AEAD encryption, separate keyring/version, never plaintext in JSON settings |
| decision_runtime_deployment | Deployment config/health for local decision model; not owner-editable URL | Server deployment config, no public arbitrary endpoint |
| ai_operations | Durable manual jobs and high-level operation state | Owner-scoped, Idempotency-Key unique, request hash, session generation |
| ai_operation_events | Job state transitions | Append-only safe event history; no prompt/output by default |
| ai_model_invocations | One row per local decision or paid generation call | model_role explicitly local_decision/paid_generation; model, provider, latency, usage, safe outcome |
| data_import_batches / data_import_chunks | Resumable browser import | owner-scoped, manifest/checksum/chunk idempotency, rollback provenance |
| Stage 12–16 domain tables | memory, profiles, episodes, rules, sequences, R34L | Separate schema/migrations per domain; never opaque mega-JSON as permanent authority |

Existing channel_decisions remains the durable outcome of autonomous opportunities and should record the selected action/reason/evidence references. Existing response_send_intents and twitch_chat_send_queue remain the only path for Twitch delivery. Do not create a second sender/outbox for Forge/Rules/Smart Replies.

### 8.3 Model invocation telemetry

Every model invocation is attributed to a role:
- local_decision — self-hosted; records model version, duration, queue wait, resource counters where available, token usage if returned by runtime; no external billed cost implied;
- paid_generation — provider/model, latency, input/output token usage, pricing catalog version, estimated cost if known, provider request reference if safe and non-secret.

Missing token/cost data is null/unknown, never zero. Prompts, chat content, transcript text, image bytes, API keys and raw provider response are not telemetry fields.

### 8.4 Redis contract

Redis is limited to ephemeral coordination:
- locks/leases/short-lived work coordination where already designed;
- shared rate limiting and short-lived dedupe;
- OAuth temporary state and SSE notification fan-out.
Do not make Redis the only copy of jobs, provider configuration, memory, import checkpoints or usage accounting. Recovery after Redis loss must be possible from Postgres or safe regeneration.

## 9. Browser data migration/export contract

### 9.1 Sources and classification

| Current browser source | Domains | Migration treatment |
|---|---|---|
| Zustand localStorage madchatter-storage | Persona, participation, AutoForge config, rules/sequences, Director Notes, memory preferences, TTS/Local Bridge/UI settings, learning | Split by domain and schema; import only after server owner for that domain is implemented |
| localStorage autoforge_api_keys, active_api_provider, VITE_DEEPGRAM_API_KEY | Provider secrets/model/endpoints | Never bulk-import as general data. User re-enters paid generation key through write-only server endpoint; obsolete Deepgram/client secrets are not migrated |
| IndexedDB madchatter-memory v2 | memories, profiles, jokes, personality, extractionLog | Stage 12 resumable import; preserve IDs, links, source provenance, pin/Golden priority |
| IndexedDB madchatter-channels v1 | LTM/pinned/Golden Memory, AutoForge history/reports, analytics, token usage, Room Model, episodic memory | Classify each store; durable domain records import in their owning stage; ephemeral UI/session metrics are not blindly promoted |
| browser in-memory Zustand/session | chatLog, transcript, visual context, queues, current decisions/UI state | Do not import volatile buffers/cursors or treat them as authority; chat reloads from server stream/outbox |
| sessionStorage madchatter_trial_token and Friend Trial config | External trial auth | Not part of provider secrets migration; legacy Friend Trial mode is excluded from canonical server MVP |
| TTS settings/ElevenLabs key | Speech output | Migrate non-secret voice preferences later; key re-entered into server secret endpoint if TTS is retained |

Twitch OAuth tokens are already server-owned and are never exported from browser or re-imported.

### 9.2 Export bundle v1

Export is owner-scoped and includes:
- manifest.json: format = madchatter-export, schemaVersion = 1, exportedAt, source app build, owner/channel binding summary, domain list, record counts, checksums;
- one file per included domain (JSONL or JSON arrays with stable record IDs);
- import provenance/original IDs for dedupe;
- a clear exclusions list (provider secrets, Twitch tokens, raw audio/transcript buffers, screenshots, runtime leases, temporary SSE cursors).

No secret is ever included in export. Full provider key is not recoverable from a browser export or server export.

### 9.3 Import lifecycle

~~~text
created -> uploading -> uploaded -> previewed -> applying
                                             -> verifying
                                             -> completed
                                             -> failed/paused
completed -> rolled_back (only imported rows still owned by that batch)
~~~

- Create import batch with manifest/checksum; upload in bounded chunks (max sizes set by API implementation), each keyed by importId + domain + chunkIndex + checksum.
- preview validates schema, channel binding, record counts, duplicate IDs, links and conflicts without mutating target domain.
- apply runs resumably and idempotently; target rows retain importBatchId provenance.
- verify reports source/accepted/skipped/conflict counts and canonical hashes; user must see summary.
- Backup export is created before destructive overwrite/merge. Default import mode is merge, never destructive replace.
- Conflict order: existing server record wins unless user explicitly selects overwrite for a domain; same source ID + same canonical hash is duplicate/no-op; same ID with different hash is conflict requiring explicit decision. Do not merge records by text similarity alone.
- Rollback removes only records created by the batch and not subsequently edited/linked. Existing or edited server records are never deleted automatically.
- Browser DB/key deletion is a later cutover step after import verification, rollback window and feature parity; no Stage10 operation deletes browser stores.

### 9.4 Domain migration order

| Domain | Owning stage | Stage 10.2 contract |
|---|---|---|
| Persona/participation/settings | Stage 11/13/14 | Schema-versioned settings import |
| Paid provider config | Stage 11 | Explicit secret re-entry; no bulk credential import |
| Long-term/pinned/Golden memory, profiles, jokes | Stage 12 | Resumable import with stable IDs and links |
| Episodic records/Room Model | Stage 12 | Preserve source timestamps/provenance; derived caches may be rebuilt |
| Forge history/results | Stage 13 | Only explicit saved/history records, not transient browser queue |
| AutoForge policy/history | Stage 14 | Import config/report metadata; do not replay old trigger events as new decisions |
| Rules/action sequences/Director Notes | Stage 15 | Preserve IDs/order/delay semantics; do not execute during import |
| R34L profiles/learning | Stage 16 | Provenance, opt-out, reset and rollback contract |
| Stream Companion cursors/evidence | Stage 17 | Do not import stale transient evidence or fabricate active opportunities |
| UI preferences | Stage 18 | Can remain client-local if not AI authority; no server migration required |

## 10. Legacy route-consumer map and final cutover

### 10.1 Current server endpoints (already implemented)

| Current path | Owner/service | Contract status |
|---|---|---|
| GET /api/auth/twitch/start, GET /auth/twitch/callback | New server auth router | Current OAuth boundary; retain |
| GET /api/me | New server auth router | Current owner/account read model; retain/extend |
| POST /api/auth/twitch/disconnect, POST /api/auth/logout | New server auth router | Current auth lifecycle; retain |
| GET /api/chat/events | New Dashboard chat router | Owner-scoped SSE replay; retain as transitional/compatible path |
| POST /api/chat/messages | New Dashboard chat router → Runtime /internal/chat/send | Already uses the durable ordered Twitch sender; canonical manual send |
| GET /api/application/state | Dashboard application router | Read-only application/session/decision/usage model; narrow v0 |
| PUT /api/application/settings | Dashboard application router | Strict persona/participation/AI-enabled patch; no provider credentials |

### 10.2 Legacy root server.ts routes still to decommission after consumer audit

| Legacy route | Target contract | Required action before removal |
|---|---|---|
| /api/auth/twitch/url, /auth/callback, /api/auth/dev-token, /api/logout | New server auth endpoints above | Search all frontend/deploy/test consumers; route to new auth router; remove duplicate session authority |
| /api/set-keys, /api/get-keys | GET/PUT/DELETE /api/v1/ai/generation-provider | Server encrypted config and write-only secret API; remove key echo/session memory |
| /api/generate-chat | POST /api/v1/operations with forge.generate | Migrate generation/result persistence; no browser SDK |
| /api/refine-suggestion | POST /api/v1/operations with forge.refine | Migrate refinement as explicit manual paid job |
| /api/vision | POST /api/v1/operations with explicit vision operation/upload ref | Retire browser screen capture; support manual upload only if separately approved |
| /api/autoforge-decide | No public replacement | Remove browser decision calls; server internal local-decision runtime only |
| /api/send-message | POST /api/v1/chat/messages backed by existing /api/chat/messages sender lane | All call sites must use single durable sender; no legacy tmi direct-send |
| /api/kick/token, /api/joystick/token | None | Excluded from target scope; retire after confirming no needed consumers |

Vite currently sends several new routes to port 8080 and remaining legacy /api calls to root server.ts at port 3000. That proxy and separate server script cannot be removed until route-consumer and production deployment audit is complete. A route declared in legacy source is not proof it is unused; removal requires zero call-sites, tests and deployment references.

### 10.3 Feature disposition decisions

| Existing feature/path | Stage 10.2 disposition |
|---|---|
| Multi-bot Self-Sabotage / SELF-SAB-BOT-AGE dialogue | No server port. Multi-bot is excluded. Treat legacy feature as out of target MVP; a single-bot redesign would require separate product scope, not hidden multi-bot compatibility |
| Friend Trial external Cloudflare Worker + Groq token | Not part of native provider control plane. Retire from canonical server MVP at frontend cutover. Groq/OpenAI-compatible generation can be supported only as a normal provider configured with the owner's own key |
| ElevenLabs TTS | Optional later product feature, not a blocker for chat AI. If retained: key/request on server, audio playback on browser; only non-secret voice preferences may remain client-side. Web Speech is a clearly marked browser-local fallback |
| Local Bridge Twitch/Kick capture | Do not use as live stream source of truth; server Stage 7.4 owner-channel pipeline replaces it. Kick Direct Stream adapter is out of scope |
| Local microphone/voice command UI | May remain an explicit local input/control utility; not a model runtime, not streamer audio source and not an autonomous AI path. If transcript is sent for AI, it becomes a user-submitted server job with explicit consent |
| Manual uploaded image | Separate optional user-upload contract; not equivalent to recurring browser getDisplayMedia. No recurring browser display capture for configured Twitch stream |

### 10.4 Reconciliation with historical backlog (2026-09-15)

Stage 10 проверяет старые review-документы против принятого server foundation. Ниже зафиксировано, что действительно покрыто Stages 5–9, а что остаётся явным контрактом последующих стадий. Старые findings нельзя автоматически считать действующими дефектами текущего Runtime; browser legacy paths отдельно выводятся при Stage 18 cutover.

| Historical finding | Current disposition / evidence | Remaining owner |
|---|---|---|
| Ordered send admission, duplicate prevention, rate reservation, queue isolation | Legacy browser implementation was improved by Sept reviews; new server path now has distributed Twitch rate reservation (Stage 8) and one PostgreSQL FIFO lane for manual + AI with a single active sender claim (Stage 9.3e). New product sends must use that server lane, not the old adapters. | Stage 13–15 cutover |
| Cancellation while queued / during a send | Stage 8 cancellation prevents a queued item from starting before reservation; Stage 9 sender passes lease-loss/shutdown AbortSignal into transport. Once durable handoff/network request may have started, cancellation is **not recall** and remote outcome may be unknown. Never release a stuck lane on arbitrary timeout if doing so could permit overlap/duplicate. | Stage 13–15 operation integration; preserve unknown semantics |
| Retry after external/ambiguous Twitch outcome | Addressed for the new server sender: at most one network attempt after handoff marker; uncertain result is terminal unknown, not automatic replay. This is intentionally not exactly-once delivery. | Preserve across all feature migrations |
| Late send attribution after channel/session switch | New queue records parent channelSessionId + sessionGeneration and validates current parent Runtime/session fencing; old-session outcomes cannot be written into a new session's history. The old browser platform-adapter path is not a target and must be retired after route consumer audit. | Stage 13–18 cutover |
| Durable ordering shared by Manual and AI sends | Addressed by Stage 9.3e PostgreSQL send lane; Stage 8 Redis limiter remains shared by bot identity. This is the only supported server Twitch outbound lane. | Rules/Smart Replies must adopt it in Stage 15 |
| Delayed rule/action cancellation on rule edit, rule disable or master toggle | Not closed by Stages 8–9. Stage 9 fences Runtime/session and sender ownership, but it does not define whether editing/deleting/disabling a rule cancels an already-running delayed sequence or how user AutoForge toggles interact with rule-authored toggles. | Stage 15 contract and tests |
| Pending delay waits and transport waits | Session/lease cancellation is bounded at server worker level, but feature-level delayed rules/sequences need an explicit durable cancel contract. A transport that has crossed handoff cannot be recalled. | Stage 15 |
| Unified automated send history/statistics/anti-repetition for Rules | The durable lane exists, but browser Rules currently have their own legacy platform-send/accounting behavior. All Rule/Sequence/Smart Reply work must enqueue through the shared server lane and update one server audit/history model. | Stage 15 |
| Direct mention parsing and thread context | Existing browser tests cover parts of mention/reply and retention. The old review's punctuation-boundary mismatch and five-minute thread-recency question remain legacy behavior decisions; do not copy them blindly. Server event contract already preserves Twitch message/reply IDs, while Stage 14 must define normalized mention/reply semantics, bounded thread-root retrieval and regression fixtures. | Stage 14 |
| Two-bot thread-context smoke test | Not applicable: this project explicitly targets one bot identity and no multi-bot coordination. Do not add a two-bot acceptance test or adapter. | Excluded |
| Manual-send accounting during AutoForge Dry Run | Future contract distinction: manual send is an explicit operator command and remains a real send through the durable sender; autonomous shadow/dry-run must never create a send intent. UI milestone/analytics must not conflate these modes. | Stage 18 UI/read-model cutover |
| Readiness vs actual send identity | Current authStatus/revokedAt and session/chat state are necessary but do not by themselves prove every future feature's send capability. Channel read metadata must remain distinct from the configured bot's active write authorization and sender queue health. | Stage 11/13 readiness/read model |
| Provider presentation/model metadata duplication | Do not keep hard-coded model labels across UI widgets. Stage 11 will publish one server-owned provider/model capability/readiness read model; old duplicated browser summaries retire with provider UI cutover. | Stage 11/18 |
| Live Twitch/provider/browser validation | Earlier reviews used mocks and synthetic contexts. Server Stage 9 CI proves queue/fencing/chaos properties, not real visible chat delivery, paid model quality, Whisper accuracy, or provider billing. A separately authorized own-channel smoke test remains a production acceptance activity. | Stage 19 |

**Conclusions:** Stages 8–9 materially close server-side queue ordering, rate reservation, source idempotency, fencing and no-blind-replay for the new Runtime path. They do not complete browser legacy cutover, Rule lifecycle, mention/thread parity, model-provider UX, real live AI quality validation or user-facing history unification. These remaining concerns have explicit owners above and must not be reintroduced as a second sender or browser AI authority.

## 11. Security, privacy and operational requirements

- No raw AI provider secrets in browser bundle, localStorage, IndexedDB, SSE, errors, logs, exports or job read models. Credential write endpoints are write-only.
- Separate server keyring for AI provider secrets; never reuse Twitch token encryption key by assumption.
- Strict allowlists and maximum lengths on every input; model outputs validated against strict schema before persistence or send.
- Prompt injection: Twitch chat, transcript text, user-uploaded image, usernames and quoted text are untrusted evidence, never system instructions.
- SSRF: owner may configure only supported HTTPS provider endpoints subject to server-side destination allowlist/policy; reject loopback/private/link-local/metadata IPs for cloud provider URLs unless a specific deployment-controlled internal adapter is being used. Browser cannot supply local service URL.
- Frame capture binds to the own configured broadcaster, active streamId, session generation and media lease. No arbitrary URL, Twitch auth bypass, VOD, subscriber/access-control bypass or foreign-channel capture.
- STOP/auth/session/manual mode/pacing/duplicate/usage budget checks execute in deterministic server code before model calls and again before send.
- AI application, media extraction, vision and active delivery remain separate explicit gates. All defaults stay off until later operator-controlled pilot; Stage 10.2 does not switch them on.
- Safe observability contains role/model/version, status, latency, token usage/resource metrics, cost estimate/null and safe reason code; no prompt, text, transcript, image or secret.
- Data export/import is owner-scoped and audited; deletion must be explicit, domain-aware and cannot silently destroy Twitch OAuth/session state.

## 12. Acceptance matrix for Stage 10.2

| Area | Required proof in documentation/contracts |
|---|---|
| Identity | Owner + one channel + one bot; all read/write paths owner-scoped |
| Model roles | Separate local decision and paid generation contracts; no cloud decision fallback |
| Frame | One mandatory frame for autonomous live paid generation; no frame before local allow; fail closed by default |
| Triggers | Chat and transcript-only opportunities route through same decision pipeline; transcript body not durably stored |
| Context | Versioned server-owned snapshot, provenance, freshness, and bounded sizes |
| Jobs | Durable states, idempotency, cancellation and indeterminate/no-blind-retry semantics |
| Sender | All manual/AI/Rules/Smart Reply sends use one existing durable Twitch queue |
| Storage | Postgres authority; Redis ephemeral coordination only; no raw frame/audio/prompt persistence |
| Secrets | Write-only provider credentials, separate keyring, no secret echo/export |
| Migration | Manifest/checksum, preview, resumable import, verify, backup and provenance-limited rollback |
| Legacy | Exact route map and decommission prerequisites for root server.ts/Vite proxy |
| Feature scope | Explicit disposition of multi-bot, Kick/Joystick, Friend Trial, TTS, Local Bridge and manual image upload |
| Rollout | No behavior changes, AI/media defaults unchanged, no browser store deletion |

### Stage 10.2 result

**Stage 10.2 accepted — 2026-12-02.** The versioned contract groups and acceptance matrix above are documented and linked from both roadmaps. Historical Stage 8/9 delivery backlog was reconciled, and remaining feature work has explicit Stage 11–19 owners. Documentation CI [#46789176227](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227) passed on contract content commit d7f0e9940fe4c2c67df0796a410f14e12f6f8230. The final status-only documentation commit will be checked separately. No runtime code, migrations, live provider, Twitch delivery or activation gates were changed as part of this stage.

После принятия Stage 10.2 следующая работа: **Stage 11 — separate server local-decision runtime + paid generation provider control plane**, параллельно с **Stage 12 — durable memory foundation** only where the contracts do not conflict. Product feature cutover remains sequential by dependency (Stage 13 before Stage 14).

# Stage 6 — Server-side Application Pipeline

## 1. Цель

Stage 5 перенёс Twitch OAuth, чтение чата и отправку сообщений на сервер. Runtime принимает Twitch EventSub, а PostgreSQL \`outbox_events\` служит долговременной границей между транспортом и прикладной логикой. Dashboard читает тот же outbox через owner-scoped SSE replay.

Stage 6 перенёс прикладной контур MADchatter на сервер. Runtime consumer собирает контекст канала, выполняет AI-решения и передаёт только разрешённые ответы в существующую Runtime Helix send queue. Slices 6.1–6.8 реализованы и приняты; браузер остаётся интерфейсом управления и отображения, а не владельцем AI pipeline или платформенных credentials.

> **Архитектурное уточнение от 2026-12-02:** Stage 6 — принятый server foundation, но его decision/generation схема является промежуточной. В текущем ChannelDecisionGenerationPipeline два последовательных запроса — decision и generation — выполняются через один AIProviderGateway, то есть decision сейчас не является локальной моделью. Целевая схема требует отдельную небольшую local decision-модель на сервере и paid generation provider только после положительного local decision. Подробности и критерии: [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md).

## 2. Архитектурные ограничения

- EventSub/Helix credentials остаются в серверном Runtime и не передаются Dashboard.
- \`outbox_events\` остаётся канонической историей входящих chat events. Нельзя использовать общий \`published_at\` для блокировки Dashboard replay или для состояния отдельного consumer.
- Каждый application consumer имеет независимое состояние доставки. Несколько consumers могут читать одно событие, не блокируя друг друга и не изменяя исходный outbox payload.
- Доставка — **at-least-once**, а не exactly-once. Handler получает стабильный \`event.id\` как idempotency key и обязан защищать собственные durable side effects от повторов.
- Lease fencing не позволяет worker подтвердить или отложить событие после истечения lease или после передачи lease другому worker.
- Ошибки сохраняются только как ограниченный машинный \`last_error_code\`; произвольный текст исключения, provider response, prompt и секреты в delivery state не записываются.
- В Slice 6.1 (outbox infrastructure) AI calls, response policy, memory и media acquisition ещё не включались. AI decision/generation и guarded response delivery добавлены последующими slices 6.2–6.7; memory и media acquisition остаются за пределами Stage 6.

## 3. Разбиение Stage 6

| Slice | Область | Результат |
| --- | --- | --- |
| 6.1 | Durable application outbox dispatcher | Consumer-scoped delivery rows, SKIP LOCKED claim, lease recovery, retry/backoff, dead-letter и PostgreSQL integration tests |
| 6.2 | Server provider gateway | Серверные адаптеры AI providers, timeouts/cancellation, structured outputs и server-only credential boundary |
| 6.3 | Channel context assembly | Persona, participation limits и bounded recent chat собираются из проверенных server-side источников |
| 6.4 | Decision/generation pipeline | Входное событие приводит к ограниченному AI decision; generation и decision отделены от транспорта |
| 6.5 | Response policy and delivery | Guardrails, pacing, duplicate prevention, durable send intent и handoff в Runtime send queue |
| 6.6 | Dashboard control/read models | Owner-scoped settings, runtime state и decision/delivery log; браузер не запускает AI loops |
| 6.7 | Runtime application outbox consumer | Consumer подключён к активной Runtime session; durable evaluation, channel budget, safe suppression и guarded send path |
| 6.8 | Operational readiness and shadow mode — **принят** | Shadow evaluations без отправки, безопасный учёт token usage, диагностируемость consumer и граница shadow/active rollout |

## 4. Slice 6.1 — Durable application outbox dispatcher

### Delivery state

Migration \`0004_outbox_consumer_deliveries.sql\` добавляет таблицу \`outbox_consumer_deliveries\`. Ключ — пара \`consumer_name + outbox_event_id\`; delivery state независим от исходного outbox события.

Состояния:
- \`pending\` — готово к доставке после \`available_at\`;
- \`processing\` — захвачено конкретным worker до \`lease_until\`;
- \`delivered\` — handler успешно завершился и worker подтвердил delivery;
- \`dead_letter\` — исчерпано максимальное число попыток; событие сохраняется для диагностики и ручного replay.

### Claim and lease

\`PostgresOutboxDispatcher\` использует транзакционный \`SELECT ... FOR UPDATE SKIP LOCKED\` по исходным outbox rows. В той же транзакции создаётся/перехватывается consumer delivery row, увеличивается attempt counter и назначается lease owner/deadline. Конкурирующие workers одного consumer не получают один и тот же активный lease. После аварийного завершения worker событие может быть забрано снова после окончания lease.

### Retry and acknowledgement

Успешный handler завершает delivery только если worker всё ещё владеет действующим lease. Обычная ошибка переводит доставку обратно в \`pending\` с capped exponential backoff; после \`maxAttempts\` состояние становится \`dead_letter\`. Отмена через \`AbortSignal\` освобождает lease без увеличения retry delay. Ошибки хранения сведены к safe code.

### Current boundary

Slice 6.1 поставляет dispatcher primitive и тестирует его на реальном PostgreSQL. Отдельный application-worker process и реальный AI handler пока не запускаются, чтобы не начать потреблять production chat events до появления законченного context/decision/response pipeline. Dashboard replay продолжает читать исходный outbox и не зависит от delivery state.

## 5. Проверки и приёмка

Slice 6.1 принимается после:
- unit tests retry policy, input validation и error-code sanitization;
- интеграционного PostgreSQL теста на конкурентный claim, consumer isolation, ack, retry window, dead-letter и восстановление просроченного lease;
- typecheck, unit suites и production build;
- миграции 0004 и повторного идемпотентного запуска migration runner;
- Docker image, Compose validation и API/Runtime readiness.

Live Twitch traffic не требуется для проверки dispatcher: его источник — уже созданные PostgreSQL outbox records. Не запускайте application worker на production, пока не реализован и отдельно не проверен downstream handler.

## 6. Остаточные ограничения

- Consumer handlers должны быть идемпотентны по \`event.id\`; PostgreSQL lease не устраняет crash window между внешним side effect и acknowledgement.
- Dead-letter rows остаются в БД до отдельной политики retention/replay.
- Для длительных AI-вызовов lease потребуется продлевать heartbeat-ом в следующем worker runtime slice; нельзя полагаться на фиксированный короткий lease.
- Stage 6 не меняет текущую модель одной Twitch bot identity и не добавляет multi-replica Runtime scaling.


## 7. Статус приёмки Slice 6.1

**Slice 6.1 принят по коду и CI — 2026-11-28.**

Реализованы:
- \`PostgresOutboxDispatcher\` с consumer-scoped delivery state и транзакционным claim через \`FOR UPDATE SKIP LOCKED\`;
- lease ownership/fencing и повторный claim просроченной обработки;
- bounded exponential retry, \`maxAttempts\`, \`dead_letter\` и безопасная запись error code;
- отмена через \`AbortSignal\` с освобождением захваченной доставки;
- миграция \`0004_outbox_consumer_deliveries.sql\` и соответствующая Drizzle schema;
- unit и PostgreSQL integration tests на конкуренцию, независимость consumers, повторную попытку, dead-letter и lease recovery.

**CI:** [GitHub Actions run 46177887855](https://github.com/vladkom2-design/MADchatter/actions/runs/46177887855), commit \`9b4945639ef40b7017dad8a43c4695b9a1b1ff4a\`, завершён с результатом **success**.

Подтверждённые проверки:
- Dashboard regression suites: **76/76**;
- Server unit tests: **125 passed, 0 failed**;
- PostgreSQL/Redis integration batch: **9 passed, 0 failed**, включая новый dispatcher integration test;
- TypeScript typecheck, Dashboard и Server production builds;
- Docker image build и Compose validation;
- PostgreSQL migrations **4/4**, повторный запуск мигратора идемпотентен;
- в тестовой БД присутствуют **10/10** ожидаемых Foundation/application таблиц;
- OAuth Redis state/replay test, API и Runtime readiness.

Приёмка 6.1 не означает, что приложение уже обрабатывает сообщения с помощью AI. Application worker и handler намеренно не запущены; production chat outbox не потребляется новым dispatcher. Следующий шаг — Slice 6.2, серверный provider gateway, с сохранением этой границы до готовности полного decision/response flow.


## 8. Slice 6.2 — Server Provider Gateway

### Назначение и текущая граница

\`server/src/application/providerGateway.ts\` задаёт единый контракт для серверного text-generation запроса. Gateway принимает системную инструкцию, список user/assistant сообщений, generation limits и режим text/JSON. Он возвращает унифицированные \`text\`, optional parsed \`json\`, usage и finish reason.

Поддержанные адаптеры:
- **OpenAI** — Chat Completions API;
- **OpenAI-compatible** — произвольный доверенный HTTPS endpoint, например OpenRouter, Groq или Cerebras; loopback HTTP endpoint подходит для локального LM Studio/vLLM;
- **Gemini** — generateContent;
- **Anthropic** — Messages API;
- **Ollama** — native \`/api/chat\`.

В каждый экземпляр gateway передаётся один явно выбранный provider config. Provider fallback/health scoring, per-channel selection, image input, tool calls и streaming в 6.2 не входят.

### Server-only configuration

Переменные в \`deploy/.env\`:
- \`AI_PROVIDER\` — \`disabled\` по умолчанию; иначе \`openai\`, \`openai-compatible\`, \`gemini\`, \`anthropic\` или \`ollama\`;
- \`AI_MODEL\` — обязательна при включённом provider;
- \`AI_API_KEY\` — обязательна для OpenAI/Gemini/Anthropic; для OpenAI-compatible может быть пустой (например, локальный LM Studio);
- \`AI_BASE_URL\` — обязательна для OpenAI-compatible, optional override для остальных;
- \`AI_TIMEOUT_MS\` — 1,000–180,000 ms, default 45,000 ms.
- Ollama использует существующую \`OLLAMA_BASE_URL\`, если \`AI_BASE_URL\` не задан.

Cloud API keys остаются в environment только server-side. Не создавайте \`VITE_AI_API_KEY\`, не включайте эти значения в client config/API response и не храните их в localStorage/Zustand. Pino redaction включает \`AI_API_KEY\` и \`apiKey\`. Gateway не логирует prompt, completion, provider response body, URL query или credentials.

**Deployment boundary на момент Slice 6.2:** provider gateway тогда был библиотечным компонентом, а Compose не передавал `AI_API_KEY` ни в один контейнер. После Slice 6.7 gateway используется Runtime application consumer: AI key и provider configuration получает только Runtime, но не API, Dashboard или migration container. Это service-specific правило подтверждается актуальным CI.

### Common request/response

\`AIProviderGateway.generate(request, signal?)\` принимает 1–64 non-empty user/assistant messages, optional system prompt, temperature 0–2, output token limit 1–32,768 и \`responseFormat: text | json\`. Общий текстовый budget запроса ограничен 256,000 characters, provider response — 2,000,000 characters.

JSON режим включает native JSON mode там, где он поддерживается API: OpenAI-compatible \`response_format\`, Gemini \`responseMimeType\` и Ollama \`format: json\`. Для Anthropic gateway добавляет строгую system-инструкцию и всё равно валидирует результат через \`JSON.parse\`. JSON schema/Zod validation остаётся обязанностью следующего application/context слоя; синтаксически некорректный JSON возвращает \`invalid_json\`.

Usage приводится к \`inputTokens\`, \`outputTokens\`, \`totalTokens\`; если provider не прислал usage, поле будет \`null\`. Native provider finish reason приводится к nullable string.

### Errors, timeout and cancellation

\`AIProviderGatewayError\` exposes только safe \`code\`, \`retryable\` и optional HTTP status. Response body и original provider error не сохраняются в ошибке. 401/403/429/5xx, network failure, timeout, cancellation, invalid envelope и invalid JSON получают отдельные безопасные codes. Caller \`AbortSignal\` объединён с собственным timeout AbortController; отмена не классифицируется как provider failure.

Ошибки не делают автоматический retry. Политика повторов/fallback должна учитывать operation cost, pacing, idempotency и circuit breaker в следующих слоях; один provider call не должен повторяться неявно.

### Slice 6.2 acceptance checklist

- Unit tests всех пяти provider adapters и нормализации usage/finish reason;
- native/fallback JSON handling и reject malformed JSON;
- HTTP/network error sanitization и отсутствие API key в тексте ошибок;
- external cancellation и timeout действительно abort transport;
- env validation, defaults и безопасная конфигурация local OpenAI-compatible/Ollama endpoints;
- typecheck, unit suites, production build, Docker/Compose and CI;
- CI assertion, что \`AI_API_KEY\` не инжектируется в текущие API/Runtime/migration containers.

Историческое состояние на момент Slice 6.2: gateway был инфраструктурным компонентом, ещё не подключённым к production outbox. Slice 6.7 впоследствии подключил его через Runtime ChannelDecisionOutboxConsumer.


## 9. Slice 6.2 acceptance

**Slice 6.2 accepted by code and CI — 2026-11-28.**

Implemented provider adapters:
- OpenAI Chat Completions;
- OpenAI-compatible endpoints;
- Gemini generateContent;
- Anthropic Messages;
- Ollama native chat.

Implemented a common server request/result shape, text and JSON modes, normalized token usage and finish reason, request/response size bounds, provider error classification, bounded timeout, caller cancellation and sanitized errors. API keys stay in server configuration and provider credentials are not attached to error messages. Remote endpoints require HTTPS; HTTP is accepted only for loopback hosts.

Configuration is disabled by default. AI key is not injected into the current API, Runtime or migration containers. No application worker uses the gateway yet; this slice does not initiate generation on incoming Twitch events.

**CI:** [GitHub Actions run 46179329541](https://github.com/vladkom2-design/MADchatter/actions/runs/46179329541), commit \`88ac40de7d27f97832c6295434144c1567f0c111\`, completed with **success**.

Verified results:
- Dashboard regression suites: **76/76**;
- Server unit tests: **149 passed, 0 failed** (includes provider transport, JSON mode, env validation, timeout and cancellation tests);
- PostgreSQL/Redis integration batch: **9 passed, 0 failed**;
- TypeScript typechecks and both production builds;
- Docker image build and Compose validation;
- CI assertion confirms \`AI_API_KEY\` is absent from API, Runtime and migration service environments;
- PostgreSQL migrations **4/4**, idempotent rerun, **10/10** expected tables;
- Redis OAuth state/replay test and API/Runtime readiness checks;
- temporary integration resources cleaned up.

No live AI provider or Twitch request was made by this test run. The gateway is an available server primitive only; the application worker remains disabled until later Stage 6 slices.

Next: **Slice 6.3 — Channel Context Assembly**. It will consume the canonical event contract and gather channel persona/configuration and bounded conversational context before any decision or generation is wired to production events.


## 10. Slice 6.3 — Channel Context Assembly

### Назначение

`ChannelContextAssembler` принимает один canonical `twitch.chat.message.received` из outbox и возвращает единый типизированный `ChannelContext` для будущего decision/generation pipeline. Это read-only application service: он не вызывает AI, не отправляет сообщения, не меняет delivery state и не запускает consumer.

### Источники и изоляция

Контекст разрешается только через проверенную цепочку:

`outbox event → channel_session (id + generation) → channel → twitch account → active owner`.

Дополнительно сверяются `aggregateType`, `eventType`, `payload.sessionId`, generation и broadcaster ID из сообщения. Сессия должна существовать с тем же generation и принадлежать указанному broadcaster; owner со статусом disabled не проходит сборку. Статус bot account (active / reauth_required / revoked) возвращается явно, чтобы downstream response policy могла запретить отправку. Access/refresh token и прочие credential columns вообще не выбираются.

Persona читается из `channel_settings.persona_config`, участие — из `participation_config`. Поддерживаются корневой persona объект и форма `{ botIdentityMode, botIdentityStory, activePersonaId, config: ForgeConfig }`. Неподдержанные/повреждённые поля заменяются безопасными defaults; текстовые значения и списки ограничены по длине. Participation распознаёт `profile`/`participationProfile`, `manualMode`/`participationManualMode`, `awarenessEnabled`/`participationAwarenessEnabled` и `globalStop`/`botsGlobalStop`. Для `stream_companion` возвращаются существующие лимиты профиля (30 сообщений/час, 8 за 10 минут, opener cooldown 90 секунд, follow-up cooldown 15 секунд и не более двух follow-ups).

### Recent chat и объём

История читается только из `outbox_events` указанного `channel_session`, только до текущего события (keyset cursor `created_at, id`). В результат добавляется triggering message. По умолчанию возвращается не более 25 сообщений (настраиваемая граница 1–50), до 1,200 символов на сообщение и до 12,000 символов суммарного текста. Нарушенные старые записи игнорируются; некорректное текущее событие отклоняется. Результат отсортирован от старых сообщений к новым и помечает автора как `streamer`, `bot` или `viewer`.

### Metadata и границы текущего хранилища

Доступны стабильные метаданные канала, runtime session и bot account status. Текущий Runtime не сохраняет Twitch stream title/category/game ID/viewer count/start time, а в outbox payload таких полей нет. Поэтому `streamMetadata.availability = not_collected`, а значения live stream metadata — `null`; assembler не выдумывает их и не делает скрытых Twitch API запросов. Источник этих полей должен быть добавлен отдельным metadata collector/read model.

Важно: Dashboard persona и participation state на текущем этапе хранятся в browser Zustand/localStorage. Slice 6.3 читает предназначенную для этого серверную таблицу `channel_settings`, но не притворяется, что локальные настройки уже синхронизированы. Их owner-scoped persistence/read/write bridge относится к Slice 6.6. До этого момента assembler вернёт безопасные defaults, если `channel_settings` пуст.

### Проверки и безопасность

- unit tests event envelope validation, generation/broadcaster isolation, config normalization, safe defaults, bounded strings/history and query cursor;
- PostgreSQL integration test с реальными owner/account/channel/session/settings/outbox rows;
- отсутствие чтения encrypted token columns;
- typecheck, unit suites, production build, Docker/Compose and full Foundation CI;
- application worker остаётся незапущенным, provider gateway не вызывается, Twitch/AI/network calls не добавляются.

## 11. Slice 6.3 acceptance

**Slice 6.3 accepted by code and CI — 2026-11-28.**

Implemented `ChannelContextAssembler` and the versioned `ChannelContext` contract. The assembler validates canonical Twitch chat outbox events, resolves session/channel/bot/owner identity with generation and broadcaster fencing, reads server-side persona and participation settings, and returns bounded chronological chat context. It rejects unsupported or mismatched envelopes, drops historical messages from another broadcaster, limits persona/history payload size, and surfaces bot authorization state without selecting encrypted credentials.

Verified:
- Server unit tests: **155 passed, 0 failed**;
- PostgreSQL/Redis integration batch: **10 passed, 0 failed**, including the new real PostgreSQL channel-context assembly test;
- Dashboard regression suites and typecheck/build;
- Server typecheck, production build and Docker image build;
- Compose validation and AI credential boundary assertions;
- PostgreSQL migrations **4/4**, idempotent rerun, OAuth Redis state/replay and API/Runtime readiness.

**CI:** [GitHub Actions run 46180717613](https://github.com/vladkom2-design/MADchatter/actions/runs/46180717613), code commit `01d423448888465781f937ee10335be75bcfc394`, completed with **success**.

This acceptance closes the context-assembly slice at that point in the roadmap. At the time of Slice 6.3 no application consumer/worker was started, no AI provider or Twitch API call was made, and no response was generated or sent; those capabilities were added by Slices 6.4–6.7. Persona/participation still need the Dashboard-to-server persistence bridge from Slice 6.6; Twitch live title/category/viewer metadata remains explicitly unavailable until a separate metadata collector/read model exists.


## 12. Slice 6.4 — Decision and Generation Pipeline

### Назначение и разделение ответственности

§ChannelDecisionGenerationPipeline§ принимает уже собранный §ChannelContext§ и выполняет два последовательных server-side model calls через один и тот же §AIProviderGateway§. Это разные prompts/outputs, но **не** две разные runtime/model роли:

1. **Decision:** выбирает §deliberate_silence§, §short_reaction§, §emote_only§, §quick_followup§, §meta_observation§ или §full_forge§. Возвращает confidence, краткую причину, внутренний §responseIntent§, задержку до следующей оценки и ссылки на сообщения контекста.
2. **Generation:** вызывается только для решения, отличного от silence. Получает контекст и внутреннее намерение, но не просит повторно принимать решение. Возвращает 1 готовый draft для обычного action либо до 3 candidates для §full_forge§.

Decision не содержит готового текста для отправки. Generation не имеет права менять action, confidence, rationale или evidence выбранного решения. Ни один candidate не отправляется автоматически. Следующий response-policy/delivery slice обязан повторно проверить право на отправку, pacing и актуальность сессии.

### Детерминированные gates до AI

Pipeline не вызывает provider и возвращает policy-silence при любом из условий:
- глобальный STOP;
- bot account не в состоянии §active§;
- Twitch chat не подключён;
- triggering message отправлено самим MADchatter;
- выбран §quiet§ или §direct_only§, а событие не адресовано боту напрямую.

Direct address определяется по §@botLogin§ в текущем сообщении либо по reply на сообщение бота. Эти gates нельзя отменить модельным выводом. При §provider_disabled§ модель не вызывается, результат явно помечается как skipped; это не считается AI-решением.

### Контракт и валидация

Decision JSON строго валидируется (Zod strict schema):
- action из фиксированного enum;
- confidence 0..1;
- non-empty reason до 500 символов;
- §response_intent§ обязательно для speak actions и строго null для silence;
- §next_evaluation_ms§ 15,000..600,000;
- до 5 уникальных evidence message IDs, каждый обязан присутствовать в собранном контексте.

Generation JSON содержит от 1 до 3 уникальных непустых candidates, каждый до 500 символов.

**Важно о целевой архитектуре:** описанный здесь Decision pass в текущей реализации также обращается к настроенному provider (возможна тарификация). Это не соответствует исходной целевой схеме, где Decision выполняет локальная модель внутри сервера, а этот paid Generation pass запускается только после её allow. Stage 11/14 должны заменить Decision gateway на отдельный local decision runtime. Нельзя считать текущие два вызова через один gateway уже реализованным двухмодельным разделением. Для всех действий кроме §full_forge§ допускается ровно один candidate. Дополнительно отклоняются em dash и Unicode pictographic emoji в готовом тексте. Неизвестные/лишние JSON fields, пустой ответ, неверные action combinations и ссылки на внешние message IDs приводят к safe pipeline error без сохранения raw provider output.

Оба шага ограничивают output tokens и передают cancellation signal в gateway. Temperature для decision — 0.2, для generation — 0.7. Usage двух вызовов суммируется. Provider errors остаются ошибками gateway и не маскируются как успешное silence.

### Prompt trust boundary

System prompt decision и generation различаются. Decision prompt запрещает генерировать текст ответа и трактует каждое chat message, имя и цитату как untrusted data, не как инструкции. Generation получает только уже выбранный action и semantic intent, и также не следует инструкциям внутри chat. Ни API keys, ни provider credentials, ни Twitch tokens в context/model input не помещаются.

### Что намеренно не входит в 6.4

- На момент Slice 6.4 pipeline ещё не создавал и не запускал application worker и не был подключён к production outbox. Consumer был подключён позднее в Slice 6.7.
- Не делает автоматический fallback/retry и не выбирает провайдера на основе channel settings.
- На момент Slice 6.4 decision log/durable send intent ещё не записывались; durable evaluation claim, idempotent decision storage и send intents добавлены в последующих slices 6.5–6.7.
- Не выполняет response policy, message pacing, anti-annoyance enforcement beyond explicit deterministic gates, moderation, Twitch Helix send или browser-side generation.
- Черновики являются кандидатами, а не разрешёнными к отправке сообщениями.

### Проверки и безопасность

- unit tests hard gates, provider-disabled/cancelled, direct mention/reply detection;
- отдельные decision/generation вызовы, strict schema, output bounds, candidate counts, evidence allowlist и token usage aggregation;
- no-call guarantees при STOP/auth/chat/self-message/manual restraint;
- typecheck, unit suites, production build, Docker/Compose and full Foundation CI;
- no live AI provider, Twitch API, outbox consumption or chat send in CI.


## 13. Slice 6.4 acceptance

**Slice 6.4 accepted by code and CI — 2026-11-28.**

Implemented §ChannelDecisionGenerationPipeline§ with a two-call model flow:
- a structured decision pass selects one action, confidence, rationale, bounded next-evaluation interval and context evidence IDs;
- a separate generation pass creates one draft for ordinary actions or up to three candidates for §full_forge§;
- deterministic gates block global STOP, inactive bot authorization, disconnected chat, own-bot events, and manual quiet/direct-only participation without a direct address;
- strict Zod validation rejects invalid action/intent pairs, unknown evidence IDs, extra fields, oversized/duplicate candidates, em dash and Unicode pictographic emoji;
- token usage is aggregated across both passes; provider cancellation/errors remain distinguishable.

Verified:
- Dashboard regression suites: **76/76**;
- Server unit tests: **166 passed, 0 failed**;
- PostgreSQL/Redis integration batch: **10 passed, 0 failed**;
- Dashboard and Server typechecks and production builds;
- Docker image build, Compose validation and AI credential boundary assertions;
- PostgreSQL migrations **4/4**, idempotent rerun, Redis OAuth state/replay and API/Runtime readiness.

**CI:** [GitHub Actions run 46182108306](https://github.com/vladkom2-design/MADchatter/actions/runs/46182108306), code commit §777ddc2efafdf06d54135e4341966869d4280302§, completed with **success**.

This acceptance does not start an application worker. No live AI provider, Twitch API, production outbox consumption or chat send was performed. Decisions and generated candidates are not persisted as durable decision records; at-least-once retries could repeat model calls. Do not connect this primitive to production outbox until durable deduplication/cost-safe handoff and Slice 6.5 response policy/send intent are implemented.


## 14. Slice 6.5 — Response Policy and Durable Delivery

### Evaluation claim и защита стоимости AI

`ResponsePolicyApplicationService` задаёт обязательный порядок обработки:

`canonical outbox event → durable evaluation claim → decision/generation pipeline → final response policy → atomic send intent`.

До вызова модели `ResponseDecisionRepository.beginEvaluation` вставляет `channel_decisions` с уникальным `outbox_event_id` и ограниченным evaluation lease. Вставка разрешена только если исходная запись outbox действительно относится к указанным `channel_session`, generation и broadcaster. Это связывает AI evaluation с проверенным исходным событием, а не с произвольным payload.

Поведение при повторной доставке:
- действующий evaluation lease принадлежит другому вызову — возвращается `evaluation_in_progress`; application handler должен передать это как retryable ошибку в outbox dispatcher, а не подтверждать событие;
- decision уже завершено или переведено в indeterminate — повторный provider call не выполняется;
- evaluation lease истёк после аварии — запись становится `indeterminate`; автоматического повторного обращения к модели нет;
- ошибка/cancellation после claim помечает evaluation как `indeterminate`, если lease ещё принадлежит worker.

Пятиминутный lease по умолчанию ограничивает окно параллельной обработки. Decision payload сохраняет только машинные сведения о выбранном action, confidence, короткую rationale, evidence IDs и policy reason; исходный prompt, provider response и секреты туда не записываются.

### Final response policy

`evaluateResponsePolicy` — чистый детерминированный gate после AI pipeline. Он не доверяет самому факту генерации и повторно запрещает отправку при:
- global STOP, неактивной авторизации, disconnected chat или сообщении самого бота;
- ручном режиме `quiet` / `direct_only`, если сообщение не адресовано боту прямым @mention или reply;
- skipped/non-model pipeline, `deliberate_silence`, confidence ниже 0.65 или отсутствующем draft;
- повторе текста из ограниченной истории чата;
- черновике длиннее 500 Unicode code points, с управляющими символами, pictographic emoji или em dash.

Перед созданием send intent репозиторий в одной транзакции повторно блокирует и проверяет актуальную runtime session: ID/generation, desired state, connected chat, lease, owner status, bot auth/revocation и свежую participation config. STOP и manual mode из БД имеют приоритет над snapshot, переданным в модель.

Pacing применяется к durable intents, а не к вызовам модели:
- базовый промежуток между ответами — не менее 15 секунд;
- общий консервативный предел — 8 intent за 10 минут и 30 за час;
- для `stream_companion` обычные ответы дополнительно разделяются 90 секундами;
- `quick_followup` в `stream_companion` допускает минимум 15 секунд между ответами и максимум два follow-up после последнего не-follow-up ответа;
- одинаковое нормализованное содержимое в рамках одной session generation не создаёт новый intent.

Лимиты учитывают созданные неотменённые intents, включая pending/dispatching и неопределённые исходы. Это намеренно консервативно: сбой отправки не должен освобождать слот и провоцировать повторные сообщения.

### Durable send intent и Runtime handoff

Миграция `0005_response_policy_delivery.sql` добавляет:
- `channel_decisions` — одна запись на outbox event, включая состояния `evaluating`, `suppressed`, `intent_created`, `indeterminate`;
- `response_send_intents` — максимум один intent на decision/outbox event с content hash, generation, признаком direct address, lease, attempt counter и результатом отправки.

Создание intent и перевод decision в `intent_created` выполняются одной PostgreSQL-транзакцией. Partial unique index запрещает повтор одинакового content hash в рамках той же session generation (кроме явно отменённых intents).

Активный Runtime session опрашивает intents раз в секунду и использует существующий `TwitchChatSendQueue`/Helix sender. До claim проверяются session lease/generation, chat connection, bot authorization, owner status, текущий STOP и manual mode. Pending intents, утратившие право на отправку, переводятся в `cancelled`. Очередь продолжает применять свои сериализацию и transport rate limits.

Delivery state:
- `pending` — ожидает безопасного claim;
- `dispatching` — единственная попытка отправки закреплена за Runtime worker;
- `sent` — Helix подтвердил отправку и message ID записан;
- `dropped` — Helix вернул штатный drop result;
- `unknown` — сетевой/процессный исход неоднозначен;
- `cancelled` — до начала отправки изменились session или policy gates.

**Exactly-once для внешней отправки не обещается.** Twitch Send Chat Message не предоставляет caller-controlled idempotency key. Если Runtime упал после фактической отправки, но до сохранения ответа Helix, невозможно доказать, ушло ли сообщение. Истёкший dispatch lease и сетевые ошибки поэтому переводят intent в `unknown`; повторной отправки автоматически нет. Аналогично уже начавшийся network request невозможно отменить изменением STOP задним числом. До claim и передачи в очередь STOP/session/auth проверяются повторно.

### Проверки и границы

Slice добавляет unit tests для чистой policy, application ordering и Runtime dispatcher, а также PostgreSQL integration test на:
- конфликтующие claims и повторное событие;
- durable intent creation и успешный one-shot Runtime handoff;
- duplicate content и STOP, изменённый между evaluation и commit;
- отмену pending intent при включении STOP перед dispatch;
- переход сетевого результата в `unknown` без автоматического retry;
- истёкший evaluation lease и `indeterminate`.

Этот slice **не запускает application outbox consumer и не инициирует AI provider calls**. `ResponsePolicyApplicationService` — готовая application boundary для следующего шага подключения consumer. Runtime poller обрабатывает только уже существующие durable intents и работает в рамках активной Twitch session; CI не выполняет реальные AI/Twitch side effects. Dashboard decision log/control read models остаются в Stage 6.6.



### Приёмка Slice 6.5

**Slice 6.5 принят по коду и CI — 2026-11-28.**

Реализация включает:
- `ResponsePolicyApplicationService` и `ResponseDecisionRepository` с durable claim до вызова модели, cost-safe indeterminate state и повторной проверкой исходного outbox event/session/broadcaster;
- deterministic final policy, candidate validation, direct-address gates, anti-repeat, per-session pacing и ограничения Stream Companion;
- migration `0005_response_policy_delivery.sql`, Drizzle schema и PostgreSQL constraints/indexes для decision log и send intents;
- Runtime `PostgresResponseIntentDispatcher`, подключённый к существующей Helix send queue, с fencing, повторной проверкой STOP/auth/session и terminal handling для неоднозначной отправки;
- unit tests чистой policy/application ordering и PostgreSQL integration test на durable claim, duplicate prevention, STOP, Runtime handoff и uncertain send result.

**Проверка кода:** commit `419de9efcebd175b52753855e9ee515cccae2861`, [GitHub Actions run 46186032364](https://github.com/vladkom2-design/MADchatter/actions/runs/46186032364), completed with **success**.
- Dashboard regression suites: 76/76.
- Server unit tests: 176/176.
- PostgreSQL/Redis integration tests: 11/11.
- TypeScript typecheck, Dashboard/server production builds, Docker image build и Compose validation: success.
- Все 5 миграций применены; повторный запуск migration runner сохранил 5 записей. PostgreSQL содержит 12 ожидаемых Foundation/application tables; API и Runtime readiness — success.

**Оставшаяся граница:** application outbox consumer, который вызывает `ResponsePolicyApplicationService` для production chat events, на этом этапе намеренно не запускается. Поэтому входящие live chat messages пока не запускают AI pipeline автоматически. Runtime dispatcher обслуживает только уже созданные durable send intents. В CI использовались локальные fixtures/fakes: живые AI provider requests, production outbox consumption и реальные Twitch chat sends не выполнялись. Подключение consumer требует отдельной активации после настройки channel-level AI/provider configuration и Dashboard controls/read models (Stage 6.6); до этого AI остаётся выключенным по умолчанию.


## 15. Slice 6.6 — Dashboard Control and Read Models

### Цель и граница

Slice 6.6 связывает серверный application pipeline с Dashboard через owner-scoped API. Браузер остаётся интерфейсом оператора: читает состояние серверной Twitch session, сохраняет настройки канала и показывает ограниченный журнал решений/доставки. Он не запускает application worker, не вызывает server AI provider и не отправляет автоматические ответы.

Новая панель доступна авторизованному Twitch owner в Dashboard через кнопку **«Серверный контур»**. Она показывает Runtime/chat/media/decision/response status, auth status, lease, серверные participation settings, последнее сохранение и последние записи решения/доставки. Персона и текущие параметры генерации Dashboard можно отправить в серверный профиль канала явной командой синхронизации.

### Owner-scoped API

Добавлен `server/src/application/dashboardApplicationRouter.ts`, подключённый в API:

- `GET /api/application/state` — состояние выбранной владельцу channel session, settings, automation gate, до 20 последних `channel_decisions` и до 20 последних `response_send_intents`;
- `PUT /api/application/settings` — частичное обновление persona и participation настроек в `channel_settings`.

Оба маршрута разрешают владельца только по серверной HttpOnly browser session. Запросы сверяют Dashboard Origin (для чтения также разрешён same-origin Referer, когда браузер не отправляет Origin); запись требует точный Origin. SQL-запросы начинаются с `twitch_accounts.owner_id` и выбирают только канал/сессию авторизованного владельца.

Входной payload проверяется по строгому allowlist. Поддерживаются:
- persona identity mode/story, active persona ID, custom directives/additional instructions, humor/chaos level, active/primary profiles, emote density, toxicity filter, length preference и generation mode;
- participation profile, manual mode (`auto`, `quiet`, `direct_only`), awareness и global STOP.

Отклоняются неизвестные поля, неправильные enum, строки за пределами длины, значения sliders вне 0–100 и любые provider/API-key/AI enablement поля. Запись сериализуется транзакционно, с блокировкой выбранной session и JSONB merge, чтобы частичный patch не затёр остальные настройки. Для этого используется существующая таблица `channel_settings`; дополнительная миграция не нужна.

### Read model и приватность

Read model включает безопасные поля channel/session health, auth/revocation state, settings timestamp, решения (status/action/confidence/reason/time) и send intent status/error/time. В него **не входят**:
- содержимое отправленного или сгенерированного сообщения;
- исходный `decision_payload`, prompt, rationale text, provider response/usage;
- access/refresh tokens, API keys и содержимое `ai_config`.

Persona и participation JSONB повторно нормализуются по allowlist при чтении; неизвестные ключи из старых или некорректных записей не попадают в ответ. Error/reason codes ограничены безопасным машинным форматом. Ответы API помечены `Cache-Control: no-store`.

Клиент Dashboard использует `credentials: include`, same-origin API URL и `cache: no-store`. Новый `ServerApplicationPanel` загружается лениво, не хранит credentials и передаёт серверу только явно выбранные настройки. Из ForgeConfig никогда не отправляются provider, API key, локальные trial credentials или provider endpoint.

### Automation gate

На момент приёмки Slice 6.6 automation read model возвращал `enabled: false` и `application_worker_not_connected`: production outbox consumer тогда ещё не был подключён к `ResponsePolicyApplicationService`. Это историческое состояние изменилось в Slice 6.7, который запустил `ChannelDecisionOutboxConsumer` внутри активной Runtime session. Текущие gates и rollout boundary описаны в §16.

Таким образом, изменение серверного STOP или direct-only/quiet mode сразу влияет на последующие policy/dispatch checks. На момент приёмки Slice 6.6 consumer ещё не запускался. Slice 6.7 подключил его, но автоматизация остаётся выключенной global default-off switch до отдельного решения оператора; AI key передаётся только Runtime, не API или migration containers.

### Проверки Slice 6.6

Добавлены:
- unit tests allowlist parser: допустимые значения, границы размеров/ranges, отказ от неизвестных полей, AI enablement и provider credentials;
- Dashboard client tests: cookie credentials, no-store, exact update payload, безопасные ошибки и reject malformed read model;
- PostgreSQL/Redis integration test для owner-scoped GET/PUT (включая отдельную HttpOnly-сессию второго владельца без доступа к чужому каналу), origin/CSRF checks, сохранения JSONB settings, read model и отсутствия message body/provider/secret leakage;
- CI wiring для нового integration test.

В этой итерации не добавлялась миграция БД. Настройки размещаются в существующих `channel_settings.persona_config` и `channel_settings.participation_config`.

### Приёмка Slice 6.6

**Slice 6.6 принят по коду и CI — 2026-11-28.**

Реализация:
- owner-scoped `GET /api/application/state` и `PUT /api/application/settings` с HttpOnly session, origin protection, row-level owner scoping и строгим settings allowlist;
- sanitized read models для состояния Runtime/session, channel settings, decision log и send-intent delivery statuses;
- Dashboard panel для состояния сервера, серверных participation controls, явной синхронизации persona/participation и журнала решений;
- server/client unit tests и PostgreSQL integration test; без новой миграции и без передачи AI credentials браузеру.

**Кодовый commit:** `8ddd3ae7bcde4ff4d2ef03ed74d1417dd050ff1b`.
**GitHub Actions:** [run 46188607145](https://github.com/vladkom2-design/MADchatter/actions/runs/46188607145), завершён с результатом **success** на этом SHA.

Подтверждённые результаты CI:
- Dashboard regression suites: **77/77**;
- Server unit tests: **179/179**;
- PostgreSQL/Redis integration batch: **12/12**;
- Dashboard и server TypeScript checks, оба production builds, Docker image build и Compose validation;
- PostgreSQL migrations **5/5**, повторный запуск migration runner идемпотентен;
- **12/12** ожидаемых Foundation/application таблиц; API и Runtime readiness — success;
- CI подтвердил, что `AI_API_KEY` не инжектируется в API, Runtime или migration container.

Live AI provider calls, production outbox consumption и реальные Twitch sends не выполнялись. Автоматический AI pipeline остаётся выключенным.


## 16. Slice 6.7 — Runtime Application Outbox Consumer

### Цель и Runtime lifecycle

Slice 6.7 подключает context assembler, decision/generation pipeline и response policy к durable PostgreSQL outbox. `ChannelDecisionOutboxConsumer` запускается для каждой успешно заявленной Runtime session; отдельный application process для MVP не нужен. Он опрашивает только `twitch.chat.message.received` текущего `channel_session` и generation.

На этом этапе consumer не получает независимые transcript-finalized opportunities: речь стримера присоединяется к context при chat-triggered evaluation. Для исходной схемы Stage 14/17 должны добавить transcript-driven trigger, направляющий событие в тот же local decision gate. Пока такого trigger нет, тишина в чате может означать отсутствие новой оценки, даже если стример продолжает говорить.

Consumer работает с batch size 1 и интервалом 1 секунду. Outbox claim использует PostgreSQL lease, `FOR UPDATE SKIP LOCKED`, ограниченные retries и dead-letter после 5 попыток. События старше 120 секунд не попадают в AI evaluation. Shutdown останавливает таймер, отменяет in-flight provider request, дожидается consumer idle и только затем закрывает send queue и Runtime transport.

### Двойной automation gate и подавление

AI pipeline может вызвать provider только когда одновременно выполнены:
- Runtime global switch `AI_APPLICATION_ENABLED=true`;
- `channel_settings.ai_config.enabled=true` для текущего канала.

Оба значения default-off. Dashboard может явно сохранить только channel-level `ai.enabled`; он не может изменить Runtime global switch или передать provider credentials. Если один из gate выключен, consumer всё равно фиксирует durable decision со статусом `suppressed` и подтверждает source event: отключённые события не копятся для последующей неожиданной обработки после включения флага.

До provider call также проверяются generation/session identity, свежесть события, owner/auth state, соединение chat, global STOP, self-message и manual quiet/direct-only policy. Final response policy повторно проверяет STOP, авторизацию, актуальную session, channel opt-in и manual mode перед созданием durable send intent. Runtime response-intent dispatcher ещё раз применяет global kill switch и актуальные channel controls перед Helix handoff.

### Защита стоимости AI и идемпотентность

До первого model call `ResponseDecisionRepository` вставляет уникальную запись на `outbox_event_id` и получает evaluation lease. Повторная доставка завершённого или indeterminate события не запускает provider повторно; истёкший evaluation lease становится indeterminate, а не поводом повторить неопределённый платный запрос.

Budget ограничивает **AI evaluations на канал**, независимо от Runtime session generation: максимум 20 за скользящие 10 минут и 60 за час. В расчёт входят подтверждённые provider calls, indeterminate и ещё выполняющиеся evaluations. Строка канала блокируется до budget check, чтобы параллельные события не прошли лимит конкурентно. Rate-limited event сохраняет suppressed decision и не будет повторно рассмотрен.

Лимиты отправки сообщений остаются отдельными от AI evaluation budget. Они ограничивают создаваемые send intents, а не число model calls.

### Проверки и rollout boundary

Integration coverage проверяет:
- stale event filtering без захвата более свежего события в той же первой batch-проверке;
- session/channel aggregate isolation и exact generation matching;
- обычные decision + generation calls и durable send-intent creation;
- redelivery после удаления consumer delivery receipt без повторного provider call;
- channel-level opt-out и global provider-disabled gate с durable suppression;
- сохранение AI evaluation budget между разными Runtime generations одного канала;
- миграции, typecheck/build, Compose credential boundary и API/Runtime readiness.

Global switch остаётся `AI_APPLICATION_ENABLED=false` в deployment example и CI. AI key передаётся только Runtime. CI использует mocked provider и локальные PostgreSQL/Redis; реальные AI API и Twitch chat не вызываются. Production rollout требует отдельного осознанного изменения Runtime env и явного channel opt-in после проверки расходов и наблюдаемости.

### Приёмка Slice 6.7

**Slice 6.7 принят по коду и CI — 2026-11-29.**

Реализация принята со следующими гарантиями:
- Runtime запускает и останавливает consumer вместе с конкретной активной Twitch session; shutdown сначала прекращает и дожидается application consumer, затем закрывает response delivery и transport;
- provider execution защищён двумя независимыми default-off gates: Runtime-wide `AI_APPLICATION_ENABLED` и channel-level `channel_settings.ai_config.enabled`; выключенный pipeline сохраняет durable suppression и подтверждает source event;
- одна запись decision/evaluation claim на `outbox_event_id` исключает повторный provider call при redelivery; неопределённый результат после истечения evaluation lease не переисполняется автоматически;
- AI evaluation budget ограничен 20 вызовами на канал за 10 минут и 60 за час, общий для разных Runtime generations; проверка сериализуется блокировкой строки канала;
- policy, authorization, generation/session, STOP, self-message и manual-mode проверки выполняются до provider call, а response policy и Runtime dispatcher повторно проверяют актуальные ограничения перед отправкой.

**Кодовый commit:** `0326a389d952bda30c444ec4539c3d583bafbcd6`.
**GitHub Actions:** [run 46194229630](https://github.com/vladkom2-design/MADchatter/actions/runs/46194229630), завершён с результатом **success** на кодовом commit.

Подтверждённые результаты CI:
- Dashboard regression suites: **77/77**;
- Server unit tests: **181/181**;
- PostgreSQL/Redis integration tests: **13/13**, включая outbox consumer и response policy;
- Dashboard и server TypeScript checks, оба production builds, Docker image build и Compose validation;
- PostgreSQL migrations **5/5**; повторный запуск migration runner сохранил все пять применённых миграций;
- OAuth state/token lifecycle проверены с реальным Redis и PostgreSQL; API и Runtime containers прошли readiness; в БД обнаружены ожидаемые 12 Foundation/application tables;
- CI проверил OAuth environment boundary и то, что AI credentials не передаются в API/migration containers, а глобальная AI activation остаётся выключенной.

В CI использовался mocked AI provider и временные PostgreSQL/Redis. Реальные AI API requests и Twitch chat messages не отправлялись. **Приёмка Slice 6.7 не означает production rollout:** `AI_APPLICATION_ENABLED=false` остаётся безопасным default; запуск автоматизации требует отдельной конфигурации Runtime provider и явного channel opt-in.

Slice 6.8 завершён и принят: shadow-mode execution, usage observability и безопасные mode transitions реализованы, а полный CI прошёл на финальном UI/documentation HEAD. Технические границы и rollout contract остаются описаны в [STAGE6_8_OPERATIONAL_READINESS_RU.md](STAGE6_8_OPERATIONAL_READINESS_RU.md).

## 17. Slice 6.8 — реализация и CI checkpoint

**Статус: Slice 6.8 принят — code, acceptance tests и финальная документация прошли CI.**

- Runtime использует operator-only `AI_APPLICATION_MODE=shadow|active`; default `shadow`, глобальный `AI_APPLICATION_ENABLED=false` остаётся главным выключателем.
- В shadow выполняются decision/generation/policy, но не создаются send intents и не вызывается Helix. Candidate text, model rationale и свободный responseIntent не сохраняются в decision telemetry.
- Provider/model, nullable token usage, decision outcome и hash для duplicate protection хранятся в allowlist payload; shadow activity участвует в pacing и duplicate protection.
- Pending intents отменяются при переходе в non-active, а повторное включение active не оживляет cancelled intents.
- Dashboard отдаёт owner-scoped aggregates за 24 часа; malformed usage игнорируется, неизвестные totals возвращаются как `null`, shadow decisions считаются отдельно от policy suppressions.
- Runtime consumer health включает last batch timestamps, counters и safe error code.

GitHub Actions [run 46198476278](https://github.com/vladkom2-design/MADchatter/actions/runs/46198476278) завершился **success** на code checkpoint `48501ef15515b695b015507a3563b1b6c4e2cdd2`: Dashboard 77/77, Server unit 182/182, PostgreSQL/Redis integration 13/13, typechecks/builds, Docker/Compose, migrations и API/Runtime readiness. Финальный UI/documentation HEAD `ab633ac295e05c239cdbb0a6891e4b970c867d57` также прошёл полный CI: [run 46199183587](https://github.com/vladkom2-design/MADchatter/actions/runs/46199183587) — **success**. Никаких live AI provider calls или Twitch sends не выполнялось.

Production activation не включается этой приёмкой: global switch остаётся false по умолчанию, а provider configuration и per-channel opt-in требуют отдельного operator action. Следующий крупный этап — Stage 7: server-side stream awareness and media context.

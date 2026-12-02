# Stage 10.1 — Product AI Entry-Point Inventory

Дата аудита: **2026-12-02**  
Рабочая ветка: **feature/server-foundation**  
HEAD до архитектурного уточнения: **0c09c2f12bdac8f5af7887db2fd893a7be52dcdb**  
CI для HEAD до уточнения: [GitHub Actions #274 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46778972587)

Статус: **Stage 10.1 inventory принят; runtime-код не менялся.** Stage 10.2 API/data contracts также принят как documentation deliverable: [STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md), [CI #46789176227 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227).

---

## 1. Цель и подтверждённые границы

Stage 10.1 фиксирует фактическую реализацию перед миграцией: где возникает событие, кто собирает контекст, где выполняется модельный запрос или deterministic policy, где сохраняются результаты и каким путём выполняется side effect.

Целевой продуктовый runtime:

- один собственный Twitch-канал оператора;
- одна настроенная Twitch bot identity;
- server-owned provider credentials, AI calls, decision loops, context assembly, memory, policy, jobs and delivery;
- frontend как UI настроек, ручных действий, подтверждений и наблюдаемости.

**Не входит в целевой server scope:** Multi-bot/ensemble coordination, Kick и Joystick adapters. Browser-only реализации этих направлений — legacy-код для последующей de-scope/retirement работы, а не перечень функций, которые надо портировать.

**Streamlink:** для данного сценария используется на собственном канале и на собственный риск оператора, согласно разъяснению Twitch Support, переданному оператором. Отдельное предварительное разрешение Twitch/legal-clearance не является migration gate. Media flags сохраняют default-off как явный operator opt-in; owner-channel binding и запрет обхода access/authentication protections остаются обязательными.

## 2. Главный архитектурный вывод

У проекта уже есть server-owned Twitch ingress, EventSub/Helix session и durable outbound sender. Но значительная часть browser продуктовой логики всё ещё принимает решение о том, **нужно ли отвечать, какой контекст использовать, какой текст сгенерировать, когда повторить попытку и какую память обновить**.

Текущая browser последовательность для AutoForge в упрощённом виде:

~~~text
Twitch chat via server EventSource
    -> browser App.tsx incoming-chat processing
    -> browser mention / sentiment / room / participation / R34L updates
    -> useAutoForge cadence + deterministic gates
    -> browser context assembly
    -> autoforgeDecide() via browser provider SDK
    -> confidence / cooldown / repetition / rule checks
    -> generateChat() for full_forge, where needed
    -> local ranking and UI/decision history updates
    -> platformSend()
    -> Twitch send request enters existing server durable sender
~~~

Получается смешанная архитектура: **server ingress + browser intelligence + server delivery**. Это отличается от целевой модели, в которой decision/generation/policy/context/memory тоже принадлежат серверу.

Серверный application pipeline уже существует отдельно:

~~~text
Twitch EventSub
    -> durable outbox
    -> ChannelDecisionOutboxConsumer
    -> ChannelContextAssembler
    -> ChannelDecisionGenerationPipeline
    -> response policy
    -> durable send intent / Runtime sender
~~~

Но этот pipeline пока обрабатывает Twitch chat message events и использует один Runtime-configured AIProviderGateway для обоих этапов: decision call и generation call. Отдельного local decision model runtime нет; transcript добавляется к chat-triggered context. Это нельзя считать целевой двухмодельной схемой или полной заменой browser AutoForge.

### 2.1 Закреплённая целевая схема live AI

Целевой поток вынесен в [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md): server EventSub chat + server-side Streamlink/FFmpeg/local faster-whisper transcript → bounded combined context → **local server decision model** → если silence — завершить без paid API/frame/send; если отвечать — one-shot screenshot → **paid generation model** с chat + transcript + frame → deterministic response policy → durable Twitch sender. Local model не видит screenshot и не пишет финальный текст. Paid model не принимает решение о необходимости ответа.

Важно различать faster-whisper и local decision LLM: первый уже реализован как speech-to-text, второй пока отсутствует. Также текущий Stage 6 pipeline использует configured provider для decision и generation; это промежуточная реализация, которую необходимо заменить в Stage 11/14. Auto decision triggers должны поступать как от chat messages, так и от новых transcript segments; независимый transcript driver сейчас отсутствует.

## 3. Обозначения состояния

| Метка | Значение |
| --- | --- |
| **Browser-only** | Trigger/orchestration, provider call или authoritative state остаются в браузере |
| **Partial / split** | Часть функции уже работает на сервере, но product parity/source of truth ещё смешанные |
| **Server foundation** | Серверная реализация существует, но это не обязательно полная UI/product parity |
| **Deterministic** | Функция не требует LLM; на сервер переносится её state/logic, а не превращается в provider call |
| **Legacy / retire** | Не является целевой функцией server MVP; не портировать |

## 4. Инвентарь продуктовых потоков

### 4.1 Генерация, принятие решений и ответы

| Flow | Trigger и UI | Текущая реализация / provider | Context, storage и side effects | Состояние / целевая миграция |
| --- | --- | --- | --- | --- |
| Manual Forge generation | Ручной Forge в TheForge / ForgeLayout, включая Forge hotkey/event | TheForge вызывает generateChat() из src/lib/ai.ts. Browser SDK: Gemini, OpenAI-compatible, Anthropic; Friend Trial переписывает OpenAI-compatible request на внешний Worker | Stream metadata, recent chat, current transcript, visual tags/screenshot, long-term/pinned/Golden Memory, user Forge config, persona, R34L, emotes. Variants и history попадают в Zustand UI state; отправка выбранного варианта идёт отдельным manual send path | **Browser-only generation / server sender.** Перенести generation/job/result persistence на server; оставить UI для запроса, просмотра, редактирования и подтверждения |
| Refine suggestion | Пользователь выбирает вариант и запускает Refine | TheForge вызывает refineSuggestion() из src/lib/ai.ts; отдельный provider request | Вход: исходная suggestion, refinement type, custom instruction, stream metadata и R34L context. Результат обновляет variant в Zustand; отправка не происходит автоматически | **Browser-only.** Server-side refinement job с тем же owner/provider/budget/context contract, что и Forge |
| Variant ranking | После generation кандидаты оцениваются и сортируются; пользователь видит варианты | rankVariants() в src/lib/ai.ts; ranking является локальной/deterministic операцией, а не отдельным provider call | Ранжируются сгенерированные candidates и их metadata; результат влияет на порядок карточек/выбор варианта | **Deterministic.** Перенести в server application layer рядом с generation; не создавать отдельный LLM call без отдельного обоснования |
| Vision / screenshot interpretation | Capture/visual UI, ручной или автоматический снимок, а также image-assisted generation | Browser ForgeLayout выполняет getDisplayMedia/canvas capture и вызывает visionRequest()/generateVisionContext() из src/lib/ai.ts. Отдельный vision provider может быть text provider либо Ollama | Скриншот/кадр, stream context, user-selected vision provider/model; visual tags/snapshot/history хранятся в browser state и используются Forge/AutoForge | **Split, with legacy browser capture.** Server Stage 7.4 уже умеет one-shot frame capture из собственного Twitch stream перед server provider call. Перенести оставшиеся vision jobs/context на server; browser/OBS capture не сохранять как целевой stream path |
| AutoForge decision loop | Auto-check cadence, due deadline, force-check, direct mention, некоторые voice/interaction events; AutoForge HUD/Core controls | useAutoForge() в src/hooks/useAutoForge.ts; autoforgeDecide() из src/lib/ai.ts вызывает browser provider | Контекст собирается в browser: stream metadata, chat, activity, mentions, thread, participation, Room Model, perception, transcript/visual tags, memories, R34L, sentiment, goal/self-performance, bot identity and config. Результаты/decision log/events/usage обновляют Zustand и channel snapshot | **Browser-only orchestration.** Основной Stage 14 flow: server-owned cadence/trigger processing, context, decision, policy, cancellation and audit for one bot |
| AutoForge response generation | Следует за решением full_forge; часть action types могут использовать готовый action payload | useAutoForge() импортирует generateChat() и rankVariants() из src/lib/ai.ts | Recent chat, transcript, stream data, long-term/pinned/Golden memory, screenshot/vision, persona/config, rules/R34L and other browser context. Затем применяется response/cooldown/repetition/confidence logic | **Browser-only generation / server sender.** Перенести вместе с decision pipeline; не оставлять два независимых генератора/decision loops после cutover |
| AutoForge briefing | Пользователь открывает report/briefing surface и запрашивает сводку | generateAutoForgeBriefing() из src/lib/ai.ts | Последние bounded AutoForge events, stream metadata; выдаёт narrative briefing. Event log/report data сейчас browser-owned | **Browser-only.** Server read model + briefing job; event history должна иметь server source of truth |
| Smart Replies | Incoming chat event с явным @mention или платформенным reply-target; Smart Replies UI chips/shelf | App.tsx вызывает handleIncomingDirectMentions(); directMention.ts классифицирует событие и DirectMentionCoordinator делает dedupe/rate guard/cancellation; mentionHandling.ts запускает generateSmartReplies() из smartReplies.ts; тот использует generateChat() | Вход: message id, username/text, channel/platform/session revision, bot username, reply evidence; generator добавляет provider, memory, director notes, R34L, sentiment, anti-repetition and emotes. Suggestions/loading/notice/retention живут в Zustand; UI в MobileSmartReplyShelf и ForgeLayout | **Browser-only generation / server Twitch sender.** Перенести mention event handler, request lifecycle, generation, dedupe/rate limits and retained suggestions на server; UI остаётся клиентом |
| Manual / event-driven self-sabotage dialogue | Easter-egg/shortcut trigger и SelfSabotageHUD operator controls | selfSabotage.ts вызывает generateChat() для dialogue packets; selfSabotageCore.ts управляет deterministic state machine/watchdog/delays; затем getPlatformSendFn() отправляет scripted lines | Текущий механизм собирает participants из legacy bot roster и single-bot session; хранит transient state/timeline/analytics in memory/store; использует stream/chat context and persona directives | **Out of target server MVP.** Не переносить multi-bot dialogue. Удалить/деактивировать legacy flow при frontend cutover; single-bot redesign возможен только отдельной product scope, не входит в текущий parity acceptance |

### 4.2 Memory, context и learning

| Flow | Trigger / implementation | Provider use | Data and side effects | Состояние / целевая миграция |
| --- | --- | --- | --- | --- |
| AutoMemory extraction | useAutoMemory() запускает extraction loop по config interval, достаточному объёму новых chat/audio signal и cursor; затем отдельный decay cycle | extractMemories() в src/lib/memoryEngine.ts использует browser SDK для выбранного provider. Есть priority/timeout/cancel через browser aiScheduler | До 50 последних сообщений, bounded audio transcript, stream metadata, top existing memories/jokes, profiles and AutoMemoryConfig. Результаты применяются через applyExtractionResults() в IndexedDB: memories, profiles, jokes, personality, extractionLog. Дальше обновляется store/UI | **Browser-only provider + browser-authoritative persistence.** Stage 12: server-owned extraction, repositories, retrieval, lifecycle, scope isolation and resumable IndexedDB import |
| Manual memory management | MemoryPanel: add/edit/remove/pin/Golden/clear/export/import | CRUD сам по себе deterministic; модель не вызывается на каждый UI action | memoryStore.ts: channel-scoped IndexedDB CRUD. Отдельно в Zustand хранится LTM, pinned memories, Golden pointer and Director Notes | **Browser-only state.** Перенести CRUD/read model и audit на server, сохранить понятный UI и data export/import |
| Memory retrieval / prompt assembly | Forge, AutoForge, Smart Replies читают память перед generation | Не отдельный provider call: retrieveRelevantMemories()/formatMemoryContext() формируют prompt context | Long-term memories, profile, jokes, pinned/Golden memory, director notes, anti-repetition. Retrieval и boost/update side effects сейчас browser-side | **Browser-only context assembly.** Сервер должен собирать bounded memory context по каноническому scope до provider call |
| Room Model and Moment detection | useRoomModel() binds to channel/session, ticks RoomModelEngine примерно раз в секунду; incoming chat/audio/vision/platform notes попадают через App/Forge handlers | RoomModelEngine в src/lib/roomModel.ts — deterministic. Отдельный sparse generateMomentSynthesis() используется лишь для закрытых значимых moments с общим AI enrichment budget | Volatile room state/moments в runtime store; компактные snapshots архивируются по channel через channelStore.ts. Synthesis обновляет semantic fields и usage | **Deterministic browser engine + optional browser LLM enrichment.** Перенести engine/state/timers/ingestion на server; sparse synthesis через server provider gateway |
| Episodic Memory | useEpisodicMemory() ticks closed moments into episodes; retrieval собирает bounded episode context для AutoForge | generateEpisodeSynthesis() вызывается редко для значимых closed episodes; не является основным realtime decision call | Episodes сохраняются в per-channel channelStore snapshot; bounded retained/compacted/archive lifecycle. AutoForge читает buildAutoForgeEpisodicContext() | **Deterministic browser engine + sparse browser LLM enrichment.** Stage 12 server persistence/retrieval, synthesis and lifecycle |
| R34L channel-style learning | App.tsx incoming human chat chokepoint вызывает noteR34lObservation() один раз после фильтрации own-bot echoes; AutoForge/Forge разрешают prompt adaptation | Нет отдельного provider call на каждое сообщение. r34lLearning.ts, lifecycle and adaptation — deterministic filtering/statistics/decay/context | Per-platform/channel profile и freeze/enable controls в persisted Zustand; live session profile volatile. resolveCurrentR34lAdaptation() добавляет prompt block в generation | **Deterministic browser learning.** Stage 16: server ingestion, provenance, persistent profile, decay, preview/reset/export/delete/rollback |
| Channel learning / self-performance / participation / sentiment / repetition | Incoming chat, successful sends, cooldown and decision loop update policies and summaries | Deterministic calculations; используются как gate/context, а не как самостоятельная LLM операция | Zustand/channel snapshot хранит profiles/outcomes, stats, sentiment, goal evaluation, sent history and participation preferences; некоторые runtime ledgers transient | **Deterministic browser-owned support logic.** Зафиксировать server ownership и источники evidence; переносить вместе с AutoForge/Rules, не заменять эти расчёты отдельными LLM calls |
| Stream Companion policy | Browser streamCompanion.ts / streamCompanionRuntime.ts получают human chat, transcript/visual evidence, controls, receipts and shared pacing | Deterministic; provider call выполняется через AutoForge при появлении допустимой opportunity, а не самой policy | Evidence ledger, budgets/cooldowns, event floors, STOP/manual quiet/direct-only, cancellation tickets and UI receipts. Сейчас policy/driver остаются в browser | **Browser-only policy/driver; media server partial.** Stage 17: independent server opportunity driver; reuse common server decision/policy/sender pipeline |

### 4.3 Media, voice и дополнительные provider операции

| Flow | Trigger / UI | Текущий путь | Состояние / целевая миграция |
| --- | --- | --- | --- |
| Server Stream Awareness / Media Worker | Server Runtime sees active own channel metadata/session; media flags are explicit opt-in | Accepted Stage 7.4: server Streamlink + FFmpeg, local faster-whisper, bounded timestamped transcript and one-shot frame provider. Raw PCM/JPEG are transient and not persisted. Transcript/frame currently join application context when a chat event triggers consumer | **Media foundation accepted, decision architecture incomplete.** faster-whisper is STT only; Stage 11/14 must add a separate local decision LLM. Stage 17 must make transcript segments independent decision opportunities. Screenshot belongs only to paid generation after positive local decision |
| Browser Deepgram transcription | User starts microphone/screen-audio capture in Forge UI | useDeepgramTranscription.ts records MediaRecorder audio and opens browser WebSocket to Deepgram using browser Deepgram API key; transcript goes to browser store | **Legacy browser STT/provider path.** Server media worker is intended owner-channel stream path. Remove direct Deepgram key/provider socket after browser STT path is retired; mic-only use needs separate explicit product decision |
| Browser Whisper / Voice Commands | Voice command UI captures mic audio, segments it with MediaRecorder/VAD, then transcribes | whisper.ts uses browser transformers ONNX Whisper (WebGPU/WASM); useVoiceCommands() parses recognized text through deterministic voiceCommands parser and triggers UI actions | **Browser compute and audio ingress.** Voice commands are not an LLM conversation flow. If retained, keep microphone permission/capture as client input but move transcription to server or explicitly document an allowed local-only exception; do not make browser Whisper an unnoticed mandatory runtime |
| Browser screen/window capture | ForgeLayout Capture control uses getDisplayMedia(video+audio), canvas/frame crop and optional screen-share audio transcription | Frames/visual tags and audioTranscript remain browser-fed context for Forge/AutoForge; not the Stage 7.4 Streamlink source | **Legacy path conflicting with target owner-stream capture design.** For the configured Twitch stream, use Stage 7.4 server capture. Manual image upload, if retained as a distinct user feature, must have a separate upload/context contract; don't preserve recurring browser screen capture as the authoritative live Twitch source |
| Local Bridge | Optional Local Bridge panel connects to separate local Python process over loopback HTTP/SSE using a user-pasted local token | Local Bridge may capture Twitch/Kick Direct Stream via local Streamlink/FFmpeg/faster-whisper or Windows WASAPI system audio, then appends final transcript to the same browser audioTranscript store | **Optional local-PC alternative, not target server runtime.** It duplicates the server stream-media route for Twitch and consumes local PC resources. Treat as legacy/optional input utility; don't use it as the server AI/media source of truth. System-audio support is a distinct local input and must not silently replace the own-channel server capture |
| TTS output | AutoForge/manual output can be spoken; TTS settings in UI | Web Speech API plays in browser; ElevenLabs path sends direct POST to ElevenLabs from browser with ElevenLabs API key stored in persisted app Zustand | **Split.** Audio playback belongs on client, but ElevenLabs credential and synthesis request should be server-owned if cloud TTS remains in product. Web Speech may remain an explicit local output fallback, not an AI decision runtime |
| Friend Trial provider transport | User activates Friend Trial from Settings with URL/site key/invite/Turnstile | Browser creates trial session against external Worker, stores opaque session token in sessionStorage, and rewrites OpenAI-compatible call to Worker /trial/chat. The Groq provider key is held by external Worker | **Excluded from native server provider control plane.** Retire Friend Trial at frontend cutover unless separately approved as a distinct external entitlement integration. Groq/OpenAI-compatible generation remains possible only as a normal paid provider configured with the owner's own key |
| Provider setup / connection tests | SettingsPanel provider selector, key editor, custom /models lookup, test connection, Ollama health | keys.ts localStorage + customProvider.ts browser fetches directly to selected endpoint; SettingsPanel owns editor and calls saveKeys() | **Browser-owned credentials/control plane.** Stage 11 must move provider/model/credentials server-side and return only safe metadata/health. No provider key should be sent to frontend read model or browser bundle |
| Provider scheduling / telemetry | Every browser AI operation submits to aiScheduler | Browser scheduler prioritizes interactive/autonomous/background, serializes local Ollama, preempts/cancels lower priority work, times out requests and holds only an in-memory metrics history. Provider health/fallback metadata is browser memory state | **Browser-only orchestration.** Rebuild server-side priority, queue admission, cancellation and per-owner/channel usage/budget semantics as part of provider/jobs contract |

## 5. Deterministic subsystems that are not model calls

The following modules are product intelligence/policy even though they do not call an LLM for each event:

| Subsystem | Current owner / input | Why it matters for migration |
| --- | --- | --- |
| Rule Engine | src/lib/ruleEngine.ts; evaluateAllRules() currently runs inside browser AutoForge cadence; RuleBuilder UI persists conditions/actions in Zustand | Conditions, cooldowns, delayed actions and sends are part of server automation parity. Stage 15 |
| Action Sequences | AutoForgeSequencesOverlay.tsx stores user-authored steps; user runs a sequence, browser timers wait, static steps send, full_forge step dispatches AutoForge force event | Durable job sequence, cancellation, rule/session revision and one sender path. Stage 15 |
| Keyword trigger rules | App.tsx scans each incoming chat message for regex/literal match and updates matches | Include in the trigger inventory and decide whether these rules are merged with Stage15 server Rule Engine or remain a separate UI-only counter |
| Room Model / Episodic engines | roomModel.ts / episodicMemory.ts | Deterministic event aggregation, moment/episode lifecycle, freshness and retention must be server-owned; AI synthesis is optional enrichment only |
| R34L / Adaptive Learning | r34lLearning.ts, r34lLifecycle.ts, r34lAdaptation.ts | Deterministic evidence quality/provenance/decay must be migrated without changing it into unrestricted model training |
| Stream Companion | streamCompanion.ts / streamCompanionRuntime.ts | Evidence eligibility, shared limits, STOP, cancellation tickets and status receipts are deterministic policy; they must not be bypassed by a new server LLM path |
| Sentiment / anti-repetition / channel learning / participation | sentiment.ts, antiRepetition.ts, channelLearning.ts, participationAwareness.ts | Preserve as bounded deterministic signals with explicit provenance and scope; a model prompt is not a substitute for their authoritative enforcement |

## 6. Provider operations and supported paths

### Browser provider path

The shared src/lib/ai.ts supports the current browser integration families:

- Gemini via Google GenAI SDK.
- OpenAI and OpenAI-compatible endpoints (including OpenRouter, Ollama, custom endpoint and Friend Trial transport) via OpenAI SDK or custom fetch.
- Anthropic via browser SDK configured with dangerouslyAllowBrowser.
- Separate local Ollama vision path.
- Provider settings/key resolution reads local browser storage in hot paths.

The main exported AI operations identified in this audit are generateChat(), refineSuggestion(), visionRequest()/generateVisionContext(), autoforgeDecide(), generateAutoForgeBriefing(), generateMomentSynthesis() and generateEpisodeSynthesis(). memoryEngine.ts independently implements extractMemories() with its own browser provider SDK path. tts.ts separately sends ElevenLabs speech requests from the browser.

The providerFallback.ts naming should not be interpreted as cross-provider automatic failover: current getFallbackChain() returns only the user-selected provider. Provider cooldown/health records are local process memory.

### Server provider path

server/src/application/providerGateway.ts already implements a bounded provider gateway for OpenAI, OpenAI-compatible, Gemini, Anthropic and Ollama. But server/src/config/env.ts supplies one AI_PROVIDER/AI_MODEL/AI_API_KEY role at deployment level. The current ChannelDecisionGenerationPipeline uses this same gateway for both decision and generation. Ollama support in the generic gateway does not itself constitute a separate local decision runtime. The target needs a dedicated local decision adapter/config and a separate paid generation provider. Default provider is disabled and AI_APPLICATION_ENABLED is false by default.

There is no owner-managed provider/model/key control plane in the current Dashboard API. The Dashboard application router exposes owner-scoped state and settings update for persona/participation/AI enabled; it does not yet expose Forge/Refine/Vision jobs, memory CRUD/retrieval, user provider credentials, Rules, Smart Replies or R34L management.

### Legacy root backend and proxy inventory

Помимо нового server package в репозитории сохраняется отдельный legacy backend: root file server.ts (Express + Vite middleware, 1 339 lines). Это не новый server/ package с PostgreSQL, Runtime leases, application pipeline и durable Twitch sender.

Подтверждённое разделение dev routing в vite.config.ts:
- /api/chat, /api/auth, /api/me and /auth/twitch проксируются на новый server по адресу localhost:8080;
- остальные /api routes проксируются на legacy root server по адресу localhost:3000. В config это прямо отмечено комментарием, что прочие legacy /api paths остаются в server.ts.
- package.json содержит отдельный script "server": "tsx server.ts"; обычный "dev" запускает Vite.

Legacy server.ts всё ещё объявляет:
- old Twitch OAuth/session routes: /api/auth/twitch/url, /auth/callback, /api/auth/dev-token, /api/me, /api/logout;
- excluded Kick/Joystick token exchange routes: /api/kick/token, /api/joystick/token;
- old provider-key/session routes: /api/set-keys, /api/get-keys;
- old direct Twitch send route /api/send-message, который создаёт tmi.Client, подключается и вызывает say/disconnect; это отдельный send path, не PostgreSQL durable sender;
- old provider handlers: /api/vision, /api/generate-chat, /api/refine-suggestion, /api/autoforge-decide. Они используют legacy in-memory session/provider resolution and direct SDK calls, separate from the current server application gateway.

Это legacy surface, а не место для новых Stage 10+ features. При этом inventory **не объявляет его уже неиспользуемым**: Vite всё ещё маршрутизирует общие /api calls на него. До удаления необходимо составить call-site/route-consumer map, перевести все оставшиеся нужные операции на новый API и проверить production/deployment entrypoints. Это учтено в Stage 10.2 route-consumer contract и Stage18 final cutover; не удалять root server.ts или proxy rules преждевременно.

Отдельно в репозитории остаются deployment proxies:
- cloudflare-worker/kick-token-proxy.js;
- cloudflare-worker/joystick-token-proxy.js;
- deno/kick-proxy.ts и deno/kick-proxy.js.

Они относятся к исключённым Kick/Joystick integrations и не должны становиться зависимостью нового server runtime. Удалять их можно только после проверки, что вне целевого интерфейса нет нужных legacy consumers.

## 7. Persistent state and source-of-truth inventory

| Store / key | Current contents | Migration concern |
| --- | --- | --- |
| localStorage: madchatter-storage (Zustand persist) | Large user settings/state payload: Forge/persona config, AutoForge policy/cadence, Rules, sequences, director notes, Smart Reply toggle, memory preferences, R34L/learning profiles, participation controls, vision config, TTS preferences/ElevenLabs key, Local Bridge URL/token/device/model/source and UI preferences | Not one homogeneous blob. Separate user preferences, authoritative AI state, runtime snapshots, local-only inputs and secrets before migration. Version and migrate each domain independently |
| localStorage: autoforge_api_keys | Gemini/OpenAI/Claude/OpenRouter/Deepgram/custom OpenAI-compatible keys and endpoint/model values | Provider credentials must be imported securely server-side, encrypted at rest and removed from frontend only after cutover and verified key rotation |
| localStorage: VITE_DEEPGRAM_API_KEY | Legacy Deepgram credential duplicated outside the main key object | Remove after browser Deepgram flow is retired |
| localStorage: active_api_provider | Selected provider | Replace with server read model preference/owner setting, not a local-only provider authority |
| sessionStorage: madchatter_trial_token; localStorage Worker URL/site key | Opaque external Friend Trial session token and external Worker configuration | Isolate from native server provider identity; decide migration/deprecation and expiry semantics |
| IndexedDB: madchatter-memory (DB v2) | memories, profiles, jokes, personality and extractionLog stores; records scoped by channel | Stage12 import must be resumable/idempotent, channel-scoped, deduplicated and exportable; don't delete the DB until verified |
| IndexedDB: madchatter-channels (DB v1) | Per-channel snapshots: LTM, pinned/Golden Memory, AutoForge events/reports, session metrics, decisions, usage, Room Model and Episodic Memory | Contains both authoritative product data and derived/ephemeral history; define retention/rehydration and conflict rules per field before migration |
| Browser in-memory Zustand/session state | chatLog, transcript, visual context, current decisions, UI state, active queues and some runtime profiles | Separate transient input buffers from durable domain data; raw audio/JPEG remain transient and are not migrated to durable stores |
| PostgreSQL / Redis | Server-owned Twitch auth/runtime, channel settings/session/leases, outbox, application decisions, send intents/queues, usage and coordination primitives | Foundation is present, but no durable memory/profile/joke/episode stores or owner-managed provider credential records were found in current server application layer |
| Media worker transient memory | Bounded PCM/transcript and single-frame bytes during a current stream/request | Keep raw PCM/JPEG transient; only bounded, timestamped transcript text enters authorized context |

### Data ownership cautions

1. A per-channel browser IndexedDB key is not automatically an adequate multi-tenant server key. Server persistence must also bind the authenticated owner and configured channel.
2. Current LTM/pinned/Golden Memory is split across Zustand and channel snapshots; AutoMemory records are in a different IndexedDB database. Migration must preserve relationships and references.
3. Decision/event logs, token usage, sent history and episodic records overlap but are not interchangeable. Do not deduplicate them by text only.
4. Secrets and settings must be separated before exporting/importing application data. Existing Twitch OAuth token migration to server is already complete and must not be reintroduced into browser storage.

## 8. Current server parity and remaining product gap

| Capability | Current server support | Missing before complete product parity |
| --- | --- | --- |
| Twitch ingress/session | Server-owned OAuth, EventSub, Helix/Runtime session and chat SSE | Keep as foundation; deprecate duplicate non-Twitch browser transports in target UI |
| Twitch outbound delivery | Durable ordered sender, rate coordination, fenced ownership; browser app calls server sender for Twitch | Make all migrated feature commands use this same durable send lane and unified history/accounting |
| Application decision | ChannelDecisionOutboxConsumer + ChannelDecisionGenerationPipeline + response policy; current decision and generation calls both use the same configured AIProviderGateway | Separate local server decision runtime; paid generation only after local allow; chat + transcript triggers/cadence; full AutoForge context/memory/R34L/episodic parity, cancellation/settings and reports |
| Provider gateway | Server-side gateway; env-configured | Owner-scoped provider settings, encrypted keys, key rotation, capabilities, provider health, pricing/budgets, test request/timeout/cancellation |
| Stream metadata/media | Stage 7.1–7.4 accepted; Streamlink/FFmpeg/Whisper and on-demand frame | Independent transcript/visual opportunity trigger in Stage17; browser screen/deepgram/whisper duplicates retired or deliberately preserved as separate input types |
| Durable memory | None of the browser AutoMemory stores currently have server equivalent | Stage12 schema, repos, services, retrieval, lifecycle, scopes, import/export |
| Forge / Refine / Vision | Provider gateway and image payload support are available | Feature-specific request/job APIs, persisted results, cancellation, UI contracts and server context assembly |
| Rules / Sequences | Twitch durable sender and Stage9 fences can be reused | Server evaluation/execution, durable delayed actions/sequences, cancellation and unified audit |
| Smart Replies | Twitch event/message source and send path exist | Server mention/reply coordinator, generation/suggestion persistence, retention and read model |
| R34L / learning | Server chat event source exists | Server observation pipeline, persistent profile, bounded learning, provenance, decay, feedback and rollback |
| Stream Companion | Media transcript/frame + server decision/policy primitives | Independent opportunity driver and server-owned evidence/freshness/budget policy |
| TTS | None in current server AI/application API | Decide whether ElevenLabs stays as supported speech output; if so, move API key/request/audio URL issuance to server while client only plays the result |

## 9. Cross-cutting requirements for Stage 10.2 contracts

These are contract topics to decide before implementation, not code TODOs claimed complete:

- **Identity/scope:** authenticated owner + one configured Twitch channel + one bot identity. No bot roster or third-party platform assumptions.
- **Request lifecycle:** operation ID, idempotency key, queued/running/completed/failed/cancelled/indeterminate states, bounded result retention, status/read after reconnect.
- **Cancellation:** propagate from UI/owner/session changes through job, provider call, media capture and any not-yet-started send. Already-started Twitch network effects remain indeterminate according to existing sender semantics.
- **Context snapshot:** define versioned server context inputs and freshness, provenance, truncation/token bounds. Never trust a client-supplied context as the authoritative source of channel/session/identity.
- **Provider contract:** provider/model configured per owner with optional channel default/override; credentials never returned to client; explicit timeout, error taxonomy, capabilities, provider health, token usage and pricing/budget policy.
- **Two-model routing:** separate local decision runtime from paid generation provider in schema, API, health, timeout/concurrency, telemetry and budgets. Autonomous event flow must never route its decision pass to the paid generation provider. No paid fallback when local gate is unavailable.
- **Trigger contract:** Twitch chat messages and finalized timestamped transcript segments both create bounded decision opportunities; coalesce/fuse near-duplicate evidence and reject stale session/stream generations.
- **Frame contract:** screenshot is fetched only after a positive local decision and is sent only to the paid vision-capable generation model with the same chat/transcript context; it is not input to local decision.
- **Durable state:** Postgres as authority for settings, memory, rules, jobs, decisions and usage; Redis for coordination/short-lived queues only where designed; export/import/retention/delete semantics explicit.
- **Delivery:** all manual/AI/Rules/Smart Reply sends use one existing Twitch durable sender lane; no separate browser Twitch transport.
- **Feature rollout:** per-feature server/client parity, shadow comparison without sends, operator-approved active gate, kill switch and rollback; AI_APPLICATION_ENABLED remains default-off.
- **Audit/privacy:** distinguish user content, provider credentials, transient PCM/JPEG, bounded transcript text, chat history and derived profiles; each gets an owner, retention policy and delete/export story.

## 10. Stage 10.2 product/contract dispositions

1. **SELF-SAB-BOT-AGE:** no server port. Current multi-participant dialogue reads the legacy bot roster and is outside the one-bot scope. Retire it at frontend cutover unless a separate single-bot redesign is approved.
2. **Friend Trial:** external Worker entitlement is not a native provider. Retire it at frontend cutover unless separately approved as an external integration. Groq remains available only through ordinary owner-configured provider credentials.
3. **TTS:** optional later feature, not a blocker for chat AI. If ElevenLabs is retained, synthesis request/key move to server and audio playback remains in UI. Web Speech is an explicitly selected browser-local fallback.
4. **Local Bridge / microphone / voice commands:** Local Bridge Twitch/Kick stream capture is not the target source of truth and will be retired from target flow. Deterministic microphone voice-command UI may remain an explicit local input utility; it is not a model runtime, stream source or autonomous AI path.
5. **Manual image input:** a user-uploaded image may be a separate bounded one-off request contract. Recurring browser display capture is not restored as the configured Twitch live source.

## 11. Existing regression-test map

Relevant deterministic/unit suites already present in the repository include:

- AI scheduling: src/lib/aiScheduler.test.ts.
- Direct mention and retention: src/lib/directMention.test.ts, src/lib/smartReplyRetention.test.ts.
- Rules: src/lib/ruleEngine.test.ts.
- Memory continuity/retrieval/episodes: src/lib/memoryContinuity.test.ts, src/lib/memoryRetrieval.test.ts, src/lib/episodicMemory.test.ts.
- Room Model: src/lib/roomModel.test.ts.
- R34L learning/lifecycle/copy: src/lib/r34lLearning.test.ts, src/lib/r34lLifecycle.test.ts, src/lib/r34lCopy.test.ts.
- Stream Companion: src/lib/streamCompanion.test.ts, src/lib/streamCompanionStore.test.ts.
- Vision provider: src/lib/visionProvider.test.ts.
- Self-sabotage deterministic controller: src/lib/selfSabotageCore.test.ts, src/lib/selfSabotageTriggers.test.ts, src/lib/selfSabotageMemory.test.ts.

This inventory does not claim that real external providers, Twitch live delivery, Whisper accuracy or full browser-to-server feature parity have been tested. Existing CI uses mock providers/synthetic media for the server foundation. A green component unit suite is not a substitute for feature-level shadow and live smoke acceptance.

## 12. Stage 10.1 result and next step

**Stage 10.1 inventory is complete.** The product entry points, triggers, provider paths, context inputs, state stores, send side effects, current ownership boundaries and known exclusions are now documented.

Stage 10.2 contract document is accepted: [STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md). It fixes owner/channel scope, two-model invocation contracts, chat/transcript triggers, context budgets, job/idempotency/cancellation semantics, PostgreSQL/Redis ownership, data migration and legacy route-consumer map. Documentation CI [#46789176227](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227) passed. Next are Stage 11 local decision + paid generation control plane and Stage 12 durable memory. Do not begin a broad frontend rewrite or remove browser storage before the relevant feature cutovers are accepted.

Related:
- Product migration roadmap: docs/SERVER_PRODUCT_MIGRATION_RU.md
- Stage 10.2 API/data contracts: docs/STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md
- Infrastructure roadmap: docs/SERVER_ROADMAP_RU.md
- Stage 7 media design: docs/STAGE7_3_MEDIA_ACQUISITION_DESIGN_RU.md
- Stage 7.4 worker: docs/STAGE7_4_SERVER_MEDIA_WORKER_RU.md
- Server API/read model: server/src/application/dashboardApplicationRouter.ts
- Server provider: server/src/application/providerGateway.ts
- Server decision/context: server/src/application/channelDecisionPipeline.ts and channelContextAssembler.ts

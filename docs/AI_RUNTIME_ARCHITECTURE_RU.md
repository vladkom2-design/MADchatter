# MADchatter — целевая архитектура AI Runtime

Дата фиксации архитектурного решения: **2026-12-02**  
Scope: один собственный Twitch-канал, одна настроенная bot identity, весь AI runtime выполняется в server deployment.

Этот документ — каноническое описание разделения ролей моделей и потока обработки live-эфира. Он уточняет Stage 6–7 foundation и обязателен для Stage 10.2, 11, 14 и 17. Целевая схема ещё не реализована полностью; текущие расхождения перечислены ниже.

Контракты API, jobs, events, context, persistence и migration: [Stage 10.2 — Product API and Data Contracts](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md).

## 1. Две отдельные модели

1. **Локальная decision-модель на сервере** — небольшая self-hosted модель. Она анализирует Twitch chat вместе с тем, что говорит стример (текст локальной транскрибации), и решает, нужно ли боту сейчас участвовать. Она возвращает только структурированное решение/намерение, но не пишет финальный текст сообщения.
2. **Платная generation-модель** — внешний выбранный AI provider. Вызывается только после положительного решения локальной модели. Она получает контекст диалога (чат и речь стримера), нужные server-side persona/memory/settings и один актуальный кадр трансляции, после чего генерирует текст ответа.

Локальная decision-модель не вызывает платный provider и не передаёт ему решение «на перепроверку». Платная generation-модель не решает заново, нужно ли отвечать, и не может отменить silence, выбранный локальной моделью.

## 2. Канонический realtime-поток

~~~text
Twitch EventSub chat messages ────────────────┐
                                               │
Twitch live stream                              │
  -> Streamlink + FFmpeg                        │
  -> bounded in-memory PCM                      │
  -> local faster-whisper                       │
  -> timestamped transcript segments ──────────┤
                                               v
                         Server event/context aggregator
                         (chat + streamer transcript)
                                               |
                         deterministic pre-model gates
                         (STOP/auth/session/mode/self-message)
                                               |
                         local small decision model
                         running inside server deployment
                              /                 \
                    deliberate silence       respond / intent
                           |                       |
                  persist reason/timer             |
                  NO paid API call                 |
                  NO screenshot                    |
                  NO send intent                   v
                                      one-shot current stream frame
                                      (required for live auto generation;
                                       paid model must support vision)
                                                  |
                                      paid cloud generation model
                                      (chat + transcript + frame
                                       + persona/memory/settings)
                                                  |
                                      deterministic response policy
                                      + duplicate/pacing/budget checks
                                                  |
                                      durable Twitch send intent
                                                  |
                                      Runtime ordered Helix sender
                                                  |
                                           Twitch chat
~~~

### 2.1 Источники evidence и trigger

- Чат: Twitch EventSub → PostgreSQL outbox → Runtime application processing.
- Речь стримера: Streamlink/FFmpeg → local faster-whisper → timestamped text segments. В AI-контекст передаётся текст, а не аудиозапись.
- **Оба источника должны инициировать оценку.** Новое релевантное сообщение чата может запустить decision; новая финализированная реплика/сегмент транскрипта тоже должна создавать bounded opportunity, даже когда в чате нет новых сообщений. Cadence/deadline и объединение соседних evidence ограничивают частоту вызовов локальной модели и исключают дубли.
- Transcript и chat context ограничены по времени/размеру и привязаны к текущим streamId, Runtime sessionId и generation. Stale evidence не используется.

### 2.2 Локальная decision-модель

Работает **на сервере**, внутри deployment boundary (не в браузере и не на ПК пользователя). Получает bounded recent Twitch chat, bounded timestamped transcript стримера, необходимые persona/participation/channel settings и только те memory/profile/metadata сигналы, которые предусмотрены versioned context contract.

Возвращает строго валидируемый структурированный результат: silence/respond/action, confidence, краткую причину, semantic responseIntent, evidence IDs и срок следующей оценки.

Локальной модели **не передаются screenshot/JPEG или raw audio**. Она не генерирует готовое chat-сообщение. Её назначение — недорогой первичный фильтр и decision gate перед платной генерацией.

Если локальная модель недоступна, ответ не подменяется платным decision-запросом: событие завершается безопасным decision_model_unavailable/suppressed результатом, без screenshot, generation и send intent. Никакого скрытого fail-open на платную модель.

### 2.3 Платная generation-модель

Вызывается только после положительного решения локальной модели и прохождения актуальных deterministic policy gates. Для автономной live-генерации получает bounded recent chat и evidence выбранного решения, bounded timestamped transcript речи стримера, relevant metadata/persona/participation/server memory и **один обязательный актуальный кадр** текущей трансляции. Поэтому для этого потока выбирается paid generation model с поддержкой vision; выключенный AI_VISION_ENABLED означает, что live-generation job не запускается.

Кадр извлекается через Stage 7.4 one-shot frame path непосредственно перед каждым paid live-generation request, привязывается к тому же broadcaster/stream/session generation, хранится в RAM только на время request и удаляется после завершения/ошибки/cancel. При local silence кадр не извлекается. Если vision выключен, выбранный paid model не поддерживает image input или capture не удался, target live flow по умолчанию завершается без paid generation и send intent. Text-only fallback допустим только как отдельный явно включённый оператором degraded mode.

Generation-модель возвращает готовое сообщение или ограниченный набор candidates. Она не может изменить action, confidence, reason, evidence или расписание, выбранные локальной моделью.

### 2.4 Deterministic policy и отправка

Модели не отменяют hard gates. До local decision и перед send проверяются STOP, owner/channel/session fencing, bot authorization, connected chat, self-message, manual quiet/direct-only, freshness, participation mode, pacing, cooldown, anti-repeat, budget и idempotency. После generation ответ валидируется и только затем создаётся durable send intent. Единственный фактический Twitch send path — существующий Runtime ordered Helix sender.

## 3. Явные ручные операции

- Автономное участие в live-эфире (AutoForge/Stream Companion) обязано проходить через локальную decision-модель; только положительное решение запускает платную generation-модель.
- Явный ручной запрос оператора (например, Forge/Refine) уже имеет пользовательское намерение, поэтому не нуждается в автономном decision gate. Сервер выполняет generation/refinement напрямую через настроенную платную модель после authorization, validation и budget checks. AI всё равно исполняется на сервере.
- Smart Replies и автоматические event-driven responses классифицируются Stage 10.2: автономные ответы используют local gate; явно инициированный оператором ручной generation job может идти напрямую к generation-модели.

## 4. Реализованные основы и текущие расхождения

Уже есть server-owned Twitch ingress/outbox, context assembly, response policy, durable send intent, Runtime sender, Stage 7.4 Streamlink/FFmpeg/local faster-whisper, bounded timestamped transcript, one-shot frame capture и server provider gateway.

Но целевое разделение ещё не реализовано:
- server/src/application/channelDecisionPipeline.ts вызывает один и тот же ChannelDecisionModelGateway / AIProviderGateway и для decision, и для generation. Это два отдельных prompt/request, но не две разные runtime/model роли; текущий decision также расходует usage настроенного provider. Отдельного server-local decision model adapter/runtime пока нет.
- ChannelDecisionOutboxConsumer ориентирован на twitch.chat.message.received. Transcript присоединяется к chat-triggered context; независимый transcript-only trigger ещё требуется.
- Stage 7.4 frame capture выполняется после текущего provider-based non-silence decision, а не отдельной local LLM.
- faster-whisper — локальный **speech-to-text**, а не локальная decision LLM.

До реализации Stage 11/14 нельзя описывать двухмодельную схему как уже принятую в runtime-коде. Текущий pipeline — промежуточный server foundation.

## 5. Обязательные этапы roadmap

| Этап | Что должно быть закреплено/реализовано |
| --- | --- |
| Stage 10.2 | Отдельные contracts/config/health/usage/cancellation для local decision runtime и paid generation provider; fail-closed routing; event/context trigger contracts |
| Stage 11 | Server-only deployment/health/runtime небольшой локальной decision-модели + owner-scoped paid generation provider credentials/settings |
| Stage 12 | Durable memory и server context retrieval; context budgets и provenance для обеих модельных ролей |
| Stage 13 | Server Forge/Refine/Vision; явные ручные запросы напрямую вызывают paid generation без автономного gate |
| Stage 14 | Заменить provider-based decision pass локальной моделью; после positive decision вызывать paid generation, затем common policy/sender; покрыть chat + transcript triggers |
| Stage 15–16 | Rules/Smart Replies/R34L и learning используют общую server policy/context; автономные ответы не обходят local gate |
| Stage 17 | Independent transcript/visual opportunity driver, чтобы новая речь стримера запускала оценку без нового chat message |
| Stage 18–19 | Frontend остаётся server client; никаких model calls, model credentials, autonomous loops или authoritative AI state в браузере |

## 6. Критерии приёмки

1. При local silence paid generation provider не вызывается, кадр не захватывается и send intent не создаётся.
2. При local allow ровно один paid generation request получает chat + transcript context и один актуальный frame; отсутствие кадра/vision capability блокирует live generation по умолчанию.
3. Decision-ответ локальной модели строго валидируется; generation-модель не может изменить decision/action.
4. При local runtime unavailable/timeout/invalid output pipeline закрывается fail-closed без paid decision fallback.
5. Новая речь стримера инициирует оценку без нового Twitch chat message; дублирующие/устаревшие сегменты не вызывают лишних запросов.
6. Screenshot не передаётся локальной модели и не сохраняется в истории кадров; для каждого paid live-generation request кадр обязателен. Raw audio не передаётся ни одной LLM.
7. Все очереди, provider requests, контекст, secrets, policy, usage, jobs и delivery управляются сервером; UI лишь показывает и управляет ими.
8. Сообщения отправляются только через существующий durable Runtime sender с повторной проверкой STOP/auth/session/pacing/idempotency.

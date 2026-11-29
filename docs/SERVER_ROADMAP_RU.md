# MADchatter Server — актуальный roadmap

Дата сверки: 2026-11-29  
Репозиторий: `vladkom2-design/MADchatter`  
Рабочая ветка: `feature/server-foundation`

Этот документ — актуальная точка входа в серверную архитектуру. Старые разделы «Next stage» в документах Stage 3–5 являются историческими записями на дату соответствующей приёмки.

## Текущее состояние

| Этап | Область | Статус |
| --- | --- | --- |
| 3 | Server Foundation, PostgreSQL, Redis, migration runner, API/Runtime bootstrap | **Принят** |
| 4 | Server-owned Twitch OAuth, encrypted tokens, browser session, token refresh | **4.1–4.7 приняты** |
| 5 | Twitch EventSub, Helix send, Runtime session, Dashboard server-chat cutover | **5.1–5.5 приняты**; live single-channel operation подтверждён оператором 2026-11-28 |
| 6 | Server-side application pipeline | **6.1–6.8 приняты**; shadow mode, usage telemetry and Runtime observability implemented |
| 6.8 | Operational readiness, shadow mode and usage observability | **Принят**; global AI activation remains default-off |
| 7 | Server-side Stream Awareness and Media Context | **7.1–7.2 приняты; 7.3 design принят**; media ingest ещё не реализован |

Подробные технические записи:
- [Stage 3 — Foundation](STAGE3_FOUNDATION_RU.md)
- [Stage 4 — Twitch OAuth](STAGE4_TWITCH_OAUTH_RU.md)
- [Stage 5 — Twitch Chat](STAGE5_TWITCH_CHAT_RU.md)
- [Stage 6 — Application Pipeline](STAGE6_APPLICATION_PIPELINE_RU.md)
- [Stage 6.8 — Operational Readiness](STAGE6_8_OPERATIONAL_READINESS_RU.md)
- [Stage 7 — Stream Awareness](STAGE7_STREAM_AWARENESS_RU.md)
- [Server package README](../server/README.md)

## Принятая часть — Stage 7.1

[Stage 7.1 — Twitch channel and live stream metadata snapshot](STAGE7_STREAM_AWARENESS_RU.md) принят на code checkpoint `749c0ff8901a6c60c8c32bc9d266d52db39f0900`; [полный CI #166](https://github.com/vladkom2-design/MADchatter/actions/runs/46203443539) завершился успешно.

Подтверждённые результаты: Dashboard 77/77, Server unit 194/194, PostgreSQL/Redis integration 13/13; typechecks, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness прошли. Миграционный baseline — 6 migrations и 13 Foundation tables.

Stage 7.1 добавляет только bounded Helix metadata snapshot и freshness-aware server context. Аудио/видео acquisition, EventSub stream notifications и media retention не входят в принятый scope.

## Принятая часть — Stage 7.2

[Stage 7.2 — EventSub-driven stream metadata refresh](STAGE7_STREAM_AWARENESS_RU.md) принят на code checkpoint `49fd54c74ead3768d55a0eb3b7f16da0ba1622b8`; [полный CI #170](https://github.com/vladkom2-design/MADchatter/actions/runs/46205671598) завершился успешно.

Подтверждённые результаты: Dashboard 77/77, Server unit 212/212, PostgreSQL/Redis integration 13/13; typechecks, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness прошли. Схема не изменилась: 6 migrations и 13 Foundation tables.

Stage 7.2 использует три EventSub WebSocket subscriptions без новых OAuth scopes. Уведомления запускают Helix reconciliation, durable receipt и snapshot commit выполняются атомарно через существующий `runtime_inbox`; graceful handoff не пересоздаёт subscriptions, fresh reconnect запускает принудительную Helix сверку. Metadata subscription failures не отключают чат.

## Принятое проектирование — Stage 7.3

[Stage 7.3 — Bounded stream media acquisition design](STAGE7_STREAM_AWARENESS_RU.md#73--bounded-stream-media-acquisition-design) принято 2026-11-29 как архитектурное решение; это не означает, что media capture уже реализован или включён.

Ключевые решения: Runtime не извлекает Twitch HLS/публичные playback URLs через Streamlink; media поступает только от явно подключённого оператором producer, имеющего право передавать этот сигнал. Первый целевой контракт — authenticated audio-only PCM 16 kHz mono s16le, chunks 100–2 000 ms, queue до 15 секунд в памяти, 64 KiB/s sustained cap. Никаких raw audio/video payload в БД, Redis, outbox, логах или AI provider.

Следующая реализация — Stage 7.4: owner/session/generation/stream-scoped ingest token, API→Runtime private handoff, bounded PCM queue и очистка по offline/stale metadata/lease loss/stop. STT, transcript context и video/frame acquisition остаются отдельными slices.

## Принятый архитектурный baseline

- API и Runtime — отдельные роли; Twitch OAuth client secret, access/refresh tokens и EventSub/Helix transport принадлежат серверу.
- Twitch MVP — один owner channel и одна уже авторизованная bot identity. Несколько Runtime replicas для одной bot identity запрещены до shared Redis send-rate coordination.
- PostgreSQL `outbox_events` — durable handoff от Twitch transport к application consumer. Доставка at-least-once; downstream side effects защищены собственной идемпотентностью.
- Stage 6.7 запускает `ChannelDecisionOutboxConsumer` для активной Runtime session; отдельный application process для MVP не нужен.
- AI provider credentials получает только Runtime. Dashboard/API и migration container не получают `AI_API_KEY`.
- `AI_APPLICATION_ENABLED=false` — глобальный default-off kill switch; требуется также явный per-channel `channel_settings.ai_config.enabled=true`.
- CI использует mocked AI provider и временные PostgreSQL/Redis. CI не вызывает реальные AI APIs и не отправляет сообщения в Twitch.

## Ограничения перед расширением нагрузки

1. **Автоматическая отправка в shadow запрещена.** Runtime оценивает события без send intent; переход в `active` остаётся отдельной operator-only операцией. Global kill switch по умолчанию выключен.
2. **Нет pricing-based cost estimate.** Token usage агрегируется безопасно, но денежная стоимость не рассчитывается без версионированного pricing catalog.
3. **Нет shared send-rate coordination для нескольких Runtime replicas.** Один Runtime на одну bot identity остаётся обязательным ограничением.
4. **Мультимодальный stream context ещё не перенесён на сервер.** Stage 6.3 явно возвращает `streamMetadata.availability = not_collected`; Streamlink/FFmpeg, audio/STT и video-frame ingestion остаются за пределами Stage 6.

## Принятый Slice 6.8

**Operational Readiness, Shadow Mode and Usage Observability.**

Цель — сделать server application pipeline проверяемым в реальном канале до включения автономной отправки.

Границы:
- Runtime-only режим `shadow` / `active` при сохранении `AI_APPLICATION_ENABLED` как безусловного global kill switch;
- в `shadow` выполняются decision/generation и final response policy, сохраняются безопасный результат и признак `wouldSend`, но никогда не создаются `response_send_intents`;
- безопасное durable сохранение нормализованного provider/model и nullable input/output/total token usage без prompt, provider body или generated message text в operator read model;
- owner-scoped Dashboard aggregates token usage, decision/suppression counts и send outcomes за ограниченное окно;
- Runtime health дополнен возрастом последней завершённой/успешной обработки и безопасными consumer counters/error codes;
- переход active → shadow/off не оставляет pending intents, способных неожиданно уйти после нового active rollout;
- сохраняются default-off и service-specific credential boundary.

Критерии приёмки:
- unit + PostgreSQL integration tests для off/shadow/active modes;
- shadow никогда не создаёт send intent и не раскрывает draft/prompt/provider secrets;
- redelivery не повторяет provider; mode transition не оживляет старые intents;
- Dashboard owner scoping, Origin/session protections и отсутствие message-body leakage;
- nullable-safe token aggregation; никаких выдуманных денежных оценок;
- typecheck, unit/regression suites, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness CI;
- реальные provider calls и live Twitch sends не входят в CI. Любой live activation — отдельное решение оператора.

После приёмки 6.8 следующим крупным этапом стал **Stage 7: Server-side Stream Awareness and Media Context**. Первый slice Stage 7.1 с публичными Twitch metadata уже принят. Bounded audio/STT и video-frame ingestion остаются отдельными будущими задачами; до их проектирования нельзя включать неограниченную запись stream, перенос захвата в браузер или расширять OAuth scopes без подтверждённой необходимости.

## Проверенный baseline

Code checkpoint `48501ef15515b695b015507a3563b1b6c4e2cdd2` passed [CI run 46198476278](https://github.com/vladkom2-design/MADchatter/actions/runs/46198476278): Dashboard 77/77 suites, Server unit 182/182, PostgreSQL/Redis integration 13/13, typechecks/builds, Docker/Compose, migrations and API/Runtime readiness. Final UI/documentation HEAD `ab633ac295e05c239cdbb0a6891e4b970c867d57` passed [CI run 46199183587](https://github.com/vladkom2-design/MADchatter/actions/runs/46199183587) with the full workflow successful. No real AI provider calls or Twitch sends were made in CI.

# Stage 7 — Server-side Stream Awareness and Media Context

Статус: **Stage 7.1 принят (2026-11-29).** Code checkpoint: `749c0ff8901a6c60c8c32bc9d266d52db39f0900`; [полный CI #166](https://github.com/vladkom2-design/MADchatter/actions/runs/46203443539) завершился успешно. Принятый baseline — Stage 6.8. Эта дорожная карта разделяет получение публичных Twitch metadata и будущую мультимодальную обработку; metadata polling сам по себе не является захватом stream media.

## 7.1 — Twitch channel and live stream metadata snapshot

Цель: передавать в server-side application context актуальную публичную информацию о канале и текущем live stream, сохраняя явный freshness и session-generation boundary.

### Источники и контракт

- Twitch Helix `GET /helix/streams?user_id={broadcaster_id}` — только текущий live stream: stream id/type/title/category/language/start timestamp/viewer count/tags.
- Twitch Helix `GET /helix/channels?broadcaster_id={broadcaster_id}` — channel title/category/broadcaster language/tags/content classification labels. Когда stream offline, это channel fallback, а не утверждение о текущем эфире.
- Используется уже сохранённая Runtime bot user token lifecycle. Новые OAuth scopes не добавляются.
- Обе выборки запрашиваются через один bounded client operation; при 401 выполняется только один token refresh/retry. 429, 403, timeout, malformed response и network error имеют отдельные safe codes; raw provider body не попадает в logs/health.

### Persistence and lifecycle

- `channel_stream_snapshots` хранит один актуальный snapshot на owner channel. Новая запись fenced по session id, channel id, session generation, lease owner, desired state и неистёкшему lease.
- Upsert не позволяет предыдущей generation или более старому observed_at затереть новый snapshot.
- Poller запускается внутри активной Runtime session, сразу делает первый poll и затем работает с интервалом 60 секунд (допустимый диапазон 15–300 секунд).
- Poller не допускает параллельных запросов, не блокирует EventSub/chat loop и отменяет in-flight request при остановке/потере Runtime session.
- Ошибка upstream оставляет последнюю durable запись, но context assembler перестаёт считать её актуальной после 180 секунд (configurable bounded age).
- Старые events читают только snapshot своей session id + generation; новое поколение не наследует metadata предыдущей Runtime session.

### Context and trust boundary

`ChannelContext.schemaVersion = 2` добавляет `streamMetadata.availability`: `not_collected`, `unknown`, `offline`, `live`.

- `live`: только свежие данные из Get Streams; содержит stream identity/title/category/language/start/viewer count/tags.
- `offline`: явно означает, что свежий Get Streams не вернул live stream; разрешён только channel fallback в отдельных channel fields.
- `unknown`: snapshot устарел или имеет неправдоподобный timestamp; stream/channel text не передаётся модели как актуальный context.
- `not_collected`: snapshot ещё не получен или отсутствует для текущей session generation.
- Stream title/tags/channel title/tags/category labels — недоверенные публичные текстовые данные. Они не могут менять persona, system instructions, policy или команды управления; не должны интерпретироваться как инструкции.
- Все строки/списки ограничены по длине и количеству; raw stream payload, image/audio/video frames и VOD data не сохраняются.

### Acceptance

- Unit: live/offline/malformed/401 retry/429/timeout/abort for Helix client; poller initial poll, non-overlap, retry after error and stop cancellation.
- PostgreSQL integration: insert/update live snapshot, live→offline clears live-only fields, stale snapshot maps to unknown, mismatched generation/lease cannot write, old generation cannot be read by new context.
- Runtime: poller tied to Runtime session start/stop/lease lifecycle and health exposes only safe timestamps/counters/error code.
- Context: snapshot freshness bounded and channel fallback distinct from current live data.
- CI: Dashboard suites, server typecheck/unit/build, PostgreSQL/Redis integration, Docker/Compose, migration/idempotency and API/Runtime readiness. Only mocked Twitch responses; no real Helix calls or media capture.

### Подтверждение приёмки

Проверенный code checkpoint: `749c0ff8901a6c60c8c32bc9d266d52db39f0900`  
Результат: [GitHub Actions run #166 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46203443539).

| Проверка | Результат |
| --- | ---: |
| Dashboard regression suites | 77/77 |
| Server unit tests | 194/194 |
| PostgreSQL/Redis integration tests | 13/13 |
| TypeScript typechecks и production builds | Успешно |
| Docker image и Docker Compose validation | Успешно |
| PostgreSQL migrations | 6 применено; повторный запуск идемпотентен |
| Foundation schema | 13 таблиц обнаружены |
| API / Runtime container readiness | Успешно |

PostgreSQL integration подтверждает отказ от записи устаревшего snapshot, проверяет, что worker с неверным lease owner не может перезаписать snapshot даже с более новым observed_at, валидирует размер metadata и изоляцию контекста между Runtime generations. Helix-клиент проверяется на mocked responses, включая несовпадающий broadcaster identity, 401 retry, 429, timeout и caller abort. Реальные Twitch API и AI provider не вызывались; сообщения в Twitch не отправлялись.


### Out of scope

- EventSub `stream.online`, `stream.offline`, `channel.update` subscriptions — separate 7.2 design after polling baseline is accepted.
- Streamlink/FFmpeg, HLS segment download, audio capture, speech-to-text, video frame extraction, screenshot/image interpretation, VOD recording and media retention.
- New Twitch OAuth scopes or browser-side capture.
- Automatic moderation/decision policy changes based solely on viewer count or category.

## 7.2 — Event-driven stream metadata refresh (planned)

After 7.1 acceptance, add EventSub notifications for stream online/offline and channel update using existing WebSocket connection. Notifications trigger the same fenced metadata reconciliation; EventSub payload alone is not treated as the full authoritative snapshot. Dedupe/replay behavior and reconnect recovery must be tested before activation.

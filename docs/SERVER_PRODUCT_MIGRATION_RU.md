# MADchatter — полная миграция ИИ на сервер

Дата: 2026-11-30  
Статус: **целевая архитектура утверждена; миграция выполняется поэтапно, не завершена.**

## 1. Неподвижная цель

В конечном состоянии **вся ИИ-логика MADchatter исполняется на сервере**. Это относится не только к Twitch Runtime или отдельному ответу в чат, но ко всему циклу работы ИИ: подготовке контекста, вызовам моделей, генерации, принятию решений, правилам участия, обучению/обратной связи, памяти и координации ботов.

Frontend — клиент серверной системы. Он может быть существенно перестроен, заменён или упрощён ради целевой архитектуры. Существующие браузерные компоненты и их внутренние контракты не являются обязательными к сохранению. Сохранять и развивать следует продуктовые возможности и пользовательские сценарии, а не обязательно их текущую реализацию.

Это долгосрочное архитектурное решение, а не утверждение, что вся функциональность уже перенесена. В текущем репозитории браузерные AI-пути продолжают существовать параллельно с серверным Twitch Runtime.

## 2. Разделение ответственности в целевом состоянии

### Server

- Хранение provider credentials и выполнение всех AI provider requests.
- Построение нормализованного контекста из Twitch/Kick/Joystick chat, stream metadata, аудио-транскрипции, разрешённых визуальных наблюдений, настроек канала и памяти.
- Генерация, ранжирование, уточнение и структурированный вывод для Forge и связанных пользовательских операций.
- Автономное принятие решений AutoForge: speak/suppress, confidence, pacing, cooldowns, duplicate/anti-repetition, budgets, human priority и safety gates.
- Rule Engine, Smart Replies и orchestration действий.
- Персоналии, per-channel/per-bot настройки, memory extraction/retrieval, Golden Memory, user profiles, episodic context и R34L/community-style learning.
- Stream Companion: самостоятельная оценка свежей речи и значимых визуальных изменений как источников opportunity; AI evaluation не должна зависеть исключительно от поступления human chat message.
- Multi-bot decision/speaker coordination и общий контроль лимитов/доставки.
- Durable state, audit/usage telemetry, retries, fencing, feature flags и operator kill switches.

### Frontend

- Настройка providers/models через безопасные server APIs; браузер не получает provider secrets.
- Управление аккаунтами, ботами, каналами, персонами, правилами, памятью и режимами участия.
- Просмотр чата, решений, истории, usage, health и диагностик.
- Forge composer, редактор подсказок/настроек и ручное подтверждение действий, если пользовательский сценарий требует участия человека.
- Передача команд и пользовательского ввода на сервер; отображение серверных результатов через API/SSE/WebSocket.
- Никаких собственных provider calls, автономного AI decision loop или authoritative AI memory/policy в браузере.

## 3. Функциональный инвентарь миграции

Инвентарь ниже задаёт области, которые должны быть сверены с фактическим кодом перед каждой миграцией. Наличие отдельных серверных примитивов не означает, что соответствующая продуктовая функция уже полностью перенесена.

| Область | Текущее направление работ | Целевое серверное поведение |
| --- | --- | --- |
| Provider gateway и credentials | Server Foundation / Stage 6 | Единый server-owned gateway, secrets не попадают в browser bundle/storage |
| Forge / generation / refinement | Требуется отдельная сверка продуктовых flow | Сервер выполняет генерацию, варианты, ранжирование и refinement; frontend отправляет запрос и показывает ответ |
| AutoForge | Stage 6 содержит базовый server decision/generation pipeline | Полный серверный policy loop со всеми текущими режимами, ограничителями, decision log и ручными override |
| Smart Replies | Требуется перенос/сверка | Server-owned mention detection, suggestion generation, prioritization и delivery controls |
| Rule Engine / action sequences | Требуется перенос/сверка | Исполнение правил и действий на сервере с безопасной валидацией, идемпотентностью и аудитом |
| Memory / Golden Memory / profiles / episodic memory | Требуется перенос/сверка | Durable channel/user/bot-scoped memory, extraction/retrieval/retention и права владельца |
| R34L / community learning / feedback | Требуется перенос/сверка | Server-owned feedback model, provenance, bounded learning и возможность отключения/отката |
| Stream Companion | Media capture и context plumbing уже есть; независимый media-driven decision trigger ещё требуется | Сервер оценивает speech/visual opportunities самостоятельно, в том числе при тихом human chat, и соблюдает freshness/consent/pacing |
| Multi-bot coordination | Требуется расширение ownership и продуктового pipeline | Серверная координация отдельных bot identities, персон и общих budgets без дублирующих side effects |
| Twitch / Kick / Joystick adapters | Twitch server Runtime — первый серверный adapter | Единые server-side platform contracts; особенности OAuth, scopes, transport и rate limits остаются platform-specific |
| Dashboard / operator UX | Существует browser frontend | Server-backed client; структуру UI можно менять свободно, сохраняя нужные operator workflows |

## 4. Порядок миграции

### Track A — надёжный Runtime foundation

Продолжить Stage 9: 9.3c Media Worker fencing, 9.3d application worker claims, 9.3e durable ordered sender и 9.4 failure/chaos acceptance. Не включать active-active до завершения этих slices. Это обеспечивает безопасные границы исполнения, но само по себе не закрывает миграцию функций.

### Track B — полный серверный AI feature parity

После подтверждения надёжной ownership-модели провести аудит каждого browser AI entry point, его данных, UX, ограничений и тестов. Затем переносить вертикальными срезами: API contract и durable state → server application service → тесты/observability → frontend adapter → feature cutover → удаление старого browser execution path. Не создавать «параллельную вечную» реализацию одной функции.

Порядок конкретных feature slices фиксируется после inventory audit, но обязательные домены — Forge/AutoForge, Rules/Smart Replies, Memory/R34L и Stream Companion — не считаются опциональными только потому, что отсутствуют в текущем server MVP.

### Track C — платформенная и multi-bot эволюция

Twitch остаётся первым server-managed platform adapter. Kick/Joystick и полная multi-bot координация проектируются как отдельные расширения server transport/identity contracts. Их не следует имитировать через browser-side AI, но и не нужно преждевременно включать в Stage 9 Runtime fencing.

### Track D — frontend cutover

Перестроить frontend вокруг server APIs/read models/streams. Перенос может включать радикальное изменение layout, компонентов, состояния, навигации и настройки. Старые интерфейсы сохраняются только там, где они остаются полезны пользователю и не удерживают браузерную AI-архитектуру.

## 5. Критерии завершения полной миграции

- Все AI provider credentials и provider calls принадлежат серверным процессам; browser bundle, storage и network traces не содержат provider secrets или прямых provider requests.
- Все AI decisions, policy/participation rules, memory writes/retrieval и learning state имеют серверный источник истины.
- Forge, AutoForge, Smart Replies, Rule Engine, Memory, R34L и Stream Companion сохраняют требуемые продуктовые возможности на сервере и покрыты unit/integration/contract tests.
- Stream Companion способен формировать независимые opportunities из свежей речи/значимого визуального контекста без обязательного chat event trigger.
- Multi-bot и platform adapters координируют идентичности и side effects на сервере; никакой браузерный AI loop не является скрытым fallback для production.
- Frontend использует серверные API и безопасные read models; пользовательские сценарии ручного управления остаются доступными.
- Старые browser AI execution paths удалены после подтверждённого cutover, а не оставлены неявно активными.
- Rollout поддерживает kill switches, safe rollback и совместимость настроек/данных между версиями.

## 6. Ограничения rollout

- Пока конкретная функция не перенесена и не прошла acceptance, существующий browser flow может временно оставаться рабочим. Его статус должен быть явно обозначен как transitional.
- Не удалять legacy flow до наличия серверной замены и migration/compatibility path для его настроек и данных.
- Не передавать браузеру server credentials, refresh tokens, внутренние grant identity или несанитизированные provider payloads.
- Production AI activation и Twitch media extraction остаются отдельными operator/compliance gates; CI использует mocked providers и synthetic media, не отправляет реальные сообщения.
- Stage 9 active-active rollout и полный product AI migration — разные acceptance tracks. Успех одного не означает завершение другого.

## 7. Связанные документы

- [Server infrastructure roadmap](SERVER_ROADMAP_RU.md)
- [Stage 9 Runtime coordination](STAGE9_RUNTIME_COORDINATION_RU.md)
- [Stage 9.2 workload ownership design](STAGE9_2_WORKLOAD_OWNERSHIP_DESIGN_RU.md)
- [Stage 7.3 media acquisition design](STAGE7_3_MEDIA_ACQUISITION_DESIGN_RU.md)
- [Stage 7.4 server media worker](STAGE7_4_SERVER_MEDIA_WORKER_RU.md)

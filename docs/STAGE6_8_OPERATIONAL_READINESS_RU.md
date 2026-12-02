# Slice 6.8 — Operational Readiness, Shadow Mode and Usage Observability

Статус: **Slice 6.8 принят — реализация, acceptance tests и финальная документация прошли полный CI.**

## 1. Зачем нужен 6.8

В Stage 6.7 есть цепочка outbox → context → decision/generation → response policy → durable send intent → Runtime Helix queue. Сейчас global AI off не вызывает provider, а enabled + channel opt-in допускает создание send intent по результату policy.

> В текущем варианте Stage 6 decision и generation — два запроса через один configured paid/provider gateway. Это промежуточное поведение. Цель проекта — local server decision model для chat + streamer transcript и отдельный paid generation call только при allow; shadow telemetry в будущей реализации должна различать local decisions и paid generation usage.

Перед полноценным live rollout нужен shadow mode: оценивать настоящие входящие события и policy без сообщений в Twitch. Оператору нужны реальные token totals и безопасные причины подавления, но не prompts, candidates и provider response bodies.

## 2. Mode contract

Оставить `AI_APPLICATION_ENABLED` безусловным global kill switch, default `false`. Добавить Runtime-only `AI_APPLICATION_MODE=shadow|active`:

| Значение | Provider evaluation | Durable decision | Send intent |
| --- | --- | --- | --- |
| global disabled | Нет | `provider_disabled` / suppression, как сейчас | Нет |
| `shadow` | Да, только при global enabled + channel opt-in | Сохраняется policy outcome и `wouldSend` | **Никогда** |
| `active` | Да, только при global enabled + channel opt-in | Сохраняется policy outcome | Только если final policy одобрила candidate |

Default mode — `shadow`, но global kill switch остаётся выключенным. Для active отправки нужны одновременно global enable, `AI_APPLICATION_MODE=active`, channel opt-in, running Runtime session, active auth/chat, отсутствие STOP и все существующие policy gates.

Mode не доступен через Dashboard settings API. Меняется только оператором в Runtime environment, с явным restart/rollout.

## 3. Shadow behavior

- Событие получает обычный idempotent evaluation claim до вызова provider.
- Decision и generation идут по обычному pipeline с теми же token limits и channel budget, что и active.
- Final response policy выполняется полностью. При запрете сохраняется её реальный reason code; при разрешённом candidate decision помечается как `shadow_mode` и `wouldSend=true`.
- Shadow не вставляет `response_send_intents`, не вызывает Helix queue и не раскрывает candidate text через Dashboard.
- Redelivery уже обработанного event не вызывает provider повторно.

## 4. Usage and safe observability

Pipeline уже возвращает нормализованные `usage` и `provider.name/model`. Durable allowlist для 6.8:
- provider name и model identifier;
- nullable input/output/total token counts;
- timestamp, source event ID, action, confidence, decision status, policy reason и `wouldSend`.

Не хранить prompt, system instruction, recent chat body, candidate text, provider response body, API key или полный exception. Dashboard отдаёт owner-scoped aggregates за последние 24 часа и ограниченный журнал решений. Денежную стоимость не рассчитывать без явного versioned pricing catalog; неизвестная цена не равна нулю.

Runtime health должен показывать idle/in-flight, last completed batch, last successful batch, bounded claimed/delivered/retried/dead-lettered/lease-lost counters и safe last error code. Raw exceptions, prompts, message text и secrets не входят в health response.

## 5. Pending intent safety

Переключение active → shadow/off не должно задерживать pending sends так, чтобы они неожиданно ушли при следующем active rollout. Pending intents при переходе из active в non-active должны быть безопасно cancelled/terminalized; уже dispatching requests остаются в пределах existing unknown/one-shot semantics. Новый active rollout не оживляет cancelled/unknown intents.

## 6. Acceptance

- Unit coverage всех mode combinations, включая precedence global kill switch.
- PostgreSQL integration: shadow decision с `wouldSend=true` и нулём intents; policy suppression сохраняет reason; redelivery не повторяет provider; mode transition не оживляет старые intents.
- Dashboard integration: два owners не видят чужую usage summary/decisions; response не включает candidate text, prompts, API key или raw provider response.
- Token aggregation: nullable usage, combined decision+generation usage, bounded integer validation, provider/model allowlist.
- Runtime health tests для consumer timestamps/counters и safe error codes.
- CI: Dashboard suites, server typecheck/unit/build, PostgreSQL/Redis integration, Docker/Compose, migrations/idempotency, API/Runtime readiness. Только mocked provider; no Twitch sends.

## 7. Out of scope

- Реальная автономная отправка или изменение production `AI_APPLICATION_ENABLED`.
- Provider failover, динамические модели и pricing-based budget.
- Multi-tenant onboarding и несколько Runtime replicas на одну bot identity.
- Streamlink/FFmpeg, raw audio/video capture, STT, screenshots и media retention — Stage 7.
- Любые browser-side AI credentials или media capture changes.

## 8. Безопасный rollout

Acceptance Slice 6.8 означает техническую готовность к shadow verification, но не включает provider calls в production автоматически. Оператор отдельно настраивает Runtime provider, проверяет cost/limits и включает global switch, сохраняя `AI_APPLICATION_MODE=shadow`. Переход на `active` — отдельное решение после анализа shadow decisions.

## 9. Implementation checkpoint

Реализовано:
- Runtime-only `AI_APPLICATION_MODE=shadow|active`, default `shadow`; `AI_APPLICATION_ENABLED=false` остаётся безусловным global kill switch;
- Shadow выполняет decision, generation и final policy, но не создаёт `response_send_intents` и не вызывает Helix queue;
- durable decision telemetry содержит только allowlisted action/confidence, provider/model, nullable token usage, policy outcome, `wouldSend` и content hash; свободные model rationale/responseIntent и candidate text не сохраняются;
- shadow decisions учитываются в pacing/duplicate protection, но выводятся отдельно от policy suppressions;
- при переходе из active в non-active pending intents канала отменяются; повторное включение active не оживляет отменённые intents;
- Runtime health содержит batch timestamps, counters и safe error codes;
- Dashboard read model показывает owner-scoped 24-hour usage/delivery aggregates, корректно игнорирует malformed usage и возвращает `null`, если валидных usage samples нет.

Кодовый checkpoint [48501ef](https://github.com/vladkom2-design/MADchatter/commit/48501ef15515b695b015507a3563b1b6c4e2cdd2) прошёл [CI run 46198476278](https://github.com/vladkom2-design/MADchatter/actions/runs/46198476278): 77 Dashboard suites, 182 server unit tests, 13 PostgreSQL/Redis integration tests, typechecks/builds, Docker/Compose, migrations and API/Runtime readiness. Финальный UI/documentation HEAD [ab633ac](https://github.com/vladkom2-design/MADchatter/commit/ab633ac295e05c239cdbb0a6891e4b970c867d57) прошёл полный [CI run 46199183587](https://github.com/vladkom2-design/MADchatter/actions/runs/46199183587). В CI использовался mocked provider; live AI/Twitch requests не выполнялись.

Slice 6.8 принят. Отдельная operator decision по включению live shadow provider calls всё ещё обязательна; приёмка 6.8 не включает production activation автоматически. Следующий этап проекта — Stage 7: Server-side Stream Awareness and Media Context.

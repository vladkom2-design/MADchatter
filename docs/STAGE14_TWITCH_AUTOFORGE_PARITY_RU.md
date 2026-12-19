# Stage 14 — Twitch AutoForge parity

**Статус на 2026-12-19:** Stage 14.1, 14.2a/b приняты. Первый server slice 14.3a/14.3b прошёл Server + PostgreSQL/Redis/Compose + Stage 9.4 chaos CI #50433766677. Переключатель Participation Awareness и DB persistence assertion прошли полный CI #50435785887. Ранний response pacing gate и транзакционная блокировка под channel row lock прошли Server проверки (#50437426193, #50437750119). Интеграционные фикстуры переводят предыдущие response intents на 2 часа; диагностические сообщения добавлены к claim assertions; budget-loop fixture теперь отдельно старит response intents на 2 часа, чтобы тест лимита evaluation не зависел от send cooldown/rolling quota. Текущий срез включает Manual Forge `sent`/`dispatching`/`unknown` в pre-inference и final pacing без дублирования AI intents; PostgreSQL/Redis/Compose CI выявил 42P08 в тестовом INSERT manual queue fixture: один UUID bind повторно использовался при формировании строкового Twitch message id. Исправлено использованием отдельного фиксированного тестового message id; новая проверка CI ожидается.
**Дата аудита:** 2026-12-19.
**Scope:** один owner, один собственный Twitch-канал, одна bot identity. Multi-bot, Kick и Joystick не входят в этот перенос.

## 1. Цель и архитектурная граница

Перенести autonomous Twitch AutoForge из browser hook в server Runtime. На целевом пути Runtime получает Twitch chat event, применяет deterministic server policy, вызывает локальную decision model и только при положительном решении вызывает paid generation. Все ответы проходят через один существующий durable sender.

Dashboard остаётся control/read UI. Он не должен запускать таймеры AutoForge, локальные AI SDK вызовы, inference, browser capture или прямую генерацию. Browser AutoForge и server decision consumer не должны работать одновременно для одной Twitch-сессии.

## 2. Stage 14.1 — parity matrix (аудит исходного кода)

| Поведение | Browser single-bot AutoForge (`src/hooks/useAutoForge.ts`) | Server path (`channelDecisionOutboxConsumer` / `channelDecisionPipeline` / `responsePolicy`) | Статус |
| --- | --- | --- | --- |
| Trigger/cadence | Browser 1-second heartbeat, scheduled `autoForgeNextActionMs`, interval mode, urgent mention attempt with 30-second cooldown; Force/Supercharge | Только EventSub chat-message outbox запускает evaluation; timestamped transcript из Media Worker может дополнять server context для chat event, если доступен. `next_evaluation_ms` пока не запускает отдельный scheduler. Независимые transcript-only opportunities остаются Stage 17 | **Current server path partial; Stage 14.3 сохраняет chat-event-only trigger**, без второго model loop |
| Mention/reply | Scans last 15 chat messages for username variants, `@mention`, and spoken mention transcript; direct urgency can bypass normal interval | Exact `@botLogin` on triggering message or reply parent login; no fuzzy matching and no transcript-only mention trigger | **Partial** |
| STOP / authorization / session | Browser store `botsGlobalStop`, execution-scope invalidation; UI/local session gates | Server checks global STOP, account authorization/revocation, channel AI opt-in, chat connectivity, session generation/lease at claim and completion | **Core server safety gate exists** |
| Quiet / direct-only | Manual quiet, explicit temporary quiet and participation helper; direct mention/reply treated as obligation | Server `quiet` and `direct_only` deterministically require a direct address on the triggering event | **Basic parity; temporary quiet-window semantics not yet modeled server-side** |
| Participation awareness | Saturation, healthy human thread, bot-only loop, obligation vs optional opportunity, stream-companion evidence/ticket, adaptive threshold | Server pre-inference gate: 4 human messages from at least 2 people in 20 seconds; direct @bot mention/reply bypasses. Dashboard exposes `awarenessEnabled` as a server-persisted toggle (default on). Bot-loop detection, obligation scoring and adaptive thresholds remain incomplete | **First deterministic awareness gate + explicit server control implemented** |
| Cheap pre-AI admission | `vibeCheck`, stream-offline heuristic, activity spike, mention bypass, manual forge/event-floor contention | Recent-human-conversation gate and global pacing gate now run before local inference. Pacing includes AutoForge send intents and Manual Forge queue rows in `dispatching`/`sent`/`unknown` states; AI queue rows are not double-counted. Offline heuristic, stream activity spikes and manual Forge/event-floor contention remain separate gaps | **Partial; human activity + durable send pacing gates implemented, combined CI pending** |
| Persona/context | Browser memory retrieval, pinned/golden memory, director notes, sentiment, anti-repetition, thread context, jokes, R34L, user profile and session signals | Server-owned persona, bounded recent chat, stream metadata/transcript and durable memories/profiles/jokes/episodes | **Partial; server owns core context but not all current browser features** |
| Rules | `evaluateAllRules` runs configured rules and may execute rule actions in the browser path | No equivalent user-configurable AutoForge rule engine in the server decision pipeline | **Missing; must be inventoried separately from Stage 15 Smart Replies** |
| Rate/cooldown | `actionRateLimiter`, per-action limits, cadence floor, urgent cooldown, adaptive silence backoff, manual-activity cooldown and delayed quick follow-up | Server evaluations: 20/10 min and 60/hour. Sends: 8/10 min and 30/hour, 15-second minimum gap; Stream Companion: 90-second opener gap, 15-second follow-up gap, maximum 2 follow-ups. Manual Forge durable dispatches now contribute to the global 15s/rolling send pacing both before inference and at final intent creation | **Partial; shared manual-activity pacing implemented; configurable per-action pacing/backoff still missing** |
| Anti-repeat | `analyzeRepetition` context and semantic near-duplicate check over recent sent messages | Exact normalized duplicate + durable content-hash duplicate remain; final policy additionally compares a candidate with this bot's recent messages from the last 10 minutes using Unicode token Jaccard overlap (minimum 5 unique tokens, threshold 0.82) | **Partial; deterministic lexical near-duplicate guard implemented, embedding/semantic scorer missing** |
| Decision/generation | Browser `autoforgeDecide` plus provider SDK/generation in frontend process; action branches can call browser platform sender | Local server decision model + paid server generation gateway; schema/confidence validation; no paid generation on deliberate silence | **Core server model chain exists** |
| Shadow / active | Browser dry-run is a UI/runtime behavior; not the server delivery contract | `shadow` still performs paid generation after a positive local decision, persists only metadata/hash and creates no send intent. `active` creates durable send intent | **Server semantics exist; shadow is not free** |
| Sender reliability | Hook calls `getPlatformSendFn` and maintains browser scope/watchdog/timers | Existing response send intent → durable Twitch send queue → Runtime sender with session fencing and delivery status | **Server sender is the target and should be the only sender** |
| Token/USD budget | Browser path relied on provider/account trial handling and local token telemetry | Stage 14.2a adds `channel_decision_cost_reservations` against the same `ai_owner_monthly_budgets` and `ai_model_rate_cards` as Manual Forge; reserve-before-frame/provider, actual token settlement, indeterminate charge and expired-reservation recovery | **Core hard owner/month USD gate implemented and accepted by CI #50424823955** |

## 3. Critical cutover findings

### 3.1 A second browser loop is still present

`src/hooks/useAutoForge.ts` and `src/hooks/useAutoForgeBot.ts` previously ran browser timers/decision/sender for Twitch. Stage 14.2b now makes both hooks server-exclusive for platform `twitch`: no browser heartbeat/listeners, local decision or provider generation, and no browser send; delayed/in-flight sends are fenced when the platform changes. Legacy Kick/Joystick behavior remains unchanged. This is accepted by Dashboard CI #50426365922. **Resolved for Twitch target scope**; server Runtime is the only autonomous owner.

### 3.2 Autonomous AutoForge has no monthly USD reservation

`ChannelDecisionOutboxConsumer` now requires `PostgresChannelDecisionCostBudgetRepository` whenever autonomous generation is enabled and a valid paid provider is configured. Manual Forge and AutoForge share the exact owner/month counters and provider/model rate card. Reservation happens before frame capture and provider handoff; the durable marker rechecks session/account/channel STOP/quiet/direct-only, exact provider/model/rate-card prices and Vision capability; actual usage settles the reservation; ambiguous handoff is charged as indeterminate; stale pre-marker reservations release while post-marker ones are conservatively charged. This is accepted by Server + PostgreSQL/Redis/Compose CI #50424823955. **Resolved as an implementation blocker**, but operator must still configure the exact provider/model rate card and positive owner/month limit.

### 3.3 Last observed deployment state was not active

The last `/api/application/state` result supplied during deployment checks reported `aiEnabled: false` and `automation.reason: channel_ai_disabled`. The last recorded deployment mode was `shadow`. No more recent live `/api/application/state` or Runtime health result is available in this audit, so the current deployed flags/session cannot be claimed as ready.

### 3.4 Live-media fail-closed behavior

When stream metadata is not offline, the current server decision pipeline expects a frame unless `AI_ALLOW_TEXT_ONLY_DEGRADED_MODE` is explicitly enabled. With missing frame, Vision disabled or media worker unavailable and degraded mode false, the decision can complete but paid generation is skipped. That is safe, but a text-only deployment must explicitly choose and document its degraded-mode policy. Vision/media settings remain operator-managed.

## 4. Server resources and desktop load

The intended architecture is server-hosted: Ollama decision model, paid generation gateway, Streamlink/FFmpeg extraction, Whisper transcription and Twitch sender run in Docker on the Debian server. Dashboard sends control requests only. This avoids placing the model, video extraction or transcription load on the streaming PC. The server still needs capacity for its bounded model/media containers; a live smoke test must observe CPU/RAM and queue latency on the server.

## 5. Stage 14.2–14.3 — required before any active live test

1. ~~Add autonomous provider-cost reservation/settlement~~ — completed in Stage 14.2a, CI #50424823955.
2. ~~Disable the browser Twitch decision/timer/send loop~~ — completed in Stage 14.2b, CI #50426365922. Manual Forge UI stays independent; server Runtime is the only autonomous Twitch owner.
3. In progress: expose sanitized AutoForge server controls/status. Stage 14.3a adds deployment flags and a local decision-model health probe to the read model, and the Dashboard separates channel/session gates from paid reply-pipeline readiness (provider health, budget/rate card and media policy). Stage 14.3b adds the pre-inference human-conversation restraint, lexical near-duplicate suppression and a Dashboard switch for `awarenessEnabled`; the switch changes only the persisted server policy, not browser execution. The Runtime mode remains read-only in the Dashboard; `active` requires a separate operator action and must never be enabled automatically.
4. Add a conservative first-live profile, with strict evaluation/send quotas and a test procedure for rollback to shadow/STOP. Do not copy multi-bot, Kick or Joystick behavior.
5. Complete parity or explicitly defer each browser behavior in the matrix above. Missing rules, participation-awareness, per-action limits, semantic anti-repeat and temporary quiet windows must be visible as deliberate differences, not silently assumed to exist.
6. Stage 14.3 must retain the existing chat-event trigger and use the already available bounded timestamped Media Worker transcript only as additional context for that chat-triggered evaluation. Do not start a new transcript polling/trigger loop in Stage 14. Independent transcript-only opportunities, adjacent-segment correlation and segment-window deduplication are deferred to Stage 17; Media Worker never calls the paid provider directly.

## 6. Active-mode acceptance gate

Do not set `AI_APPLICATION_MODE=active` for the Twitch channel until all are true:
- exactly one autonomous owner: server Runtime; browser Twitch AutoForge is disabled;
- global `AI_APPLICATION_ENABLED=true`, server-local `DECISION_RUNTIME_ENABLED=true`, channel `ai.enabled=true`, connected EventSub/chat and active bot authorization;
- paid provider is configured server-side and exact provider/model rate card plus owner/month budget are present;
- automatic generation reserves/settles against that budget before provider handoff;
- STOP, quiet/direct-only, dedupe, pacing, evaluation quotas and sender fencing have server regression coverage;
- frame/Transcript policy is explicitly selected: either server Vision + media workload is healthy, or operator-approved text-only degraded mode is enabled;
- user/operator explicitly approves active mode after a shadow rehearsal. Shadow may cost money but must never send.

Real live broadcast remains an operational acceptance activity, not a prerequisite for code development. It may be performed as an early, controlled shadow rehearsal after Stage 14.2; actual automatic chat sending must wait for the active-mode gate above. Stage 19 remains the consolidated final live acceptance record.

## 7. Stage 14.1 result and next step

Stage 14.1 source audit and Stage 14.2a/b are accepted by CI. Stage 14.3a diagnostics and the first Stage 14.3b policy slice are implemented in the branch but await aggregate CI; neither is accepted yet. 14.3a publishes sanitized Runtime deployment flags, checks whether the configured local decision model is present and shows separate Dashboard readiness for the channel/session, decision model, paid provider, monthly budget/rate card and frame/degraded-mode policy. 14.3b suppresses optional responses before local inference during a sufficiently active human exchange and adds a lexical near-duplicate guard against this bot's own recent output. These changes do not switch Runtime mode or enable AI. **Next: continue Stage 14.3 deterministic participation/pacing parity and the remaining AutoForge HUD/control APIs**, retaining chat-event-only triggering and server transcript as optional context. Independent transcript-only triggers remain Stage 17. No deployment flags were enabled.

## Stage 14.2 acceptance — autonomous cost gate + Twitch browser ownership cutover

### Stage 14.2a — shared monthly USD reservation (accepted)
- Migration `0018_channel_decision_cost_reservations.sql` and Drizzle schema mirror add one durable reservation per `channel_decision`.
- AutoForge uses the exact same `ai_owner_monthly_budgets` and `ai_model_rate_cards` as Manual Forge. No independent second budget or default prices.
- The upper-bound cost is reserved before frame capture and paid generation. Input allowance uses the full UTF-8 byte upper bound for text plus 16,384 tokens for one image; output allowance is bounded by the generation maximum.
- The final provider marker rechecks current decision/session lease, account/owner status, channel AI opt-in, global STOP, quiet/direct-only, exact provider/model and exact rate-card prices; if Vision was required, provider Vision capability must still be enabled.
- Successful usage settles against the shared monthly counters. Missing usage or ambiguous post-marker failure is charged conservatively as reserved/indeterminate. Expired pre-marker reservations release; expired post-marker reservations become indeterminate.
- PostgreSQL integration test verifies Manual Forge and AutoForge compete for the same owner/month budget; over-budget and missing rate card block the paid call; STOP/direct-only/Vision changes before marker block handoff; crash recovery distinguishes pre/post marker.
- **Acceptance:** [aggregate CI #50424823955](https://github.com/vladkom2-design/MADchatter/actions/runs/50424823955) — Server typecheck/unit/build and PostgreSQL/Redis/Compose integration success; migration 0018 and idempotent rerun, shared budget integration, API/Runtime readiness and Stage 9.4 chaos regression passed.

### Stage 14.2b — Twitch browser AutoForge disabled (accepted)
- `shouldRunBrowserAutoForge(platform)` centralizes ownership: Twitch = server-owned, legacy platforms retain their browser path.
- Single-bot `useAutoForge` installs no Twitch heartbeat/Force/visibility listeners and returns before local decision/generation. It has a dynamic platform guard before immediate/delayed sender handoff and before scheduling browser follow-ups.
- Multi-bot `useAutoForgeBot` likewise installs no browser loop for a Twitch bot, re-evaluates bot platform when it changes, and guards each sender handoff. This does not introduce or enable multi-bot Twitch support.
- `scripts/check-stream-companion.mjs` now runs its browser-owned legacy behavior fixtures on Kick, and separately proves that Twitch creates no browser decision/generation/send after heartbeat or Force, and that a legacy decision in flight cannot send after switching to Twitch.
- Manual Forge remains available through Stage 13.5 server operation UI. Browser provider SDK legacy code is not removed globally; final cleanup remains Stage 18.
- **Acceptance:** [aggregate CI #50426365922](https://github.com/vladkom2-design/MADchatter/actions/runs/50426365922) — Dashboard typecheck, 80/80 regression suites and production build success. Server/Compose/Media jobs correctly skipped because only Dashboard/browser-hook areas changed.

### Remaining active-mode blockers after Stage 14.2
- AutoForge deterministic policy parity is still incomplete: fuzzy/spoken mention/reply evidence, broader participation awareness/saturation and bot-loop checks, embedding-based semantic anti-repeat, per-action pacing/manual-activity cooldown, configurable quiet windows and user rules remain gaps or deliberate deferrals. The first active-human-conversation restraint and lexical near-duplicate guard are implemented in the branch pending CI.
- Runtime control plane/HUD must expose mode, STOP, quiet/direct-only, readiness, budget and suppression reasons with explicit operator mode transitions.
- Stage 14.3 keeps chat-event-only triggering and completes deterministic policy parity; server transcript remains optional context on chat events. Independent transcript-only trigger is deferred to Stage 17. Stage 14.3a/14.3b code changes are not accepted until aggregate CI passes and are not a live/active acceptance result.
- Real stream/provider testing was not run by CI. AI, channel AI, media, manual worker and active-send flags were not enabled. Shadow may incur cost and never auto-sends; active still needs a separate explicit operator decision after the remaining gates.

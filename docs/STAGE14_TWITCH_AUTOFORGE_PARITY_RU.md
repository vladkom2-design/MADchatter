# Stage 14 — Twitch AutoForge parity

**Статус:** Stage 14.1 parity inventory completed as a source audit; Stage 14.2 implementation not started. No active-send or production flag was changed.
**Дата аудита:** 2026-12-19.
**Scope:** один owner, один собственный Twitch-канал, одна bot identity. Multi-bot, Kick и Joystick не входят в этот перенос.

## 1. Цель и архитектурная граница

Перенести autonomous Twitch AutoForge из browser hook в server Runtime. На целевом пути Runtime получает Twitch chat event, применяет deterministic server policy, вызывает локальную decision model и только при положительном решении вызывает paid generation. Все ответы проходят через один существующий durable sender.

Dashboard остаётся control/read UI. Он не должен запускать таймеры AutoForge, локальные AI SDK вызовы, inference, browser capture или прямую генерацию. Browser AutoForge и server decision consumer не должны работать одновременно для одной Twitch-сессии.

## 2. Stage 14.1 — parity matrix (аудит исходного кода)

| Поведение | Browser single-bot AutoForge (`src/hooks/useAutoForge.ts`) | Server path (`channelDecisionOutboxConsumer` / `channelDecisionPipeline` / `responsePolicy`) | Статус |
| --- | --- | --- | --- |
| Trigger/cadence | Browser 1-second heartbeat, scheduled `autoForgeNextActionMs`, interval mode, urgent mention attempt with 30-second cooldown; Force/Supercharge | Сейчас только EventSub chat-message outbox; один evaluation per eligible event; model `next_evaluation_ms` не запускает scheduler. Целевой Stage 14.3 добавляет finalized timestamped transcript opportunities в тот же durable decision gate | **Current server path partial; transcript trigger planned in 14.3**, без второго model loop |
| Mention/reply | Scans last 15 chat messages for username variants, `@mention`, and spoken mention transcript; direct urgency can bypass normal interval | Exact `@botLogin` on triggering message or reply parent login; no fuzzy matching and no transcript-only mention trigger | **Partial** |
| STOP / authorization / session | Browser store `botsGlobalStop`, execution-scope invalidation; UI/local session gates | Server checks global STOP, account authorization/revocation, channel AI opt-in, chat connectivity, session generation/lease at claim and completion | **Core server safety gate exists** |
| Quiet / direct-only | Manual quiet, explicit temporary quiet and participation helper; direct mention/reply treated as obligation | Server `quiet` and `direct_only` deterministically require a direct address on the triggering event | **Basic parity; temporary quiet-window semantics not yet modeled server-side** |
| Participation awareness | Saturation, healthy human thread, bot-only loop, obligation vs optional opportunity, stream-companion evidence/ticket, adaptive threshold | Server passes profile/manual mode/awareness flag to the decision prompt; deterministic gate only covers STOP and manual mode. Stream Companion has fixed send pacing/follow-up caps | **Partial; deterministic awareness state and reason codes missing** |
| Cheap pre-AI admission | `vibeCheck`, stream-offline heuristic, activity spike, mention bypass, manual forge/event-floor contention | Every fresh eligible chat event can reach the local decision model subject to evaluation count quotas; no equivalent activity/saturation pre-gate | **Missing** |
| Persona/context | Browser memory retrieval, pinned/golden memory, director notes, sentiment, anti-repetition, thread context, jokes, R34L, user profile and session signals | Server-owned persona, bounded recent chat, stream metadata/transcript and durable memories/profiles/jokes/episodes | **Partial; server owns core context but not all current browser features** |
| Rules | `evaluateAllRules` runs configured rules and may execute rule actions in the browser path | No equivalent user-configurable AutoForge rule engine in the server decision pipeline | **Missing; must be inventoried separately from Stage 15 Smart Replies** |
| Rate/cooldown | `actionRateLimiter`, per-action limits, cadence floor, urgent cooldown, adaptive silence backoff, manual-activity cooldown and delayed quick follow-up | Server evaluations: 20/10 min and 60/hour. Sends: 8/10 min and 30/hour, 15-second minimum gap; Stream Companion: 90-second opener gap, 15-second follow-up gap, maximum 2 follow-ups | **Partial; fixed durable limits exist, configurable per-action/manual cooldown/backoff missing** |
| Anti-repeat | `analyzeRepetition` context and semantic near-duplicate check over recent sent messages | Exact normalized duplicate against recent chat plus durable content-hash duplicate check against send intents/shadow decisions | **Partial; semantic repetition scorer missing** |
| Decision/generation | Browser `autoforgeDecide` plus provider SDK/generation in frontend process; action branches can call browser platform sender | Local server decision model + paid server generation gateway; schema/confidence validation; no paid generation on deliberate silence | **Core server model chain exists** |
| Shadow / active | Browser dry-run is a UI/runtime behavior; not the server delivery contract | `shadow` still performs paid generation after a positive local decision, persists only metadata/hash and creates no send intent. `active` creates durable send intent | **Server semantics exist; shadow is not free** |
| Sender reliability | Hook calls `getPlatformSendFn` and maintains browser scope/watchdog/timers | Existing response send intent → durable Twitch send queue → Runtime sender with session fencing and delivery status | **Server sender is the target and should be the only sender** |
| Token/USD budget | Browser path relies on provider/account trial handling and local token telemetry | Server AutoForge counts evaluations and stores token telemetry, but the consumer/pipeline is not wired to Stage 13.3b `PostgresAIOperationCostBudgetRepository` reservation/settlement | **Critical blocker: no hard owner/month USD budget for autonomous generation** |

## 3. Critical cutover findings

### 3.1 A second browser loop is still present

`src/hooks/useAutoForge.ts` remains a live single-bot implementation for Twitch: it imports `autoforgeDecide`, runs its own 1-second heartbeat, has no `platform === 'twitch'` server-only short-circuit, and calls `getPlatformSendFn` in its send branches. Stage 13.5 only moved Manual Forge Generate/Refine; it did not cut over AutoForge. Enabling server `active` while this browser hook is also enabled can produce two independent decision/generation/delivery paths. The Twitch browser loop must be disabled/cut over before server active mode is allowed.

### 3.2 Autonomous AutoForge has no monthly USD reservation

`ChannelDecisionOutboxConsumer` constructs `ChannelDecisionGenerationPipeline` and `ResponsePolicyApplicationService` without `PostgresAIOperationCostBudgetRepository`. The server enforces evaluation-count quotas (20 evaluations per 10 minutes, 60 per hour) and send pacing (8 messages per 10 minutes, 30 per hour, minimum 15 seconds; Stream Companion has stricter fixed limits), but it does not reserve and settle monetary cost against the Stage 13.3b owner/month budget before autonomous paid generation. These count limits are not a substitute for a dollar cap. This must be fixed before any paid active trial.

### 3.3 Last observed deployment state was not active

The last `/api/application/state` result supplied during deployment checks reported `aiEnabled: false` and `automation.reason: channel_ai_disabled`. The last recorded deployment mode was `shadow`. No more recent live `/api/application/state` or Runtime health result is available in this audit, so the current deployed flags/session cannot be claimed as ready.

### 3.4 Live-media fail-closed behavior

When stream metadata is not offline, the current server decision pipeline expects a frame unless `AI_ALLOW_TEXT_ONLY_DEGRADED_MODE` is explicitly enabled. With missing frame, Vision disabled or media worker unavailable and degraded mode false, the decision can complete but paid generation is skipped. That is safe, but a text-only deployment must explicitly choose and document its degraded-mode policy. Vision/media settings remain operator-managed.

## 4. Server resources and desktop load

The intended architecture is server-hosted: Ollama decision model, paid generation gateway, Streamlink/FFmpeg extraction, Whisper transcription and Twitch sender run in Docker on the Debian server. Dashboard sends control requests only. This avoids placing the model, video extraction or transcription load on the streaming PC. The server still needs capacity for its bounded model/media containers; a live smoke test must observe CPU/RAM and queue latency on the server.

## 5. Stage 14.2–14.3 — required before any active live test

1. Add autonomous provider-cost reservation/settlement using the exact Stage 13.3b model rate card and owner/month budget. Reserve before the paid generation handoff; settle usage; mark ambiguous provider outcomes indeterminate; missing/exhausted budget blocks the call.
2. Add a hard server-only Twitch AutoForge ownership gate in the frontend: when platform is Twitch, the browser single-bot hook must not execute `autoforgeDecide`, its autonomous timer, generation or send. Keep manual Forge UI separate. The Runtime is the only autonomous decision owner.
3. Expose sanitized AutoForge server controls/status: observe/shadow/active mode, channel AI opt-in, STOP, quiet/direct-only, participation profile, budget readiness and explicit warnings that shadow may incur paid calls. `active` requires an explicit operator action and must never be enabled during deployment automatically.
4. Add a conservative first-live profile, with strict evaluation/send quotas and a test procedure for rollback to shadow/STOP. Do not copy multi-bot, Kick or Joystick behavior.
5. Complete parity or explicitly defer each browser behavior in the matrix above. Missing rules, participation-awareness, per-action limits, semantic anti-repeat and temporary quiet windows must be visible as deliberate differences, not silently assumed to exist.
6. In Stage 14.3 add finalized timestamped transcript opportunities through the same durable inbox/outbox, context assembler, local decision gate and response policy. Correlate adjacent chat/transcript evidence and deduplicate by stream/session generation + transcript segment/window; no direct paid-provider call from Media Worker and no second AI worker.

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

Stage 14.1 parity audit is complete as a source-level review. **Next: Stage 14.2 implementation**, starting with autonomous USD reservation/settlement and disabling the parallel browser Twitch AutoForge path. Stage 14.3 then adds finalized transcript opportunities to the same event/decision path, preserving one server decision loop. No code/runtime/deployment flags were changed by this audit.
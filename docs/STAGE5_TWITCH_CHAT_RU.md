# Stage 5 — Server-side Twitch Chat

**Status: Stages 5.1–5.5 are implemented; Stage 5.5 code is CI-accepted and its live single-channel operation was manually confirmed by the operator on 2026-11-28.** Twitch OAuth, chat receive and chat send are server-owned. The Dashboard uses the server session/SSE/API adapter; the legacy browser TMI/Implicit Grant path is no longer the Twitch chat path. MVP remains one owner channel and one already-authorized bot account; multi-tenant onboarding and multi-Runtime scaling are not part of this acceptance. Historical rollout gates below are kept as records of the state at the time each slice was developed.

## Transport decision

Use Twitch's currently preferred chat integration:

- Receive chat via EventSub WebSocket, subscription type 'channel.chat.message'.
- Send chat via Helix POST /helix/chat/messages.
- Do not migrate the browser tmi.js socket into a server-side IRC socket as the primary design. Twitch documents IRC as a limited legacy interface and recommends EventSub + API for new integrations.
- Keep Twitch IRC as a separately evaluated fallback only if a concrete EventSub/Helix capability gap is found during migration.

Official documentation:
- https://dev.twitch.tv/docs/chat/send-receive-messages/
- https://dev.twitch.tv/docs/chat/authenticating/
- https://dev.twitch.tv/docs/eventsub/handling-websocket-events/
- https://dev.twitch.tv/docs/chat/irc-migration/

## OAuth scope impact

Before Stage 5.1, the OAuth client requested chat:read + chat:edit for IRC; Stage 5.1 replaces them with user:read:chat + user:write:chat for the current EventSub/Helix user-token flow.

The EventSub user-token path requires:
- user:read:chat for receiving channel chat messages as the bot user.
- user:write:chat for sending chat messages as that bot user.

The user-token EventSub/Helix path does not require the Cloud Chatbot app-token scopes user:bot or channel:bot. The EventSub condition's user_id must match the user access token. The bot account must be able to join the target chat; for sending, Twitch must permit the sender to chat in that channel. The current bot account is already a moderator there.

The OAuth authorization scope list and validation requirements must be changed together. Existing linked bot accounts will need to reauthorize to grant the new scopes. Use the existing auth_status=reauth_required flow and Dashboard prompt; do not silently keep retrying with insufficient scopes. Do not remove the legacy browser chat connection until the server-side replacement is fully verified.

## Runtime architecture

1. Runtime owns one EventSub WebSocket connection for the MVP bot identity and the configured broadcaster channel.
2. Runtime connects to Twitch EventSub WebSocket, handles session_welcome, keepalive, session_reconnect, revocation and connection close.
3. After welcome, Runtime creates the channel.chat.message subscription through Helix using the current user access token and EventSub session ID.
4. EventSub messages are validated, normalized into a server-owned chat event model and deduplicated by Twitch message ID.
5. The canonical event is durably accepted into PostgreSQL runtime_inbox + outbox_events under the current session generation. This is the server-owned handoff boundary for the later application/AI consumer; the browser is never an execution source.
6. Send requests enter a server-side queue with bounded concurrency, message validation, per-account/channel rate limiting, retry classification and cancellation.
7. Helix send uses broadcaster ID, bot sender ID, message text and optional reply_parent_message_id. The send result's message ID and drop reason are mapped into a stable internal result.
8. On HTTP 401, the Helix client calls TwitchTokenLifecycleService.refreshAfterUnauthorized() with the exact rejected access token and retries the request at most once with the returned rotated token.
9. Runtime publishes sanitized chat events and connection/send status to the API's authenticated event stream. No OAuth tokens, refresh tokens or internal transport credentials reach the Dashboard.

## Compatibility requirements from legacy src/lib/twitch.ts

Before cutover, map and preserve:
- normalized incoming chat messages and Twitch message IDs;
- sender login, display name, user ID, color, badges, emotes and reply metadata where available;
- self-message detection and bot identity;
- reply targeting and reply_parent_message_id;
- message send cancellation and identity/session changes;
- duplicate suppression, queueing and existing rate-limit policy;
- NOTICE/drop reasons and operator-visible status;
- channel join/connection state and reconnect behavior;
- ordering and delivery confirmation semantics.

Do not assume every IRC NOTICE has a one-to-one EventSub equivalent. Use Helix send response drop_reason and the relevant EventSub chat notification types for the UI's supported status surface. Document unsupported legacy events rather than fabricating parity.

## Implementation slices

### 5.1 — EventSub WebSocket transport
- server-only WebSocket client and lifecycle;
- welcome/keepalive/reconnect/revocation state machine;
- authenticated subscription creation;
- parser/normalizer and message-ID dedupe;
- unit tests with fake WebSocket and Helix transport.

### 5.2 — Helix chat sender
- server-only Send Chat Message client;
- optional threaded reply;
- one-retry 401 integration with token lifecycle;
- drop reason mapping, bounded send queue, rate limiting and cancellation.

### 5.3 — Runtime chat session
- bind one bot identity to one configured broadcaster with a PostgreSQL lease and generation fence;
- own EventSub, Redis consumer group, PostgreSQL inbox/outbox and the Helix send queue;
- recover pending Redis messages with XAUTOCLAIM and ACK+XDEL only after durable PostgreSQL acceptance;
- idempotent replay across worker crash, duplicate delivery and the post-commit/pre-ACK crash window;
- generation-aware replay of messages received before an old session's stop boundary, while fencing later stale events;
- graceful stop/drain and lease release; sanitized session/consumer health;
- real Redis/PostgreSQL integration tests and Runtime container readiness.

### 5.4 — API event delivery and thin Dashboard adapter
- authenticated SSE or WebSocket from API to Dashboard;
- sanitized incoming messages and status only;
- API send command, never direct Twitch credentials;
- no browser TMI/IRC connection, polling loop, scheduler or AI workload.

### 5.5 — Coordinated frontend cutover
Only after 5.1–5.4 pass integration:
- route message display and sends through the server;
- remove browser Twitch token consumers and Implicit Grant;
- remove tmi.js browser read/send connections and legacy session persistence;
- verify the Dashboard remains a lightweight control surface.

## Acceptance criteria

- No Twitch WebSocket/IRC connection is opened by the browser.
- No access token or refresh token is returned to or persisted by the frontend.
- Runtime can durably accept a chat message into PostgreSQL inbox/outbox exactly once per EventSub message ID; the outbox is the stable handoff to a future application/AI consumer.
- Runtime can send a normal message and a reply, and correctly surface Helix rejection/drop reasons.
- 401 refresh rotates and persists both tokens; concurrent 401 requests do not cause duplicate refresh.
- EventSub reconnect does not lose the active subscription or duplicate already-processed messages.
- Runtime shutdown closes/cancels pending sends, drains already received EventSub notifications, stops the consumer and releases its session lease.
- CI tests cover WebSocket lifecycle, parsing, duplicate delivery, retry/cancellation, real Redis/PostgreSQL consumer recovery, crash replay, session lease/generation fencing, production build and Runtime readiness.
- The old browser path remains available until the full server path is accepted; no intermediate broken UI cutover.

 
## Stage 5.1 — EventSub WebSocket transport

Runtime supports one configured bot identity and one broadcaster channel. **Keep `TWITCH_EVENTSUB_ENABLED=false` in the live deployment until the Stage 5.5 coordinated frontend cutover and live one-channel smoke test are complete.** Stage 5.3 now includes a Runtime session lease, Redis Stream consumer group, PostgreSQL inbox/outbox durable handoff, pending recovery and session-generation fencing. It still does not expose chat events to the Dashboard or run the future AI/decision workers.

```dotenv
TWITCH_EVENTSUB_ENABLED=true
TWITCH_BOT_USER_ID=<authorized bot Twitch user ID>
TWITCH_BROADCASTER_USER_ID=<target broadcaster Twitch user ID>
```

The implementation consists of:
- `server/src/chat/eventsub/eventSubClient.ts` — WebSocket lifecycle, 10-second Welcome deadline, 8-second Helix subscription budget, keepalive watchdog, Twitch graceful handoff, fresh-session reconnect after unexpected close, and subscription revocation handling.
- `server/src/chat/eventsub/eventSubApiClient.ts` — creates the `channel.chat.message` WebSocket subscription through Helix with the session ID returned by `session_welcome`; handles a single reactive 401 token refresh.
- `server/src/chat/eventsub/chatMessage.ts` — validates and normalizes message identity, fragments/emotes/mentions, badges, reply metadata, timestamps and bot-self identity.
- `server/src/chat/eventsub/redisChatEventPublisher.ts` — atomically writes normalized events plus session/generation metadata to Redis Stream and stores the stream entry ID in a 24-hour EventSub dedupe key. Unprocessed entries are not trimmed on append.
- Fake WebSocket and HTTP tests cover welcome/subscription, notification normalization, duplicate delivery, graceful reconnect without resubscribe, unexpected-close fresh session and resubscription, revocation, API 401 refresh and safe provider errors.

Twitch graceful reconnect is different from ordinary network loss: the reconnect URL is used unchanged only when it is WSS on the exact official host `eventsub.wss.twitch.tv`, standard WSS port, and either root path `/` (as shown in Twitch's reconnect example) or `/ws` (the initial connection path); subscriptions are carried to the new socket, and the old socket is closed only after the new socket welcomes. Unexpected close/keepalive expiry creates a new WebSocket session and a new Helix subscription. Twitch does not replay notifications missed while a completely new session is being established.

Stage 5.1 deliberately stopped at the Redis Stream boundary; Stage 5.3 adds the Runtime consumer group and durable PostgreSQL handoff. Stage 5.4 now streams sanitized events from the PostgreSQL outbox to the Dashboard. Redis entries are retained until the consumer commits the inbox/outbox transaction, then XACK and XDEL happen atomically. This avoids trimming unconsumed pending entries; monitor Redis disk usage and consumer lag during outages. EventSub dedupe markers expire after 24 hours, while PostgreSQL inbox IDs provide durable idempotency.

**Stage 5.1 accepted.** GitHub Actions run 46092656388 for commit 4dee4e7fa5ee27a7375fa5217a6cc29abf267e24 completed with success.


### Stage 5.1 CI acceptance — 2026-11-28

GitHub Actions run **46092656388** completed successfully for commit **4dee4e7fa5ee27a7375fa5217a6cc29abf267e24**.

Verified:
- TypeScript typecheck and production build;
- 76 unit tests passed, 0 failed;
- Docker Compose validation and server image build;
- PostgreSQL and Redis startup/readiness;
- real Redis OAuth-state smoke test;
- both SQL migrations applied;
- 6 PostgreSQL/Redis integration tests passed, including atomic Redis Stream append/dedupe;
- API and Runtime containers started and passed readiness checks;
- environment cleanup completed.

The final security-hardening commit validates EventSub reconnect URLs against the exact Twitch EventSub host/path and includes a regression test for an untrusted reconnect hostname. No browser chat transport or frontend token flow was removed.

**Stage 5.2 completed:** Helix Send Chat Message client, reply support, bounded in-memory send queue/rate limiting, cancellation and one-retry 401 integration with the Runtime token lifecycle. The next implementation slice is Stage 5.3 Runtime Chat Session.


## Stage 5.2 — Helix Send Chat Message

### Server-side sender

`server/src/chat/helixChatSender.ts` implements `POST https://api.twitch.tv/helix/chat/messages` using the bot account's server-owned User Access Token. The sender identity and broadcaster identity are fixed at construction from Runtime configuration; a caller can provide only the message text and optional reply ID.

Request payload:
- `broadcaster_id` — configured target channel;
- `sender_id` — configured bot account and user ID represented by the access token;
- `message` — up to 500 Unicode code points;
- optional `reply_parent_message_id` — Twitch message ID of the message being replied to.

The sender does not include `for_source_only` because Twitch rejects that parameter when using a User Access Token. It also does not expose pinning, announcements, or broadcaster-controlled moderation operations in this stage.

### Result and retry policy

The API response is converted into one stable discriminated result:
- `status: sent` with `messageId` when `is_sent=true`;
- `status: dropped` with the Twitch `drop_reason.code` and optional provider message when `is_sent=false`.

A dropped result is an ordinary business result, not a transport failure. Examples include AutoMod, slow mode, duplicate messages, channel restrictions or account verification requirements. It is not retried.

Only HTTP 401 triggers `TwitchTokenLifecycleService.refreshAfterUnauthorized(senderUserId, rejectedAccessToken)` and one retry using the returned access token. A second 401 fails. Network errors, timeouts, 403, 429 and 5xx are not automatically retried because the caller cannot safely assume whether a message was accepted before a connection failed.

### Bounded Runtime send queue

`server/src/chat/twitchChatSendQueue.ts` provides a FIFO queue owned by Runtime:
- maximum 500 pending sends and one active send;
- one message per second;
- maximum 20 sends in a rolling 30-second window;
- input is validated before consuming a queue slot;
- optional `AbortSignal` removes a queued item before dispatch or aborts an active HTTP request;
- Runtime shutdown rejects pending sends and aborts the active send before closing Twitch token services.

The default rate is deliberately conservative, even though Twitch documents higher buckets for broadcaster/moderator/VIP senders. It avoids flooding the channel when automated responses arrive in bursts. Stage 8 moves the rate-limit reservation state to a shared Redis sorted set scoped by Twitch bot user ID, so Runtime process restarts do not reset recent send history while the shared Redis dataset is retained. The FIFO pending queue remains local and volatile; durable chat orchestration belongs to the Runtime session stage. The PostgreSQL session lease still enforces a single active Runtime for the channel. The shared limiter is not permission to run active-active Runtime replicas.

The queue and sender are instantiated only when `TWITCH_EVENTSUB_ENABLED=true` and are now owned by a leased Runtime Chat Session. Session stop closes the queue and aborts active/pending sends. The API exposes an authenticated thin Dashboard command through the private Runtime bridge; the chat UI itself is switched in Stage 5.5.

### Tests and acceptance

Added unit tests for normal sends, replies, exact request identity, one-time 401 refresh, second 401, Twitch drop reasons, HTTP errors, 500-character Unicode validation, FIFO ordering, rolling rate cap, bounded queue, queued/active cancellation, shutdown and queue recovery after a failed send. Tests use fake HTTP and fake clocks; they do not send real messages to Twitch.

**Historical Stage 5.2 gate at the time of drafting:** the slice remained in progress until its final CI workflow passed typecheck, unit tests, production build, Docker build, PostgreSQL/Redis integration tests and Runtime health checks. Stage 5.2 and the subsequent Stage 5 slices were later accepted.

Official API reference: https://dev.twitch.tv/docs/api/reference/chat
Rate limits: https://dev.twitch.tv/docs/chat


## Pre-Stage 5.3 audit fixes

- Reconnect URL validation now accepts both the documented root-path form `wss://eventsub.wss.twitch.tv?... ` and the explicit `/ws` form, while rejecting userinfo, non-standard ports, fragments and non-Twitch hosts. The URL is passed to WebSocket unchanged.
- `TwitchChatSendQueue` closes the AbortSignal listener-registration race so a cancellation at enqueue/rate-wait boundaries cannot be missed.
- `TwitchHelixChatSender` preserves `reauth_required` as a typed outcome rather than collapsing it into a generic 401; token storage/database/refresh failures have distinct safe error codes.
- Runtime's send queue remains single-process and volatile; durable outbox and channel-generation fencing are deliberately reserved for Stage 5.3.


## Audit note — operational enablement boundary

Historical note from the pre-Stage 5.3 audit checkpoint: OAuth reauthorization alone was not sufficient to enable live EventSub because only the bounded Redis publisher existed. Stage 5.3 implementation below supersedes that limitation by adding the consumer group and PostgreSQL durable handoff. Keep the live switch disabled until Stage 5.4 authenticated Dashboard delivery is accepted.


## Audit corrections before Stage 5.3

The pre-5.3 audit closed several issues that were not covered by the earlier acceptance suites:

1. Twitch EventSub reconnect URL validation accepts both the documented root path and the initial /ws path, but only on the exact official host, standard WSS port, without userinfo or fragments. The reconnect URL is used unchanged.
2. EventSub graceful handoff now returns state to connected when the replacement socket closes or its constructor fails while the old socket remains active. A transient initial WebSocket constructor failure now schedules backoff retry.
3. EventSub subscription errors preserve the typed OAuth state. A reauth_required result stops repeated reconnect/subscription attempts and surfaces Runtime state as an error; transient token/database/network failures remain retryable.
4. The Helix sender preserves reauth_required instead of collapsing it into a generic 401; token retrieval and refresh failures have separate error categories.
5. The send queue closes the AbortSignal listener-registration race.
6. Runtime can now receive the Twitch OAuth credentials in Compose. These three settings were previously only passed to API, so Runtime could not initialize its token lifecycle after deployment. CI now asserts all three variables exist in both API and Runtime service configurations.
7. Explicit Twitch account disconnect is separate from dashboard logout. The server verifies Origin/session, revokes the access token, marks the account revoked and clears live ciphertext. A transient Twitch outage leaves local encrypted credentials intact for retry; an already-invalid access token still allows local disconnect.
8. Production environment validation requires HTTPS CORS origins and HTTPS Twitch callback URI. CI's production-style Compose environment was updated accordingly.
9. CI now reapplies the production migration runner after the fresh install and verifies that the two migration records remain unchanged, covering idempotence as well as first application.

The following boundaries are intentionally assigned to later stages:
- Stage 5.3's PostgreSQL outbox is the durable handoff boundary, not the AI/decision execution pipeline. A later worker must consume outbox events with its own idempotency and ACK semantics.
- The send queue is session-bound and is stopped with Runtime, but its limiter is still process-local. Shared Redis rate coordination is required before multiple Runtime replicas for one bot identity.
- Stage 5.4 still needs authenticated, sanitized server-to-Dashboard event delivery and the thin Dashboard command endpoint for outgoing chat.
- Stage 5.5 remains the only point to remove browser TMI/IRC, Implicit Grant and browser token persistence. Do not cut over frontend auth before server-side chat read/send and Dashboard delivery are accepted.
- No live Twitch messages were sent during these checks; provider HTTP/WebSocket is mocked. Live Twitch validation remains a deployment smoke-test item after Stage 5.4 end-to-end rollout.


## Pre-Stage 5.3 audit — final acceptance

**Accepted:** GitHub Actions run [46095541848](https://github.com/vladkom2-design/MADchatter/actions/runs/46095541848), commit c8105ff8b8fa9a5a25ea6a6f21a2d514790063de, completed with **success** on 2026-11-28.

CI verified:
- TypeScript typecheck and production build;
- 104 unit tests passed, 0 failed;
- Docker Compose config and rendered runtime OAuth environment checks;
- Docker server image build;
- real PostgreSQL and Redis start/readiness;
- real Redis OAuth-state smoke test;
- both SQL migrations applied and production migration runner re-run idempotently (two migration records remain);
- 6 PostgreSQL/Redis integration tests passed, including OAuth account disconnect/revoke outcomes and Redis Stream atomic dedupe;
- API and Runtime containers started and passed readiness;
- temporary test environment cleaned up.

No live Twitch chat messages were sent; provider HTTP/WebSocket interactions remain mocked. This is intentionally a pre-5.3 audit, not a live Twitch deployment smoke test.

### Stage 5.3 implementation — Runtime Chat Session

The Runtime now provides the following server-side path:

1. **Session claim and fencing:** PostgreSQL channel session row per generation; account and channel row locks serialize claims. One bot identity can own one live broadcaster session in the MVP. A 30-second lease is refreshed every 10 seconds; stale generation and stale lease writes are rejected.
2. **EventSub consumer group:** consumer creates the Redis group, reads new records with XREADGROUP and recovers pending records with XAUTOCLAIM. Processing is sequential to preserve per-channel message order.
3. **Durable inbox/outbox:** each EventSub message is written in one PostgreSQL transaction to runtime_inbox and outbox_events. The inbox key makes replay idempotent. The outbox is the canonical handoff to the future application/AI pipeline.
4. **ACK semantics:** the Redis source entry remains pending on any PostgreSQL error. Only after inbox/outbox commit does a Lua script perform XACK + XDEL atomically. Malformed envelopes go to a dead-letter stream before ACK/DEL. Redis entries are not trimmed on append, so unconsumed fallback entries are not silently evicted.
5. **Store outage recovery:** EventSub callback tries PostgreSQL first, then Redis as a durable fallback. If both are unavailable, it retries with capped exponential backoff until storage returns or Runtime shutdown reaches its bounded drain timeout. A message is never marked handled merely because it was read from the WebSocket.
6. **Generation replay:** session history rows are preserved. An event received before the prior generation's stop/lease boundary can be accepted after restart; events received after that boundary are recorded as stale_generation and not dispatched.
7. **Lifecycle:** Runtime starts only after OAuth validation, owns EventSub, Stream consumer and Helix Send Queue, heartbeats the lease, and closes/cancels the send queue before draining EventSub and stopping the consumer. Docker Runtime has a 45-second stop grace period; EventSub drains queued frames for up to 15 seconds before aborting remaining retries.
8. **Health and tests:** Runtime readiness reports session ID/generation/status and sanitized consumer/send-queue counters. Tests cover ACK ordering, pending recovery, post-commit/pre-ACK crash replay, duplicate inbox, generation fencing, single-bot ownership and graceful shutdown.

The PostgreSQL outbox is a durable acceptance boundary, not the AI/decision engine itself. The application/AI outbox dispatcher remains a later server-side stage.

### Remaining work intentionally assigned to later stages

- **Stage 5.4 — accepted:** authenticated server-to-Dashboard SSE with sanitized chat/status events, replay cursor and thin server-side send command. The browser remains a panel and does not own Twitch transport.
- **Stage 5.5 — accepted:** coordinated frontend cutover replaced Twitch TMI/IRC with authenticated server SSE and server-side Helix sends. Browser Implicit Grant, Dev Token Bypass, Twitch Client ID settings and browser Twitch token persistence were removed from the Twitch path. Twitch MVP uses one server-managed bot identity; Kick multi-bot and Kick/Joystick transports remain separate.
- **Shared scaling:** Helix send rate coordination is process-local. Do not run multiple Runtime replicas for the same bot identity until shared Redis rate limiting and explicit replica rollout are implemented.
- **Media/AI stages:** Streamlink/FFmpeg, audio/STT/video frames, AI orchestration, context/memory and response guard remain server-side future workloads. They must not be moved into browser execution.
- **Operational evidence:** operator-reported live one-channel login/chat receive/send acceptance is recorded in the Stage 5.5 operational section below. CI continues to mock Twitch HTTP/WebSocket interactions and does not send production chat messages.

### Operational safety boundary

The example configuration keeps `TWITCH_EVENTSUB_ENABLED=false` as a safe default. The operator recorded successful single-channel live operation after the Stage 5.5 cutover on 2026-11-28; enabling EventSub in any deployment remains an explicit operator action after verifying that deployment's credentials, callback/origin routing and Runtime readiness. CI still mocks Twitch provider traffic.

Do not run multiple Runtime replicas for the same bot identity before shared Redis send rate limiting is implemented. Redis pending records are intentionally not trimmed; monitor Redis disk usage and consumer recovery status during prolonged PostgreSQL outages.


## Stage 5.3 acceptance — 2026-11-28

**Accepted:** GitHub Actions run [46098562336](https://github.com/vladkom2-design/MADchatter/actions/runs/46098562336), commit `6f72cf2d9bc1db914a8e06276a9f248eabc6a364`, completed with **success**.

Verified by CI:
- TypeScript typecheck, production build, Docker image build and Compose validation;
- 110 unit tests passed, 0 failed;
- 7 PostgreSQL/Redis integration tests passed, 0 failed;
- real Redis OAuth-state smoke test;
- fresh migrations and idempotent second migration run;
- OAuth/session/token lifecycle integration;
- Runtime Chat Session test: account/channel lease fencing, pre-commit failure recovery, PostgreSQL commit followed by Redis ACK failure, XAUTOCLAIM replay, inbox idempotency, single outbox record, old-generation replay by receive timestamp and stale-generation rejection;
- API and Runtime containers started and passed readiness;
- temporary DB/Redis environment cleaned up.

No live Twitch chat messages were sent; Twitch HTTP/WebSocket interactions remain mocked. This is a server-side Stage 5.3 CI acceptance, not a live Twitch production smoke test.

### Stage 5.3 scope boundary

The PostgreSQL outbox is the durable handoff to the future application/AI pipeline. Stage 5.3 does not execute AI/decision logic. Stage 5.4 now delivers authenticated events to the Dashboard and exposes a thin send command; Stage 5.5 performs the coordinated frontend cutover.


## Stage 5.4 implementation — API event delivery and thin Dashboard adapter

The Stage 5.4 server slice adds two Dashboard-facing endpoints and one private Runtime endpoint. At the Stage 5.4 acceptance point the old browser Twitch/TMI path was still active; Stage 5.5 below records its subsequent replacement.

### Authenticated event stream

- `GET /api/chat/events` opens a same-origin Server-Sent Events stream using the existing HttpOnly browser session cookie.
- The API resolves the session to an owner and selects only that owner's active, leased channel session.
- The stream reads `twitch.chat.message.received` rows from PostgreSQL `outbox_events`. It never subscribes to EventSub or reads Twitch credentials.
- `session.status` carries a safe allowlist of runtime/chat/media/decision/response status fields. `chat.message` is projected through a strict public schema: sender identity, message fragments/emotes/mentions, badges, color, reply metadata, timestamps and self-message flag. Unknown payload keys are discarded.
- SSE `id` contains the owner ID, a microsecond timestamp and outbox UUID. Browser reconnects send `Last-Event-ID`; the API resumes after that exact owner-scoped tuple. The initial replay includes up to 100 latest messages across Runtime generations, so late durable events accepted for a previous generation are not lost on restart.
- The stream revalidates the browser session every 30 seconds, sends keepalives, disables intermediary buffering and ends on logout/expiry. No browser polling, scheduler or Twitch socket is introduced.

### Server-side send command

- `POST /api/chat/messages` requires the existing HttpOnly session cookie, exact Dashboard Origin and an active owner-bound Runtime session.
- The API accepts only message text and optional `replyParentMessageId`; it fixes sender and broadcaster identity from server configuration/session ownership.
- API forwards the command to `POST /internal/chat/send` on Runtime over the private Compose network with a dedicated `RUNTIME_CONTROL_TOKEN`.
- Runtime compares the bearer token in constant time, validates a bounded JSON body and enqueues through the existing Helix queue. It returns only a sent message ID or a sanitized Twitch drop reason/error code.
- The Runtime control port remains unpublished to the host. The token is passed only to API and Runtime containers; production configuration requires at least 32 characters. Generate it with `openssl rand -hex 32`.

### Storage and operational notes

- Migration `0003_outbox_dashboard_chat_cursor.sql` adds a partial cursor index for session chat events; existing outbox/inbox semantics are unchanged.
- Outbox rows are not marked globally published because multiple Dashboard sessions may independently reconnect and replay. Each browser owns its opaque cursor.
- The send queue and rate limiter remain single-Runtime/process-local as documented in Stage 5.2. Do not scale multiple Runtime replicas for the same bot identity yet.
- Stage 5.4 CI acceptance and the Stage 5.5 Dashboard cutover are complete in code. Keep `TWITCH_EVENTSUB_ENABLED=false` in the live deployment until the manual one-channel smoke test below passes and deployment is explicitly approved. No live Twitch messages are sent by automated tests.

### Routes

| Route | Purpose | Authentication |
| --- | --- | --- |
| `GET /api/chat/events` | SSE chat messages and session status | HttpOnly session + exact Dashboard Origin/Referer |
| `POST /api/chat/messages` | Send a message or reply | HttpOnly session + exact Origin |
| `POST /internal/chat/send` | Runtime Helix queue command | Private network + constant-time bearer secret |

Stage 5.4 acceptance details are recorded below.


### Dashboard adapter contract

`src/lib/serverChat.ts` is the thin browser-side adapter. It exposes `connectServerChat()` for native EventSource delivery and `sendServerChatMessage()` for the authenticated API command. EventSource is created with `withCredentials: true`, so the existing HttpOnly browser session is used; native EventSource owns its reconnect and `Last-Event-ID` behavior. The adapter has no TMI dependency, Twitch tokens, local send queue, polling, scheduling or AI behavior.

For same-origin/reverse-proxy deployments it uses relative `/api/chat/*` routes. The Stage 5.5 UI cutover now wires this adapter into the Twitch chat ingestion and send paths. In local Vite development, `/api/chat`, `/api/auth`, `/api/me` and `/auth/twitch` are proxied to the new API on `localhost:8080`; other legacy `/api` routes continue to target `server.ts` on port 3000. Set the public, non-secret `VITE_SERVER_API_URL` to an API origin only when Dashboard and API are hosted on different origins. A separate API origin must be same-site with the Dashboard (for example, sibling subdomains) for the existing SameSite=Lax session cookie to be sent; the API must allow the exact Dashboard origin and credentials.

**Stage 5.4 accepted:** GitHub Actions run [46146621745](https://github.com/vladkom2-design/MADchatter/actions/runs/46146621745), commit `3f79b745e90358163ff93c48a315f976eb3109df`, completed with **success**.

Verified by CI:
- Dashboard TypeScript check, all **73/73 Dashboard regression suites**, and frontend production build;
- backend TypeScript check, **120/120 server unit tests**, and server production build;
- Docker image build and Docker Compose validation, including private API-to-Runtime credential wiring;
- all **8/8 PostgreSQL/Redis integration tests**, including the new Dashboard test that verifies sanitized SSE delivery across Runtime generations, `Last-Event-ID` replay, same-origin/session protection, and the authenticated send bridge;
- all three SQL migrations applied; a second migration run preserved all three migration records;
- Redis OAuth-state smoke test and API/Runtime container readiness checks;
- integration environment stopped and temporary credentials removed.

No live Twitch messages were sent; Twitch HTTP/WebSocket provider interactions remain mocked. The EventSub switch remains disabled in the live deployment until Stage 5.5 performs the coordinated UI cutover and a live one-channel smoke test.
## Stage 5.5 — Dashboard cutover

The Dashboard's Twitch chat path now uses the server-owned browser session and Runtime delivery:

- Twitch login opens `GET /api/auth/twitch/start` in a popup. The OAuth authorization-code exchange and token storage remain server-side. The callback posts only a success/error signal to the opener; the Dashboard then reloads safe account metadata from `GET /api/me`.
- The browser stores no Twitch access/refresh token. The legacy `twitch_session` key is removed at startup and during the Zustand v37 migration; any old Twitch multi-bot slot sessions are sanitized before persistence. Twitch Dev Token Bypass and browser-configured Twitch Client ID are removed.
- Twitch chat messages and status arrive through `GET /api/chat/events` using native EventSource with the HttpOnly cookie. The browser has no Twitch IRC/TMI connection.
- Twitch manual and AutoForge sends go through `POST /api/chat/messages`; reply-parent IDs are attached from recent message context when available. Rate limiting and Helix delivery remain server-side.
- The MVP exposes one server-managed Twitch bot identity per owner. Twitch multi-bot slots are disabled; Kick multi-bot, Kick Pusher and Joystick browser transport are unchanged.
- Local Vite development proxies `/api/chat`, `/api/auth`, `/api/me` and `/auth/twitch` to the new API on port 8080. Production reverse proxies must route those same paths to the API service; remaining legacy `/api` paths may continue to target the legacy backend.

The automated workflow must continue to mock provider HTTP/WebSocket interactions and must not send live Twitch messages. The Stage 5.5 code cutover is accepted by CI; operational/live acceptance remains pending a manual one-channel smoke test to verify login popup/cookie flow, chat event replay, incoming message rendering and outgoing Helix delivery.

**Stage 5.5 code acceptance:** GitHub Actions run [46152594397](https://github.com/vladkom2-design/MADchatter/actions/runs/46152594397), commit `8cfa9319cc815ae1c0289f26338d1a218f390e1f`, completed with **success**.

Verified by CI:
- Dashboard TypeScript check, **76/76** Dashboard regression suites and frontend production build;
- server TypeScript check, **120/120** server unit tests and server production build;
- **8/8** PostgreSQL/Redis integration tests;
- Docker image build, Compose configuration validation, three SQL migrations (including idempotent rerun), Redis OAuth state/replay protection and API/Runtime readiness checks;
- new Stage 5.5 fixtures exercise server-cookie auth metadata, unknown/reauth status handling, safe logout failure, removal of browser token persistence, Twitch send adapter, cancellation/STOP behavior, and preserved Kick/Joystick transports. All provider HTTP/WebSocket calls in automated tests remain mocked.

**Remaining operational acceptance — manual, on the deployed environment:**
1. Configure the public reverse proxy to send `/api/auth/*`, `/api/me`, `/auth/twitch/callback` and `/api/chat/*` to the new API service. Keep other legacy `/api/*` routes on the legacy backend where still needed.
2. Confirm the Dashboard/API public origins match the configured allowlist, the OAuth callback URL in Twitch Developer Console is the public `/auth/twitch/callback`, and secure cookie settings are correct for HTTPS.
3. Sign in through the popup, verify the Dashboard receives only safe account metadata and the HttpOnly browser session works after refresh.
4. Start the Runtime for the owner channel; verify SSE status and incoming chat replay, then send one deliberate test message from Dashboard and verify it arrives through Helix. Check logout/disconnect and reconnect.

**Do not set `TWITCH_EVENTSUB_ENABLED=true` before this manual smoke test passes and deployment is explicitly approved.** No production/live smoke test was performed by CI or by this implementation run.


## Stage 5.5 operational/live acceptance — 2026-11-28

**Accepted by operator report:** the deployed Dashboard and server Runtime are now working together on the live Twitch channel. The initial \`invalid_identity\` reports were caused by testing against a Runtime image that had not yet been rebuilt from the corrected source; rebuilding the Runtime image resolved the issue. The operator confirmed that the end-to-end chat path works.

This is a manual deployment acceptance, separate from CI. CI continues to mock Twitch HTTP/WebSocket provider interactions and must never send live Twitch chat messages. The deployed environment has independently verified the server-owned Twitch session and live chat operation.

Stage 5.5 is therefore closed for the current single-owner/single-channel MVP. The following limits remain:
- Twitch MVP still uses one server-managed bot identity per owner.
- Do not run multiple Runtime replicas for the same bot identity; shared Redis send-rate coordination is not implemented yet.
- Kick and Joystick continue using their existing frontend transports.
- Historical note at the close of Stage 5.5: the server-side application/AI pipeline had not yet been connected to incoming Twitch messages. Stage 6.7 subsequently attached ChannelDecisionOutboxConsumer to the active Runtime session; Stage 6.8 adds shadow mode and operational observability.
- Live send/receive acceptance does not mean autonomous AI sending should be enabled by default.

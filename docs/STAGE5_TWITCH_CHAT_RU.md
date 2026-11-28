# Stage 5 — Server-side Twitch Chat

**Status: Stages 5.1 and 5.2 completed and CI-verified; pre-Stage 5.3 audit accepted; no frontend chat cutover yet.** The server remains the only owner of Twitch transport and credentials. MVP remains one owner channel and one already-authorized bot account. The bot account is already a moderator in the owner channel; no public multi-tenant onboarding or broad EventSub permission model is a blocker for this stage.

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
5. The canonical event is dispatched to the existing server-side chat pipeline. It must not be sent through browser state as an execution source.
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
- bind one bot identity to one configured broadcaster;
- start/stop/restart and health state;
- reconnect and duplicate delivery safety;
- real Redis/PostgreSQL integration tests.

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
- Runtime can receive a chat message and deliver it to the existing message pipeline once.
- Runtime can send a normal message and a reply, and correctly surface Helix rejection/drop reasons.
- 401 refresh rotates and persists both tokens; concurrent 401 requests do not cause duplicate refresh.
- EventSub reconnect does not lose the active subscription or duplicate already-processed messages.
- Runtime shutdown closes EventSub and queue workers cleanly.
- CI tests cover WebSocket lifecycle, parsing, duplicate delivery, retry/cancellation, real Redis locks, PostgreSQL state and API event delivery.
- The old browser path remains available until the full server path is accepted; no intermediate broken UI cutover.

 
## Stage 5.1 — EventSub WebSocket transport

Runtime supports one configured bot identity and one broadcaster channel. The following settings are for deployment preparation only. **Keep `TWITCH_EVENTSUB_ENABLED=false` in production until Stage 5.3 adds a durable consumer and Stage 5.4 adds authenticated Dashboard event delivery.** Stage 5.1 currently appends to a bounded Redis Stream; it does not yet run the existing application/AI pipeline, persist unconsumed events durably, or expose them to the UI. Do not enable the receiver merely to test live chat in production.

```dotenv
TWITCH_EVENTSUB_ENABLED=true
TWITCH_BOT_USER_ID=<authorized bot Twitch user ID>
TWITCH_BROADCASTER_USER_ID=<target broadcaster Twitch user ID>
```

The implementation consists of:
- `server/src/chat/eventsub/eventSubClient.ts` — WebSocket lifecycle, 10-second Welcome deadline, 8-second Helix subscription budget, keepalive watchdog, Twitch graceful handoff, fresh-session reconnect after unexpected close, and subscription revocation handling.
- `server/src/chat/eventsub/eventSubApiClient.ts` — creates the `channel.chat.message` WebSocket subscription through Helix with the session ID returned by `session_welcome`; handles a single reactive 401 token refresh.
- `server/src/chat/eventsub/chatMessage.ts` — validates and normalizes message identity, fragments/emotes/mentions, badges, reply metadata, timestamps and bot-self identity.
- `server/src/chat/eventsub/redisChatEventPublisher.ts` — atomically writes normalized events to a bounded Redis Stream and records a 24-hour EventSub message-ID dedupe key in the same Lua script.
- Fake WebSocket and HTTP tests cover welcome/subscription, notification normalization, duplicate delivery, graceful reconnect without resubscribe, unexpected-close fresh session and resubscription, revocation, API 401 refresh and safe provider errors.

Twitch graceful reconnect is different from ordinary network loss: the reconnect URL is used unchanged only when it is WSS on the exact official host `eventsub.wss.twitch.tv`, standard WSS port, and either root path `/` (as shown in Twitch's reconnect example) or `/ws` (the initial connection path); subscriptions are carried to the new socket, and the old socket is closed only after the new socket welcomes. Unexpected close/keepalive expiry creates a new WebSocket session and a new Helix subscription. Twitch does not replay notifications missed while a completely new session is being established.

Current stage deliberately stops at the Redis Stream boundary. It does not yet run the existing app chat/AI pipeline or expose chat to the Dashboard. Stage 5.3 will attach a consumer group and dispatch; 5.4 will stream sanitized events to the Dashboard. Redis stream is capped near 10,000 entries, with EventSub dedupe markers expiring after 24 hours.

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

**Next implementation slice: Stage 5.2 — Helix Send Chat Message client, reply support, bounded queue/rate limiting, and one-retry 401 integration with the existing Runtime token lifecycle.**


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

The default rate is deliberately conservative, even though Twitch documents higher buckets for broadcaster/moderator/VIP senders. It avoids flooding the channel when automated responses arrive in bursts. The current MVP has one Runtime process and one bot identity; this limiter is process-local. Do not run multiple Runtime replicas for the same bot user until the limiter is moved to shared Redis coordination. The pending queue is volatile and is not a durable job store; durable chat orchestration belongs in the Runtime session stage.

The queue and sender are instantiated only when `TWITCH_EVENTSUB_ENABLED=true`. No browser or API endpoint can send messages yet: Stage 5.3 will connect the queue to the Runtime chat session and its internal command path; Stage 5.4 will expose an authenticated thin Dashboard command.

### Tests and acceptance

Added unit tests for normal sends, replies, exact request identity, one-time 401 refresh, second 401, Twitch drop reasons, HTTP errors, 500-character Unicode validation, FIFO ordering, rolling rate cap, bounded queue, queued/active cancellation, shutdown and queue recovery after a failed send. Tests use fake HTTP and fake clocks; they do not send real messages to Twitch.

**Stage 5.2 remains in progress until the CI workflow for its final commit passes typecheck, unit tests, production build, Docker build, existing PostgreSQL/Redis integration tests and Runtime health checks.**

Official API reference: https://dev.twitch.tv/docs/api/reference/chat
Rate limits: https://dev.twitch.tv/docs/chat


## Pre-Stage 5.3 audit fixes

- Reconnect URL validation now accepts both the documented root-path form `wss://eventsub.wss.twitch.tv?... ` and the explicit `/ws` form, while rejecting userinfo, non-standard ports, fragments and non-Twitch hosts. The URL is passed to WebSocket unchanged.
- `TwitchChatSendQueue` closes the AbortSignal listener-registration race so a cancellation at enqueue/rate-wait boundaries cannot be missed.
- `TwitchHelixChatSender` preserves `reauth_required` as a typed outcome rather than collapsing it into a generic 401; token storage/database/refresh failures have distinct safe error codes.
- Runtime's send queue remains single-process and volatile; durable outbox and channel-generation fencing are deliberately reserved for Stage 5.3.


## Audit note — operational enablement boundary

OAuth reauthorization is necessary but not sufficient to enable EventSub on the live deployment. Until Stage 5.3 exists, a successful notification is only published to the bounded Redis Stream; there is no consumer group acknowledging it or dispatching it into the application chat/AI pipeline. A Redis outage during publication can still lose the live notification because Twitch does not replay events for a completely new session. Keep EventSub disabled in the live deployment until Stage 5.3 adds recovery semantics and the Runtime consumer. Stage 5.4 adds the authenticated, sanitized Dashboard event channel.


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

Remaining known boundaries are intentionally assigned to later stages:
- The EventSub Redis Stream still has no consumer group/application-pipeline dispatcher. Until Stage 5.3 this is not a complete chat reader.
- If Redis becomes unavailable while a notification is being published, the current 5.1 callback cannot make Twitch replay that message. Stage 5.3 must implement explicit backpressure/retry or durable inbox semantics and acknowledge only after the pipeline commit.
- The 5.2 outgoing queue is in-memory and its rate limiter is process-local. Stage 5.3 must bind sends to the session owner and generation; shared rate coordination is required before multiple Runtime replicas for one bot identity.
- Disconnecting a bot must stop/fence its active Runtime session and pending sends in Stage 5.3. The new API endpoint revokes credentials, but no session control channel exists yet.
- Stage 5.4 still needs authenticated, sanitized server-to-Dashboard event delivery. Stage 5.5 remains the only point to remove browser TMI/IRC and browser token consumers.
- No live Twitch messages were sent during these checks; provider HTTP/WebSocket is mocked. Live Twitch validation remains a deployment smoke-test item after end-to-end session control is implemented.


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

### Remaining work intentionally assigned to Stage 5.3

1. **Durable EventSub consumer:** Redis Stream consumer group, XREADGROUP, pending recovery/XAUTOCLAIM, bounded concurrency and XACK only after the application pipeline durably accepts the event.
2. **Crash/retry semantics:** safe replay and idempotency across worker restart, poison-message handling and bounded backoff. Do not lose messages when Redis/DB becomes temporarily unavailable.
3. **Runtime session ownership:** bind the single bot account + broadcaster to a session owner/generation; fence stale workers and prevent duplicate sessions.
4. **Lifecycle control:** start/stop/restart, explicit account disconnect, revocation and channel identity changes must stop the EventSub connection, close/cancel pending send work and prevent stale sends.
5. **Outbound queue integration:** connect internal application commands to the Helix sender; preserve FIFO/order, drop results, cancellation and send status. Move rate coordination to Redis before allowing more than one Runtime replica for a bot identity.
6. **Observability/readiness:** expose the actual session/consumer status without tokens; distinguish disabled, waiting for OAuth, connected, reconnecting, stalled and reauth-required.
7. **Integration tests:** use real Redis/PostgreSQL for consumer group creation, pending recovery, duplicate delivery, restart, generation fencing, disconnect and queue shutdown.

### Later stages, not blockers for 5.3

- **Stage 5.4:** authenticated server-to-Dashboard SSE/WebSocket with sanitized chat/status events and server-side send command. The browser remains a thin panel.
- **Stage 5.5:** coordinated frontend cutover; only then remove browser TMI/IRC, Implicit Grant and browser token persistence.
- **Media/AI stages:** Streamlink/FFmpeg, audio/STT/video frames, AI orchestration, context/memory and response guard remain server-side future workloads. They must not be moved into browser execution.

### Operational safety boundary

Keep TWITCH_EVENTSUB_ENABLED=false in the live deployment until Stage 5.3 consumer/recovery and Stage 5.4 authenticated event delivery are accepted. Stage 5.1 currently writes into a bounded Redis Stream only; the application pipeline does not yet acknowledge events, and Twitch will not replay messages missed when a new session is created. Do not enable a live stream listener without its consumer.

Do not run multiple Runtime replicas for the same bot user before session fencing and shared Redis rate limiting are implemented. The Stage 5.2 sender queue is process-local and volatile.

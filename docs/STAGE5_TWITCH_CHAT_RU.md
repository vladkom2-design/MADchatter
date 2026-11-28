# Stage 5 — Server-side Twitch Chat

**Status: Stage 5.1 completed and CI-verified; no frontend chat cutover yet.** The server remains the only owner of Twitch transport and credentials. MVP remains one owner channel and one already-authorized bot account. The bot account is already a moderator in the owner channel; no public multi-tenant onboarding or broad EventSub permission model is a blocker for this stage.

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

Runtime supports one configured bot identity and one broadcaster channel. Enable it only after OAuth reauthorization:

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

Twitch graceful reconnect is different from ordinary network loss: the reconnect URL is used unchanged only when it is WSS on the exact official host `eventsub.wss.twitch.tv` and path `/ws`; subscriptions are carried to the new socket, and the old socket is closed only after the new socket welcomes. Unexpected close/keepalive expiry creates a new WebSocket session and a new Helix subscription. Twitch does not replay notifications missed while a completely new session is being established.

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

# Этап 4 — серверный Twitch OAuth

Статус: **Stage 4.1–4.7 реализованы и приняты; Stage 5.5 впоследствии завершил перенос Twitch login/chat на сервер и прошёл ручную проверку на одном канале.** Ниже сохранена история реализации и CI. Актуальный статус — в [SERVER_ROADMAP_RU.md](SERVER_ROADMAP_RU.md).

Дата: 2026-11-28

## 1. Цель

Перевести авторизацию Twitch-аккаунта бота в полностью серверный режим:

- браузер запускает OAuth и получает только собственную HttpOnly session cookie;
- Twitch access token и refresh token существуют только на сервере;
- в PostgreSQL сохраняются только зашифрованные Twitch-токены;
- в веб-сессии хранится только hash случайного session secret;
- React не получает access token, refresh token или внутренний session id;
- текущий MVP подключает один Twitch-аккаунт бота и один канал владельца;
- бот уже является модератором канала, поэтому OAuth владельца канала в MVP не добавляется.

## 2. Аудит исходного MADchatter

### 2.1 Фактический основной OAuth путь

Текущий UI в `src/hooks/useTwitchAuth.ts` использует `buildOAuthUrl()` из `src/lib/twitch.ts`:

- `response_type=token` (Implicit Grant);
- redirect на `https://madchatter.fun/auth-callback.html`;
- `public/auth-callback.html` читает access token из URL fragment;
- callback отправляет объект `OAUTH_AUTH_SUCCESS` через `window.opener.postMessage(..., '*')`;
- `useTwitchAuth` сохраняет токен в `localStorage` через `setTwitchSession()`;
- `getTwitchSession()` возвращает токен браузерному TMI send manager;
- multi-bot tokens дополнительно хранятся в persisted Zustand state.

Primary login не использует существующий серверный Authorization Code route.

### 2.2 Существующий legacy server OAuth

В root `server.ts` уже есть Authorization Code implementation:

- `GET /api/auth/twitch/url`;
- `GET /auth/callback`;
- `POST /api/auth/dev-token`;
- `GET /api/auth/twitch/me` (legacy session lookup).

Но это не готовая основа для новой системы:

- pending OAuth states хранятся в in-memory `Map`;
- Twitch sessions хранятся в in-memory `Map`;
- session id фактически используется как bearer secret;
- callback отправляет session id через wildcard `postMessage('*')`;
- callback и UI разделяют два несовместимых auth flow;
- logout в frontend удаляет localStorage, а не управляет устойчивой серверной сессией;
- dev-token bypass позволяет передавать токен с клиента.

Legacy routes не удалять до полного переноса consumers; новую реализацию делать в `server/src/auth/`, не копируя их in-memory storage.

### 2.3 Почему переключение UI не делается отдельно от Twitch Chat

Twitch send path в `src/lib/twitch.ts` использует access token браузерной сессии для `tmi.js`. При этом Twitch read connection в `src/App.tsx` анонимный и также работает через browser `tmi.Client`.

Поэтому немедленное удаление токена из localStorage сломает существующую отправку сообщений. В Stage 4 готовим и тестируем серверный OAuth слой отдельно; переключение UI и удаление browser token consumers выполнять согласованно с последующим server-side Twitch Chat migration. Не добавлять временный endpoint, который снова отдаёт Twitch token в браузер.

## 3. Целевой OAuth flow

1. Browser открывает `GET /api/auth/twitch/start` как top-level popup/navigation.
2. Сервер генерирует криптографически случайный OAuth state (не менее 256 бит).
3. Сервер сохраняет только SHA-256 state hash в Redis с TTL 10 минут; state должен быть одноразовым.
4. Сервер устанавливает HttpOnly state cookie с SameSite=Lax и Secure в production.
5. Сервер redirect-ит браузер на Twitch Authorization Code Grant URL с фиксированным `TWITCH_REDIRECT_URI`, `response_type=code`, минимальными scopes и `force_verify=true`.
6. Twitch возвращает `code` и `state` на точный callback URI.
7. Callback сравнивает query state с HttpOnly cookie constant-time способом и атомарно потребляет Redis state (GETDEL/Lua), проверяя TTL и replay.
8. Сервер обменивает authorization code на access/refresh tokens через `https://id.twitch.tv/oauth2/token`; redirect URI должен совпадать с тем, что использовался при старте.
9. Сервер вызывает `https://id.twitch.tv/oauth2/validate`, проверяет Client ID, Twitch user id/login и обязательные scopes. Затем получает user profile через Helix `/users`.
10. Сервер создаёт/обновляет app user и twitch account; шифрует оба токена перед записью в PostgreSQL.
11. Сервер создаёт random opaque browser session, сохраняет в `web_sessions` только SHA-256 hash, выставляет HttpOnly cookie.
12. Callback сообщает popup opener только фиксированный результат success/error через exact configured Dashboard origin; токены, session id и OAuth code не передаются в postMessage.
13. Frontend запрашивает `GET /api/me` с credentials и получает только user/account metadata.
14. Logout отзывает или локально инвалидирует сессию, очищает cookie; Twitch token revocation выполняется сервером.

## 4. Защита и хранение

### OAuth state

- 32 random bytes, base64url.
- SHA-256 hash как Redis key; TTL 600 секунд.
- HttpOnly cookie для browser binding.
- Constant-time comparison query/cookie.
- Atomic consume (Redis GETDEL или Lua compare-and-delete).
- State нельзя повторно использовать.
- Redirect URI берётся только из конфигурации, не из query параметров.
- Не логировать code, state или error_description целиком.

### Twitch tokens

- AES-256-GCM.
- 32-byte key из base64 environment variable `TOKEN_ENCRYPTION_KEY`.
- Random 12-byte IV и 16-byte authentication tag.
- Ciphertext layout: IV || authentication tag || encrypted bytes.
- AAD связывает ciphertext с Twitch user id и назначением токена (access/refresh), чтобы ciphertext нельзя было подменить между account/field.
- `encryption_key_version` хранится рядом с токенами для будущей ротации.
- Ни access, ни refresh token не должны попадать в logs, URLs, React state, localStorage, IndexedDB, SSE или postMessage.

### Browser session

- Random opaque secret, генерируется сервером.
- В БД — только SHA-256 hash в `web_sessions.token_hash`.
- Cookie: HttpOnly, Secure в production, SameSite=Lax, Path=/, без Domain.
- В production использовать `__Host-` prefix при соблюдении Secure + Path=/ + отсутствии Domain.
- Новый middleware не принимает custom Bearer session id или `x-session-id`; только cookie.
- State-changing routes проверяют Origin/CSRF policy.

### Refresh и validation

- Refresh только сервером после 401 от Twitch API/IRC transport, не из браузера.
- При refresh использовать URL-encoded `refresh_token`.
- Twitch может вернуть новый refresh token: всегда сохранять новую пару атомарно.
- Один refresh на Twitch account одновременно; использовать Redis lock/single-flight, не параллелить refresh одной учетной записи.
- При 401 от refresh token переводить account в reauth-required, не выполнять бесконечные retries.
- Валидировать user token при запуске runtime и затем каждый час; при invalid token помечать account/session как требующие повторной авторизации.

## 5. MVP scopes и Twitch account

Текущий browser flow запрашивает `chat:read chat:edit user:read:email`, старый server code flow — `chat:read chat:edit`. В текущем frontend `TwitchUser` контракт содержит id/login/profile image, поля email нет. До реализации финально подтвердить consumers email; не запрашивать `user:read:email`, если email действительно нигде не требуется.

Для MVP сохраняем минимальные существующие IRC scopes `chat:read` и `chat:edit`; не добавляем `channel:bot` и OAuth владельца канала, поскольку бот уже модератор на единственном канале. При переходе на EventSub/Helix transport scopes будут пересмотрены отдельно.

Multi-bot UI и multi-platform (Kick/Joystick) не удаляются из исходников на этом шаге. Их фактическую совместимость с серверными sessions нужно учитывать при последующем frontend cutover; MVP активирует только один Twitch bot account.

## 6. Рекомендуемое разбиение реализации

- 4.1 Token crypto: AES-256-GCM helper + tests.
- 4.2 Twitch OAuth client: authorization URL, code exchange, validate, user lookup, refresh, revoke.
- 4.3 OAuth state store: Redis TTL, browser-binding cookie, one-time consumption.
- 4.4 Token repository: upsert bot account, encrypt/decrypt access+refresh, no plaintext DB.
- 4.5 Browser session repository/middleware: hash-only session, HttpOnly cookie, /api/me, logout.
- 4.6 Routes + secure callback response.
- 4.7 Runtime startup/hourly token validation and distributed refresh coordination.
- 4.8 Tests: state replay/mismatch/expiry, OAuth errors, encryption tamper/context mismatch, DB storage, refresh rotation/race, cookie flags, logout/revoke.
- 4.9 Frontend cutover only with Stage 5 server-side Twitch Chat; then remove implicit grant, localStorage token and dev-token bypass from production.

## 7. Критерии приёмки

- Successful login creates one active bot account and one server-side web session.
- Database contains only AES-GCM ciphertext for access/refresh tokens and only hash for session secret.
- No Twitch access/refresh token is present in browser storage, URL fragment/query, postMessage or API responses.
- State is random, browser-bound, one-time and expires.
- Token validation is run on runtime start and hourly.
- Refresh is single-flight, URL-encoded and persists rotated refresh token.
- Logout invalidates the web session and clears cookie.
- No auth code, state, access token, refresh token or session secret appears in application logs.
- Legacy auth remains available only until all server-side consumers and frontend UI are cut over; it is then disabled and removed in a separate reviewed change.

## 8. Official Twitch references

- [Getting OAuth access tokens — Authorization Code Grant Flow](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/)
- [Validating tokens](https://dev.twitch.tv/docs/authentication/validate-tokens/)
- [Refreshing access tokens](https://dev.twitch.tv/docs/authentication/refresh-tokens/)



## 9. Реализация 4.1 — Token Crypto (2026-11-28)

**Статус: реализовано и проверено.**

Добавлены файлы:

- server/src/auth/tokenCrypto.ts
- server/src/auth/tokenCrypto.test.ts

API модуля:

- decodeTokenEncryptionKey(encodedKey): проверяет canonical base64 и декодирует ровно 32 bytes.
- encryptTwitchToken(plaintext, key, context): AES-256-GCM encryption.
- decryptTwitchToken(payload, key, context): authenticated decryption.

Формат binary payload: 12-byte random IV || 16-byte GCM authentication tag || ciphertext.

AAD формируется из Twitch user id, purpose (access/refresh) и key version. Это связывает ciphertext с конкретным account и конкретным видом токена. Key version хранится в поле twitch_accounts.encryption_key_version; само значение токена не включается в AAD или логи.

Проверки в tokenCrypto.test.ts:

1. Только canonical base64 key, decoded length ровно 32 bytes.
2. Encrypt/decrypt round-trip; plaintext не встречается в ciphertext.
3. Каждый encrypt использует новый random IV.
4. Decryption другого Twitch user id или token purpose отвергается.
5. Tampering и другой encryption key отвергаются GCM authentication.

GitHub Actions run 46086329668 завершился success на HEAD af1e3e8128e2260435c938163769308d912732c2:

- npm ci — PASS.
- TypeScript typecheck — PASS.
- Unit tests — PASS for the 9 previously included tests; tokenCrypto.test.ts was not included by the original test script in that run.
- Production build — PASS.
- Docker image build — PASS.
- Foundation PostgreSQL/Redis/API/Runtime integration — PASS.

После этого запуска обнаружено, что server/package.json перечислял только прежние test files. Test script исправлен и теперь явно включает src/auth/tokenCrypto.test.ts вместе с config и db tests. Новый CI run для полного набора из 14 тестов требуется подтвердить отдельно. До его завершения пять crypto tests не считаются прошедшими.

На момент первоначального Slice 4.1 эти функции были независимым криптографическим слоем и ещё не были подключены к OAuth routes или Twitch account repository. Последующие slices добавили account repository, OAuth routes и Runtime token lifecycle. TOKEN_ENCRYPTION_KEY не читается автоматически этим helper — сервисный слой должен вызвать decodeTokenEncryptionKey(config.TOKEN_ENCRYPTION_KEY) и передавать context с правильным user id, purpose и key version.



## 10. Реализация 4.2 — Twitch OAuth HTTP Client

**Статус: реализовано; полный CI run 46087202354 — success.**

Добавлены:

- server/src/auth/twitchOAuthClient.ts
- server/src/auth/twitchOAuthClient.test.ts

Реализован server-only TwitchOAuthClient:

- buildAuthorizationUrl(state) — Authorization Code URL с фиксированными client_id, redirect_uri, response_type=code, scopes chat:read/chat:edit, state и force_verify=true. Client Secret никогда не помещается в URL.
- exchangeAuthorizationCode(code) — POST /oauth2/token с x-www-form-urlencoded client_id, client_secret, code, grant_type и фиксированным redirect_uri.
- refreshAccessToken(refreshToken) — серверный refresh grant; возвращает новую пару токенов, включая полученный refresh_token, для последующего атомарного сохранения.
- validateAccessToken(accessToken) — GET /oauth2/validate с Authorization: OAuth; сверяет Client ID, требует user_id/login и проверяет обязательные scopes.
- getCurrentUser(accessToken) — Helix GET /users, передаёт Bearer token и Client-Id, возвращает только публичные metadata профиля.
- revokeAccessToken(accessToken) — POST /oauth2/revoke с client_id и access token; Twitch revoke endpoint не принимает refresh token.

Security/robustness:

- fetch transport инъецируется для детерминированных unit tests.
- Все внешние запросы имеют timeout.
- HTTP/network/provider ошибки преобразуются в безопасный TwitchOAuthError; raw body и exception не включаются в message/cause.
- Не логируются authorization code, client secret, access token, refresh token или тело ответа Twitch.
- redirect URI валидируется на constructor, допускается HTTPS или HTTP только для loopback.
- app token отклоняется в user-token validation path.
- API client не имеет browser exports и не импортируется frontend.

Test coverage: 14 новых тестов на Authorization URL, URL-encoded exchange, refresh с новой refresh token, Client ID validation, user identity, required scopes, Helix profile, revoke, malformed provider payloads и sanitizer ошибок.

GitHub Actions run 46087202354:
- 28 tests, 28 passed, 0 failed.
- typecheck, production build, Docker build — PASS.
- PostgreSQL/Redis/API/Runtime integration — PASS.

## 11. Реализация 4.3 — Redis OAuth State Store

**Статус: реализовано; unit/integration Foundation pipeline run 46087366503 — success.**

Добавлены:

- server/src/auth/oauthStateStore.ts
- server/src/auth/oauthStateStore.test.ts

Механика:

1. Создаёт 32 random bytes для OAuth state и ещё 32 random bytes для browser binding; обе величины кодируются base64url.
2. Redis key содержит только SHA-256 hash state (madchatter:oauth:state:<hash>).
3. Redis value хранит version и SHA-256 hash browser binding; ни исходный state, ни cookie secret не хранятся.
4. SET EX 600 NX обеспечивает TTL и не перезаписывает существующий state.
5. consume сначала валидирует формат, извлекает Redis record и сравнивает browser-binding hash через timingSafeEqual.
6. State удаляется только после совпадения binding; Lua compare-and-delete атомарно проверяет неизменность record и удаляет его. Это даёт только одного победителя при конкурентных callback.
7. Неверный binding не удаляет state; после правильного consume replay отклоняется.

10 новых тестов проверяют random values, отсутствие plaintext state/cookie в Redis, TTL, matching/mismatching cookie, expiry/missing state, replay, параллельный consume, NX collision/retry и sanitized Redis errors.

Run 46087366503:
- 38 tests, 38 passed, 0 failed.
- typecheck, production build, Docker build — PASS.
- Foundation PostgreSQL/Redis/API/Runtime integration — PASS.

После unit-тестов workflow дополнительно расширен отдельным smoke test, который запускает скомпилированный OAuthStateStore с настоящим Redis/ioredis 6 и проверяет create → reject wrong binding → consume → reject replay. Commit workflow: f371056ce63c921d2a7fb06ae6535abf37597e63. GitHub Actions run 46087470572 завершился success и подтвердил реальную Redis/ioredis smoke-проверку: create state → reject wrong browser binding → atomic consume → reject replay. В логе есть точное подтверждение: OAuth state creation, browser binding, atomic consume and replay protection passed against Redis.

## 12. Архитектурная граница — Thin Frontend / Server-First

Подтверждённое владельцем проекта ограничение:

**Frontend не должен быть вычислительным или runtime-компонентом.** Он работает как лёгкая панель управления.

Разрешённая ответственность браузера:
- OAuth redirect/popup start и получение HttpOnly cookie через серверный callback;
- отображение user/account/channel metadata;
- формы, ссылки, параметры и сохранение пользовательских настроек через backend API;
- команды управления (start/stop/restart), запрос статусов и отображение событий/сообщений;
- минимальный UI cache/state, не являющийся источником истины.

Запрещённые/переносимые на сервер обязанности:
- Twitch IRC/tmi.js connections, читатель и sender;
- access/refresh tokens и token refresh/validate/revoke;
- Streamlink, FFmpeg, audio/video capture, frame extraction;
- STT/whisper, VAD, audio queues и media buffers;
- Decision AI, Response AI provider calls, prompt assembly, moderation/guarded sender;
- AutoForge timers/scheduler, chat event queues, session lifecycle;
- durable memory, conversation context и channel state;
- тяжёлые парсеры, модели, polling и retry loops.

Не использовать браузерные Web Workers или локальное companion как способ перенести тяжёлую нагрузку на ПК пользователя. Доставка статусов/событий может использовать SSE/WebSocket, но выполнение workloads остаётся в Runtime Worker.

Эта граница не меняет порядок миграции: Stage 4 завершает OAuth/security layer; Stage 5 переносит Twitch Chat read/send на Runtime; только после этого UI cutover удаляет browser token consumers и Implicit Grant. Никакой токен не возвращается в React.

## 13. Следующие задачи Stage 4

1. 4.4 Twitch account repository: owner/account mapping, AES-GCM encrypt/decrypt перед SQL, transaction/upsert, encrypted access+refresh pair, safe metadata.
2. 4.5 Browser session repository: opaque secret generation, hash-only web_sessions, HttpOnly cookie policy, expiry/revocation, /api/me metadata.
3. 4.6 OAuth routes/callback: state cookie, Redis consume, server code exchange, validation/profile, DB persist, browser session, safe popup result to exact origin.
4. 4.7 Token lifecycle: Runtime startup/hourly validate, reactive refresh on 401, distributed single-flight/lock, atomic persistence of rotated refresh token, reauth-required state.
5. 4.8 End-to-end security tests: cookies, CSRF/Origin, state replay/mismatch/expiry, OAuth provider failures, no token in responses/logs/storage.
6. 4.9 Frontend cutover only after Stage 5 server-side Twitch Chat read/send is production-ready.

No legacy frontend OAuth route, localStorage token or dev token path has been removed yet. No Stage 4 route has been enabled in production API. Existing UI and Twitch Chat continue to work unchanged until coordinated cutover.

Official Twitch documentation checked for this implementation:
- https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/
- https://dev.twitch.tv/docs/authentication/validate-tokens/
- https://dev.twitch.tv/docs/authentication/refresh-tokens/
- https://dev.twitch.tv/docs/authentication/revoke-tokens/



## 14. CI подтверждение реального Redis

Run: https://github.com/vladkom2-design/MADchatter/actions/runs/46087470572

- Outcome: success.
- Unit tests: 38 passed, 0 failed.
- OAuth State Store smoke test использовал реальный Docker Compose Redis и ioredis 6 (не mock).
- Smoke проверил правильный state/browser-binding pair, отказ неверной cookie, успешное потребление и отказ replay.
- Foundation PostgreSQL migration, API and Runtime integration снова прошли.

OAuth State Store теперь подтверждён и unit-тестами, и реальным Redis Lua execution.


## 15. Реализация 4.4 — Twitch Account Repository

**Статус: реализовано и проверено на PostgreSQL.**

Добавлен:

- server/src/auth/twitchAccountRepository.ts
- server/src/auth/twitchAccountRepository.integration.test.ts

TwitchAccountRepository:

- Транзакционно upsert-ит app_users и twitch_accounts.
- При первом входе первоначальный Twitch identity становится owner identity одноаккаунтного MVP; при уже созданной web session другой bot identity связывается через явный ownerId.
- Шифрует access/refresh tokens через tokenCrypto.ts до записи в PostgreSQL.
- Хранит ciphertext, scopes, token expiry и encryption key version; token fields не входят в TwitchAccountMetadata.
- loadCredentials() — внутренний Runtime-only путь: проверяет key version и decrypt-ит оба токена с правильным user-id/purpose AAD.
- saveRefreshedTokens() обновляет access/refresh ciphertext и expiry одной SQL update операцией.
- markRevoked() блокирует использование локально отозванного account.
- Не позволяет молча перепривязать Twitch account к другому ownerId: ownerId не меняется в ON CONFLICT UPDATE; mismatch приводит к account_already_linked и rollback.

PostgreSQL integration test использует случайные test Twitch IDs и test credentials. Он проверяет, что в BYTEA колонках нет plaintext, Runtime credentials обратно расшифровываются, refresh сохраняет новую пару, а ownership конфликт отклоняется. Все созданные тестовые записи удаляются.

## 16. Реализация 4.5 — Browser Session Repository и Cookie Policy

**Статус: реализовано и проверено на PostgreSQL + unit tests.**

Добавлены:

- server/src/auth/browserSessionRepository.ts
- server/src/auth/browserSessionRepository.integration.test.ts
- server/src/auth/sessionCookie.ts
- server/src/auth/sessionCookie.test.ts

BrowserSessionRepository:

- Создаёт 32 random bytes opaque secret в base64url.
- В PostgreSQL пишет только SHA-256 hash в web_sessions.token_hash.
- Для Runtime/API возвращает внутренние session metadata (id, ownerId, expiry), но не raw secret и не token hash.
- Проверяет revoked_at IS NULL и expires_at > now при resolve.
- Хеширует User-Agent перед сохранением в user_agent_hash; raw header не сохраняется.
- Поддерживает revoke одной сессии и revoke всех активных сессий пользователя.
- Обновляет last_seen_at не чаще touchIntervalMs, а failure обновления lastSeen не превращает валидную сессию в auth failure.

Cookie policy:

- В production cookie автоматически получает __Host- prefix, Secure, HttpOnly, SameSite=Lax, Path=/, без Domain.
- В development Secure и __Host prefix не используются, остальные security flags сохраняются.
- Logout удаляет cookie с тем же name/path/security и Max-Age=0.
- Parser отвергает duplicate cookie names и неканонические значения; URL decoding не выполняется.
- Cookie helper принимает только 256-bit base64url secret.

PostgreSQL integration test подтверждает hash-only storage, resolve, expiry, logout/revoke и revokeAll. Шесть unit tests проверяют cookie flags, Host prefix, development policy, duplicate cookies, invalid values и clear-cookie behavior.

GitHub Actions run 46088058718:
- 44 unit tests, 44 passed, 0 failed.
- 3 PostgreSQL integration tests, 3 passed.
- Real Redis OAuth State Store smoke — PASS.
- TypeScript, production build, Docker build, migrations, API/Runtime health — PASS.
- Cleanup test volumes — PASS.

## 17. Текущий статус OAuth
### Исторический статус на момент проектирования Stage 4

На этом срезе были реализованы 4.1–4.7; browser cutover ещё не выполнялся. Последующий Stage 5.5 завершил перенос Twitch login/chat на server-owned flow: Dashboard получает HttpOnly session cookie и безопасные account metadata, а не Twitch access/refresh tokens. Browser TMI/IRC и Implicit Grant больше не являются путём Twitch chat MVP.

Stage 4.8/4.9 из первоначального плана не являются открытым блокером: security/integration corrections вошли в последующие audit commits, а frontend cutover завершён в Stage 5.5.

## 18. Реализация 4.6 — Server-side OAuth Routes

**Статус: реализовано; GitHub Actions run 46089340972 завершился success. Подробное подтверждение — раздел 19.**

Добавлены:

- server/src/auth/oauthStateCookie.ts
- server/src/auth/oauthStateCookie.test.ts
- server/src/auth/router.ts
- server/src/auth/twitchAuthRouter.integration.test.ts

API routes нового сервера:

- GET /api/auth/twitch/start — проверяет Dashboard Origin/Referer, создаёт одноразовый Redis state + browser binding cookie и redirect-ит на Twitch Authorization Code Grant.
- GET /auth/twitch/callback — проверяет browser binding и одноразовый state, обменивает code, валидирует access token и scopes, загружает Twitch profile, сохраняет encrypted account и выдаёт browser session cookie.
- GET /api/me — возвращает только user metadata, безопасные bot account metadata и expiry browser session.
- POST /api/auth/logout — требует точный Dashboard Origin, отзывает browser session и очищает cookie.

Callback popup отправляет только фиксированное сообщение OAUTH_AUTH_SUCCESS/OAUTH_ERROR на точный Dashboard origin. Не передаются access token, refresh token, OAuth code, session id или browser session secret. После callback query string очищается через history.replaceState. Error page не отражает OAuth error_description.

Production cookie policy:

- session cookie: __Host-madchatter_session;
- state cookie: __Host-madchatter_oauth_binding;
- оба: Secure, HttpOnly, SameSite=Lax, Path=/, без Domain;
- state cookie TTL: 600 секунд;
- browser session TTL управляется SESSION_TTL_DAYS.

Start и logout routes проверяют Origin; start допускает также точный Referer Dashboard origin для top-level popup navigation. Callback защищается Redis state + HttpOnly browser-binding cookie.

В server/src/api/app.ts подключён router и реальные server-side dependencies. Если Twitch Client ID/Secret или TOKEN_ENCRYPTION_KEY отсутствуют, OAuth start безопасно возвращает 503 и не выдаёт незашифрованные credentials. Production config теперь требует TOKEN_ENCRYPTION_KEY и поддерживает TOKEN_ENCRYPTION_KEY_VERSION (default v1). Key + version пробрасываются через общий Docker Compose environment anchor, включая migration container.

Integration test использует fake Twitch HTTP transport, но настоящие Redis и PostgreSQL. Проверяет:
- отказ OAuth start при чужом Origin;
- redirect на Twitch authorization URL;
- одноразовый state/browser binding;
- успешный callback и запись account/session;
- session cookie flags;
- отсутствие access/refresh token, code и session secret в HTML/JSON;
- metadata-only /api/me;
- logout, revoke и последующий 401;
- отказ logout при чужом Origin.

Frontend пока не переключён: старый Implicit Grant/localStorage/TMI.js сохраняется как legacy до одновременного переноса Twitch Chat на сервер (Stage 5). Новые endpoints прошли CI и готовы для будущего тонкого UI, но не должны считаться production cutover до последующего Stage 5.



## 19. Завершение Stage 4.6 и реализация Stage 4.7 — Twitch Token Lifecycle

### Stage 4.6 — OAuth Routes: завершён

GitHub Actions run 46089340972 завершился **success** для commit 5804ec3bd554da4071895d58c86d8eefacd0b6fb. Проверены TypeScript typecheck, unit tests, production build, Compose config, Docker image build, OAuth route/repository integration на настоящих PostgreSQL и Redis, API/Runtime container startup и health checks.

Проверки Stage 4.6 включают:
- чужой Origin отклоняется для OAuth start/logout;
- callback требует совпадающий browser-binding cookie и одноразовый Redis state;
- OAuth code обменивается только сервером;
- access/refresh tokens записываются только в зашифрованном виде;
- Browser session выдаётся только HttpOnly cookie;
- `/api/me` возвращает безопасные metadata без credentials;
- logout отзывает browser session; последующий запрос получает 401;
- HTML/JSON callback не раскрывает code, access token, refresh token или session secret.

### Stage 4.7 — Runtime Token Lifecycle

Реализовано:
- Runtime создаёт token lifecycle service только при наличии Twitch Client ID/Secret и TOKEN_ENCRYPTION_KEY; ключи остаются в server environment.
- Runtime проверяет все активные user access tokens при старте и затем раз в час через Twitch `/oauth2/validate`.
- Просроченный `expires_in` сам по себе не запускает refresh. Для обычных Twitch API/Chat вызовов предусмотрен реактивный `refreshAfterUnauthorized(twitchUserId, rejectedAccessToken)` после HTTP 401.
- Redis SET NX PX lock сериализует refresh одного Twitch account между Runtime replicas; compare-and-delete Lua script не позволяет одному worker удалить чужую блокировку.
- После refresh новая access/refresh пара зашифровывается и сохраняется одним PostgreSQL UPDATE сразу после ответа Twitch.
- Если refresh token стал недействительным или refresh больше не содержит обязательные chat scopes, аккаунт получает `auth_status=reauth_required` и `reauth_required_at`.
- `revoked_at` по-прежнему означает явное отключение владельцем и не используется как маркер необходимости повторной авторизации.
- Сетевые ошибки, rate limits и 5xx не переводят аккаунт в reauth_required: состояние сохраняется, следующий часовой цикл повторит проверку.
- Runtime останавливает validation scheduler до закрытия Redis/PostgreSQL.

Добавлены:
- `server/migrations/0002_twitch_account_auth_status.sql`
- `server/src/auth/tokenLifecycleService.ts`
- `server/src/auth/tokenLifecycleService.test.ts`
- `server/src/auth/tokenLifecycle.integration.test.ts`

Unit coverage проверяет реактивный refresh, ротацию обеих token values, конкурентные 401 handlers, запрет proactive refresh только по expiry и переход в reauth_required при invalid refresh token. PostgreSQL/Redis integration test запускает два экземпляра lifecycle service против одного реального Redis и PostgreSQL, подтверждает ровно один Twitch refresh и сохранение новой пары, затем проверяет invalid refresh -> reauth_required.

Migration runner теперь применяет две версии схемы. Первая миграция создаёт девять Foundation tables; вторая добавляет `auth_status`, `reauth_required_at` и индекс активных аккаунтов для validation. Существующие encrypted credentials не перезаписываются.

Историческая граница на момент Stage 4.7: Runtime token lifecycle был готов, но Twitch Chat read/send и retry wrapper ещё не были перенесены. Это было завершено в Stage 5.5; актуальный статус Twitch transport см. в [Stage 5](STAGE5_TWITCH_CHAT_RU.md) и [roadmap](SERVER_ROADMAP_RU.md).

Официальные правила Twitch, использованные для lifecycle:
- validate access tokens при старте и затем ежечасно: https://dev.twitch.tv/docs/authentication/validate-tokens/
- предпочитать реактивный refresh после HTTP 401, сохранять новую refresh token и координировать refresh в одном потоке: https://dev.twitch.tv/docs/authentication/refresh-tokens/


### CI acceptance — Stage 4.7

GitHub Actions run 46090762132 for commit 6a2635ce911f8f9c1850c5e814a994cbaa3cfd42 completed with **success**.

All workflow steps passed:
- TypeScript typecheck, unit tests and production build;
- Docker Compose validation and server image build;
- temporary PostgreSQL and Redis startup/readiness;
- real Redis OAuth state smoke test;
- both SQL migrations applied;
- Twitch OAuth routes, account/session repositories and token lifecycle integration tests against real PostgreSQL and Redis;
- API and Runtime container startup and readiness checks;
- environment cleanup.

Stage 4.7 was accepted with the Stage 5 server-side Twitch Chat migration as its planned successor. Stage 5.5 subsequently completed the cutover; this paragraph is retained as the historical acceptance plan. The current roadmap is [SERVER_ROADMAP_RU.md](SERVER_ROADMAP_RU.md).


## Historical Stage 5 plan (completed)

The original Stage 5 Twitch Chat architecture and migration plan is preserved in [STAGE5_TWITCH_CHAT_RU.md](STAGE5_TWITCH_CHAT_RU.md). Stage 5.5 is now accepted; see [the current roadmap](SERVER_ROADMAP_RU.md).


## OAuth scope update for Stage 5.1

The previous IRC scopes `chat:read` and `chat:edit` have been replaced by the current chat scopes `user:read:chat` and `user:write:chat`. The latter prepares the same server-side user-token grant for the Helix sender in Stage 5.2. Existing accounts with only the old IRC scopes will be marked `reauth_required` by Runtime validation and must reconnect through the Authorization Code flow before EventSub can be enabled.

The EventSub WebSocket flow uses a User Access Token belonging to the configured bot account. The condition's `user_id` must match that token identity. The separate Cloud Chatbot App Access Token flow (which uses `user:bot` and broadcaster `channel:bot` authorization) is not part of this single-channel MVP.


## Stage 5.1 acceptance

Stage 5.1 — Runtime EventSub WebSocket receiver — is implemented and CI-verified (GitHub Actions run 46092656388, success). The current next slice is Stage 5.2, Helix Send Chat Message. See [Stage 5 Twitch Chat plan](STAGE5_TWITCH_CHAT_RU.md).


## Дополнение по итогам pre-Stage 5.3 audit — disconnect Twitch account

Отдельно от `POST /api/auth/logout` добавлен `POST /api/auth/twitch/disconnect`.

- Оба POST требуют точный Dashboard `Origin` и действующую HttpOnly browser session.
- `/api/auth/logout` отзывает только browser session. Он намеренно не отключает Twitch bot account и не останавливает серверный runtime.
- `/api/auth/twitch/disconnect` отзывает Twitch access token через OAuth revoke endpoint, затем помечает bot account как revoked.
- Если Twitch возвращает HTTP 400 при корректном Client ID, access token считается уже недействительным и локальный disconnect завершается. HTTP 404 (неверный Client ID), 429, 5xx и сетевые ошибки не стирают локальные credentials.
- После локального revoke зашифрованные access/refresh поля текущей DB row очищаются (пустой BYTEA); runtime больше не может получить эти credentials. Повторный OAuth callback создаёт новую пару ciphertext и снимает revoked state.
- Аккаунт в `reauth_required` также можно явно отключить: специальная repository опция разрешает Runtime/API расшифровать его только для revoke-процедуры, но обычные callers по-прежнему не получают его credentials.

Integration test проверяет отказ чужого Origin, успешный revoke через fake Twitch endpoint, отсутствие токенов в JSON, отсутствие bot account в `/api/me` после disconnect и независимость dashboard logout.

## Production origin validation

Production config теперь требует HTTPS для всех `CORS_ORIGINS` и для `TWITCH_REDIRECT_URI`. Local HTTP callback остаётся разрешён только в development/test окружениях. Production также продолжает требовать `SESSION_COOKIE_SECURE=true`.


### Pre-Stage 5.3 audit corrections

- Added POST /api/auth/twitch/disconnect for explicitly revoking the Twitch bot account. It is independent of browser session logout.
- Local disconnect clears the encrypted token values after Twitch revoke (or when Twitch already considers the token invalid). Temporary Twitch failure leaves the local account intact.
- Production requires HTTPS for Dashboard CORS origins and Twitch callback.
- Runtime's EventSub revocation handler tolerates a Twitch revocation push arriving after the account was already disconnected locally.
- Docker Compose now supplies Twitch OAuth credentials to Runtime as well as API; the migration service does not receive Twitch app secrets.


#### Twitch revoke response handling

The disconnect endpoint treats only HTTP 400 from Twitch revoke as an already-invalid access token, and only because Twitch documents that response as "valid client ID, invalid token". HTTP 404 means the configured Client ID is invalid; local ciphertext is preserved and the endpoint returns a retryable failure so a configuration error cannot erase the account's credentials. The integration test covers transient 503, invalid-client 404 and already-invalid-token 400.


## Pre-Stage 5.3 audit acceptance

The full pre-Stage 5.3 audit was accepted by GitHub Actions run 46095541848 for commit c8105ff8b8fa9a5a25ea6a6f21a2d514790063de (success).

Verified corrections:
- EventSub accepts the Twitch reconnect URL root path and /ws path on the exact official host/standard WSS port; graceful handoff failures preserve a working old session.
- OAuth reauthorization-required state is preserved through EventSub subscribe and Helix send; permanent authorization failures stop reconnect loops.
- Explicit Twitch disconnect has a separate route from dashboard logout, clears live encrypted token fields only after successful/known-invalid token revoke, and preserves local credentials on temporary errors or invalid Client ID.
- Runtime receives Twitch OAuth config in Docker Compose; migration gets only required non-secret CORS and HTTPS redirect settings.
- Production requires HTTPS origins/callback.
- CI tests migration runner idempotency as well as fresh migrations.

Run #84 passed 104 unit tests, 6 PostgreSQL/Redis integration tests, typecheck/build, Compose/Docker validation, migration application + idempotent rerun, and API/Runtime readiness. The complete Stage 5.3 remaining-work list is in [Stage 5 Twitch Chat plan](STAGE5_TWITCH_CHAT_RU.md).

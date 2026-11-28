# Этап 4 — серверный Twitch OAuth

Статус: **аудит завершён, проектирование контракта начато; реализация не переключает старый UI до серверного переноса Twitch Chat.**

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

Эти функции пока являются независимым криптографическим слоем; они ещё не подключены к OAuth routes или Twitch account repository. TOKEN_ENCRYPTION_KEY не читается автоматически этим helper — сервисный слой должен вызвать decodeTokenEncryptionKey(config.TOKEN_ENCRYPTION_KEY) и передавать context с правильным user id, purpose и key version.


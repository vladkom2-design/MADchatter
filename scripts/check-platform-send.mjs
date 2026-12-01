import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Twitch sends use the server adapter; Kick and Joystick retain their local
// platform managers. All HTTP calls are intercepted locally.
const bundle = await build({
  stdin: { contents: `
    export { sendServerChatMessage, ServerChatRequestError } from './src/lib/serverChat';
    export { kickSendManager } from './src/lib/kick';
    export { joystickSendManager } from './src/lib/joystick';
  `, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', define: { 'import.meta.env': '{}' },
  plugins: [{ name: 'local-boundaries', setup(builder) {
    builder.onResolve({ filter: /^(sonner|\.\.\/store)$/ }, ({ path }) => ({ path, namespace: 'fake' }));
    builder.onLoad({ filter: /.*/, namespace: 'fake' }, ({ path }) => ({ contents:
      path === 'sonner' ? 'export const toast = { error() {} };'
      : 'export const useAppStore = { getState: () => ({ bots: [] }) };',
    }));
  } }],
});
globalThis.localStorage = { getItem: (key) => key === 'kick_session'
  ? JSON.stringify({ username: 'fixture', accessToken: 'fixture-only', userId: '1' }) : null };
let kickDeliver;
const requests = [];
globalThis.fetch = async (url, options) => {
  const target = String(url);
  if (target.endsWith('/api/chat/messages')) {
    requests.push({ url: target, options });
    return Response.json({ status: 'sent', messageId: 'server-message-1' });
  }
  if (target.endsWith('/channels/fixture')) return Response.json({ chatroom: { id: 2 }, user_id: 3 });
  assert.ok(target.endsWith('/chat'), `Unexpected endpoint: ${target}`);
  return kickDeliver(JSON.parse(options.body).content);
};
const { sendServerChatMessage, ServerChatRequestError, kickSendManager, joystickSendManager } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text + String.fromCharCode(10) + '//# sourceURL=platform-send-fixture.mjs').toString('base64')}`
);
let scenarios = 0;

await assert.rejects(
  sendServerChatMessage({ message: 'x'.repeat(501) }),
  (error) => error instanceof ServerChatRequestError && error.status === 400,
);
assert.equal(requests.length, 0, 'invalid Twitch sends never reach the API');
scenarios++;

const sent = await sendServerChatMessage({ message: 'hello', replyParentMessageId: 'parent-42' });
assert.deepEqual(sent, { status: 'sent', messageId: 'server-message-1' });
assert.equal(requests.length, 1);
const twitchRequestBody = JSON.parse(requests[0].options.body);
assert.deepEqual({
  message: twitchRequestBody.message,
  replyParentMessageId: twitchRequestBody.replyParentMessageId,
}, {
  message: 'hello',
  replyParentMessageId: 'parent-42',
});
assert.match(String(twitchRequestBody.requestId),
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
assert.equal(requests[0].options.method, 'POST');
assert.equal(requests[0].options.credentials, 'include');
assert.equal(requests[0].options.redirect, 'error');
assert.equal(new Headers(requests[0].options.headers).get('authorization'), null);
scenarios++;

const queuedRequest = requests.length;
globalThis.fetch = async (url, options) => {
  const target = String(url);
  if (target.endsWith('/api/chat/messages')) {
    requests.push({ url: target, options });
    return Response.json({
      status: 'queued',
      sendId: '11111111-1111-4111-8111-111111111111',
    }, { status: 202 });
  }
  if (target.endsWith('/channels/fixture')) return Response.json({ chatroom: { id: 2 }, user_id: 3 });
  assert.ok(target.endsWith('/chat'), `Unexpected endpoint: ${target}`);
  return kickDeliver(JSON.parse(options.body).content);
};
const queued = await sendServerChatMessage({ message: 'will wait in the durable sender lane' });
assert.deepEqual(queued, {
  status: 'queued',
  sendId: '11111111-1111-4111-8111-111111111111',
});
assert.equal(requests.length, queuedRequest + 1);
const queuedRequestBody = JSON.parse(requests[queuedRequest].options.body);
assert.match(String(queuedRequestBody.requestId),
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
scenarios++;

const droppedRequest = requests.length;
globalThis.fetch = async (url, options) => {
  if (String(url).endsWith('/api/chat/messages')) {
    requests.push({ url: String(url), options });
    return Response.json({ status: 'dropped', dropReason: { code: 'rate_limited', message: 'Slow down' } });
  }
  if (String(url).endsWith('/channels/fixture')) return Response.json({ chatroom: { id: 2 }, user_id: 3 });
  assert.ok(String(url).endsWith('/chat'));
  return kickDeliver(JSON.parse(options.body).content);
};
const dropped = await sendServerChatMessage({ message: 'will be rate limited' });
assert.equal(dropped.status, 'dropped');
assert.equal(requests.length, droppedRequest + 1);
scenarios++;

assert.equal(JSON.stringify(sent).includes('accessToken'), false);
assert.equal(JSON.stringify(sent).includes('refreshToken'), false);
scenarios++;

let joystickDeliver;
const client = { sendMessage: (message) => joystickDeliver(message) };
const adapters = [
  { name: 'Kick', send: (message) => kickSendManager.send('fixture', message),
    set: (deliver) => { kickDeliver = async (message) => { await deliver(message); return Response.json({}); }; } },
  { name: 'Joystick', send: (message) => joystickSendManager.send('fixture', message, client),
    set: (deliver) => { joystickDeliver = (message) => { deliver(message); return true; }; } },
];
for (const adapter of adapters) {
  let total = 0;
  adapter.set(() => { total++; });
  await assert.rejects(adapter.send('x'.repeat(501)), /500-character/);
  assert.equal(total, 0);
  scenarios++;

  const pair = await Promise.allSettled([adapter.send('duplicate'), adapter.send('duplicate')]);
  assert.equal(pair.filter((result) => result.status === 'fulfilled').length, 1, `${adapter.name}: concurrent duplicate`);
  assert.equal(total, 1);
  scenarios++;

  adapter.set(() => { throw new Error('fixture offline'); });
  await assert.rejects(adapter.send('retry'), /fixture offline/);
  adapter.set(() => { total++; });
  await adapter.send('retry');
  assert.equal(total, 2, `${adapter.name}: failed-send retry`);
  scenarios++;
  console.log(`PASS ${adapter.name}: size validation, concurrent deduplication, failed-send retry`);
}
console.log(`PASS: ${scenarios} platform-send integration scenarios (server Twitch API + local Kick/Joystick transports, zero live sends).`);

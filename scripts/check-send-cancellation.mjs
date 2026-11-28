import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { getEventListeners } from 'node:events';

// Exercise the real Dashboard send coordinator and store against local
// cancellable provider adapters. Twitch is represented by the authenticated
// server API adapter; no browser TMI client or live provider I/O is created.
const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
};
globalThis.window = Object.assign(new EventTarget(), { localStorage });
const fx = globalThis.__sendTest = {
  session: { username: 'fixture', userId: 'owner-1' },
  kickSession: { username: 'kick-fixture', userId: 'kick-1', accessToken: 'local-only' },
  requests: [],
  writes: [],
  completions: [],
  kickWrites: [],
  joystickWrites: [],
};
const mocks = {
  sonner: `export const toast = { error() {}, info() {}, success() {}, warning() {} };`,
  serverTwitchAuth: `
    export function getServerTwitchIdentity() { return globalThis.__sendTest.session; }
    export async function refreshServerTwitchAuth() {}
  `,
  serverChat: `
    export class ServerChatRequestError extends Error {
      constructor(code, message, status) { super(message); this.code = code; this.status = status; }
    }
    export async function sendServerChatMessage(input, options = {}) {
      const f = globalThis.__sendTest;
      const signal = options.signal;
      f.requests.push({ input, signal });
      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => signal?.removeEventListener('abort', cancel);
        const complete = () => {
          if (settled) return;
          settled = true;
          cleanup();
          f.writes.push(input.message);
          resolve({ status: 'sent', messageId: 'fixture-server-message' });
        };
        const cancel = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const index = f.completions.indexOf(complete);
          if (index >= 0) f.completions.splice(index, 1);
          reject(new f.Cancelled());
        };
        f.completions.push(complete);
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
      });
    }
  `,
  kick: `
    export function getKickSession() { return globalThis.__sendTest.kickSession; }
    export async function sendKickMessage(channel, message, signal) {
      if (signal?.aborted) throw new globalThis.__sendTest.Cancelled();
      globalThis.__sendTest.kickWrites.push({ botId: null, channel, message });
    }
    export async function sendKickMessageAsBot(botId, channel, message, signal) {
      if (signal?.aborted) throw new globalThis.__sendTest.Cancelled();
      globalThis.__sendTest.kickWrites.push({ botId, channel, message });
    }
  `,
  joystick: `
    export function getJoystickSession() {
      return { username: 'joystick-fixture', channelId: 'joystick-1' };
    }
    export async function sendJoystickMessage(channel, message, client, signal) {
      if (signal?.aborted) throw new globalThis.__sendTest.Cancelled();
      globalThis.__sendTest.joystickWrites.push({ channel, message });
    }
  `,
};
const stdin = [
  "export { useAppStore } from './src/store';",
  "export { getPlatformSendFn } from './src/lib/platformSend';",
  "export { SendCancelledError } from './src/lib/sendCancellation';",
  "export { createAutoForgeExecutionGuard } from './src/lib/sessionScope';",
].join(String.fromCharCode(10));
const bundle = await build({
  stdin: { contents: stdin, resolveDir: process.cwd() },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  define: { 'import.meta.env': '{}' },
  plugins: [{
    name: 'local-send-boundaries',
    setup(builder) {
      builder.onResolve({
        filter: /^(sonner|\.\/serverChat|\.\/serverTwitchAuth|\.\/kick|\.\/joystick)$/,
      }, ({ path }) => ({ path, namespace: 'send-fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'send-fixture' }, ({ path }) => ({
        contents: mocks[path.replace(/^\.\//, '')] ?? mocks[path],
        loader: 'js',
      }));
    },
  }],
});
const source = bundle.outputFiles[0].text;
const api = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const { useAppStore: store, getPlatformSendFn: send, SendCancelledError: Cancelled } = api;
fx.Cancelled = Cancelled;
const initial = store.getState();
let activeSubscriptions = 0;
const originalSubscribe = store.subscribe;
store.subscribe = listener => {
  activeSubscriptions++;
  const unsubscribe = originalSubscribe(listener);
  return () => { activeSubscriptions--; unsubscribe(); };
};
const tick = () => new Promise(resolve => setImmediate(resolve));

async function reset(platform = 'twitch') {
  store.setState(initial, true);
  store.setState({
    platform,
    sessionRevision: 0,
    multiBotEnabled: false,
    botsGlobalStop: false,
    autoForgeEnabled: false,
    autoForgeAutoCheckEnabled: false,
  });
  store.getState().updateStreamMetadata({ channelName: 'alpha' });
  fx.session = { username: 'fixture', userId: 'owner-1' };
  fx.requests = [];
  fx.writes = [];
  fx.completions = [];
  fx.kickWrites = [];
  fx.joystickWrites = [];
  storage.clear();
}

let passed = 0;
async function scenario(name, run) {
  await run();
  assert.equal(activeSubscriptions, 0, 'store subscriptions must be released');
  assert.equal(getEventListeners(window, 'storage').length, 0, 'storage listener must be released');
  assert.equal(getEventListeners(window, 'send-identity-changed').length, 0, 'identity listener must be released');
  passed++;
  console.log('PASS ' + name);
}
function completeNext() {
  const complete = fx.completions.shift();
  assert.ok(complete, 'an in-flight server send should be registered');
  complete();
}

await scenario('Twitch sends through the server adapter using a safe identity', async () => {
  await reset();
  const pending = send('twitch')('alpha', 'server-owned send');
  await tick();
  assert.equal(fx.requests.length, 1);
  assert.deepEqual(fx.requests[0].input, { message: 'server-owned send' });
  assert.ok(fx.requests[0].signal instanceof AbortSignal);
  completeNext();
  await pending;
  assert.deepEqual(fx.writes, ['server-owned send']);
});

await scenario('an absent server identity blocks Twitch sends before the API', async () => {
  await reset();
  fx.session = null;
  await assert.rejects(send('twitch')('alpha', 'must not send'), /server-managed Twitch account/i);
  assert.equal(fx.requests.length, 0);
});

await scenario('Twitch per-bot sends are rejected; one owner identity is authoritative', async () => {
  await reset();
  await assert.rejects(send('twitch', 'legacy-twitch-slot')('alpha', 'must not send'), /server-managed Twitch account/i);
  assert.equal(fx.requests.length, 0);
});

await scenario('global STOP blocks automation but permits explicit manual delivery', async () => {
  await reset();
  store.getState().setBotsGlobalStop(true);
  await assert.rejects(send('twitch')('alpha', 'blocked automation'), Cancelled);
  assert.equal(fx.requests.length, 0);
  const pending = send('twitch', undefined, { bypassGlobalStop: true })('alpha', 'operator message');
  await tick();
  completeNext();
  await pending;
  assert.deepEqual(fx.writes, ['operator message']);
});

await scenario('STOP permanently cancels an active request even after immediate resume', async () => {
  await reset();
  const pending = assert.rejects(send('twitch')('alpha', 'stopped in flight'), Cancelled);
  await tick();
  assert.equal(fx.requests.length, 1);
  store.getState().setBotsGlobalStop(true);
  store.getState().setBotsGlobalStop(false);
  await pending;
  assert.deepEqual(fx.writes, []);
});

await scenario('external cancellation aborts the server request and prevents delivery', async () => {
  await reset();
  const controller = new AbortController();
  const pending = assert.rejects(send('twitch')('alpha', 'cancelled', controller.signal), Cancelled);
  await tick();
  controller.abort();
  await pending;
  assert.deepEqual(fx.writes, []);
});

await scenario('channel change cancels an in-flight server send', async () => {
  await reset();
  const pending = assert.rejects(send('twitch')('alpha', 'old channel'), Cancelled);
  await tick();
  store.getState().updateStreamMetadata({ channelName: 'beta' });
  await pending;
  assert.deepEqual(fx.writes, []);
});

await scenario('server identity replacement cancels an in-flight request', async () => {
  await reset();
  const pending = assert.rejects(send('twitch')('alpha', 'old identity'), Cancelled);
  await tick();
  fx.session = { username: 'replacement', userId: 'owner-2' };
  window.dispatchEvent(new Event('send-identity-changed'));
  await pending;
  assert.deepEqual(fx.writes, []);
});

await scenario('AutoForge OFF/ON keeps cancellation sticky for the active request', async () => {
  await reset();
  store.setState({ autoForgeEnabled: true, autoForgeAutoCheckEnabled: true });
  const guard = api.createAutoForgeExecutionGuard(() => true);
  const pending = assert.rejects(send('twitch')('alpha', 'autoforge request', guard.signal), Cancelled);
  await tick();
  store.getState().setAutoForgeEnabled(false);
  store.getState().setAutoForgeEnabled(true);
  await pending;
  guard.dispose();
  assert.equal(guard.signal.aborted, true);
  assert.deepEqual(fx.writes, []);
});

await scenario('Kick multi-bot delivery remains local and independent', async () => {
  await reset('kick');
  const botId = store.getState().addBot({
    label: 'Kick fixture',
    platform: 'kick',
    active: true,
    session: { username: 'kick-bot', userId: 'kick-bot-1', accessToken: 'local-only' },
  });
  store.setState({ multiBotEnabled: true });
  await send('kick', botId)('alpha', 'kick message');
  assert.deepEqual(fx.kickWrites, [{ botId, channel: 'alpha', message: 'kick message' }]);
  assert.equal(fx.requests.length, 0);
});

await scenario('Joystick keeps its existing browser-side send path', async () => {
  await reset('joystick');
  window.__joystickChatClient = { getChannelId: () => 'joystick-1', sendMessage: () => true };
  await send('joystick')('alpha', 'joystick message');
  assert.deepEqual(fx.joystickWrites, [{ channel: 'alpha', message: 'joystick message' }]);
  assert.equal(fx.requests.length, 0);
  delete window.__joystickChatClient;
});

await scenario('retrying after a cancelled send uses a fresh authenticated request', async () => {
  await reset();
  const controller = new AbortController();
  const first = assert.rejects(send('twitch')('alpha', 'retry me', controller.signal), Cancelled);
  await tick();
  controller.abort();
  await first;
  const second = send('twitch')('alpha', 'retry me');
  await tick();
  completeNext();
  await second;
  assert.deepEqual(fx.writes, ['retry me']);
});

console.log(passed + ' send-cancellation integration scenarios passed; no live provider calls.');

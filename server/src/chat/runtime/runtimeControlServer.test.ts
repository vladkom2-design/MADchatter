import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import test from 'node:test';

import { TwitchChatSendQueueError, type TwitchChatSendQueue } from '../twitchChatSendQueue.js';
import { handleRuntimeControlRequest } from './runtimeControlServer.js';

const token = 'runtime-control-test-secret-' + 'x'.repeat(32);

async function withServer(
  handler: RequestListener,
  action: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await action('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()));
  }
}

function createHandler(queue: TwitchChatSendQueue | null) {
  return async (req: Parameters<typeof handleRuntimeControlRequest>[0], res: Parameters<typeof handleRuntimeControlRequest>[1]) => {
    const handled = await handleRuntimeControlRequest(req, res, {
      controlToken: token,
      getSendQueue: () => queue,
    });
    if (!handled) { res.writeHead(404); res.end(); }
  };
}

test('Runtime internal send endpoint rejects requests without its service token', async () => {
  await withServer(createHandler(null), async (url) => {
    const response = await fetch(url + '/internal/chat/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    assert.equal(response.status, 401);
  });
});

test('Runtime internal send endpoint validates its payload before touching the queue', async () => {
  let enqueueCalls = 0;
  const queue = {
    enqueue: async () => {
      enqueueCalls += 1;
      return { status: 'sent', messageId: 'sent-1', isSent: true, dropReason: null };
    },
  } as unknown as TwitchChatSendQueue;
  await withServer(createHandler(queue), async (url) => {
    const response = await fetch(url + '/internal/chat/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    });
    assert.equal(response.status, 400);
    assert.equal(enqueueCalls, 0);
  });
});

test('Runtime internal send endpoint returns a safe Helix result', async () => {
  const queue = {
    enqueue: async (input: { message: string }) => ({
      status: 'dropped', isSent: false, messageId: null,
      dropReason: { code: input.message === 'blocked' ? 'automod' : 'unknown', message: 'safe reason' },
    }),
  } as unknown as TwitchChatSendQueue;
  await withServer(createHandler(queue), async (url) => {
    const response = await fetch(url + '/internal/chat/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'blocked', senderUserId: 'cannot-select-identity' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { status: string; dropReason: { code: string } };
    assert.equal(body.status, 'dropped');
    assert.equal(body.dropReason.code, 'automod');
  });
});


test('Runtime internal send endpoint fails closed when shared rate coordination is unavailable', async () => {
  const queue = {
    enqueue: async () => { throw new TwitchChatSendQueueError('rate_limit_unavailable'); },
  } as unknown as TwitchChatSendQueue;
  await withServer(createHandler(queue), async (url) => {
    const response = await fetch(url + '/internal/chat/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'do not send without Redis coordination' }),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: 'send_rate_limiter_unavailable' } });
  });
});

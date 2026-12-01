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
      mediaWorkerControlToken: token + '-media',
      enqueueManualSend: async (input, _requestId, signal) => {
        if (!queue) throw new TwitchChatSendQueueError('closed');
        return queue.enqueue(input, { signal });
      },
      validateMediaWorkloadLease: async (_identity, operation) => operation !== 'frame',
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


test('Runtime internal send endpoint returns 202 when the durable send is accepted but not yet dispatched', async () => {
  const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let persistedRequestId = '';
  let persistedMessage = '';
  const handler = async (
    req: Parameters<typeof handleRuntimeControlRequest>[0],
    res: Parameters<typeof handleRuntimeControlRequest>[1],
  ) => {
    const handled = await handleRuntimeControlRequest(req, res, {
      controlToken: token,
      mediaWorkerControlToken: token + '-media',
      enqueueManualSend: async (input, id) => {
        persistedRequestId = id;
        persistedMessage = input.message;
        return { status: 'queued', sendId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
      },
      validateMediaWorkloadLease: async () => true,
    });
    if (!handled) { res.writeHead(404); res.end(); }
  };
  await withServer(handler, async (url) => {
    const response = await fetch(url + '/internal/chat/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'durable but waiting', requestId }),
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      status: 'queued',
      sendId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
  });
  assert.equal(persistedRequestId, requestId);
  assert.equal(persistedMessage, 'durable but waiting');
});

test('Runtime media lease validator rejects missing service credentials', async () => {
  const handler = async (req: Parameters<typeof handleRuntimeControlRequest>[0], res: Parameters<typeof handleRuntimeControlRequest>[1]) => {
    const handled = await handleRuntimeControlRequest(req, res, {
      controlToken: token, mediaWorkerControlToken: token + '-media',
      enqueueManualSend: async () => { throw new TwitchChatSendQueueError('closed'); },
      validateMediaWorkloadLease: async () => true,
    });
    if (!handled) { res.writeHead(404); res.end(); }
  };
  await withServer(handler, async (url) => {
    const response = await fetch(url + '/internal/v1/media-workload/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 401);
  });
});

test('Runtime media lease validator checks exact grant identity and allows cleanup after drain', async () => {
  const operations: string[] = [];
  const handler = async (req: Parameters<typeof handleRuntimeControlRequest>[0], res: Parameters<typeof handleRuntimeControlRequest>[1]) => {
    const handled = await handleRuntimeControlRequest(req, res, {
      controlToken: token, mediaWorkerControlToken: token + '-media',
      enqueueManualSend: async () => { throw new TwitchChatSendQueueError('closed'); },
      validateMediaWorkloadLease: async (_identity, operation) => {
        operations.push(operation);
        return operation !== 'frame';
      },
    });
    if (!handled) { res.writeHead(404); res.end(); }
  };
  const identity = {
    id: '11111111-1111-4111-8111-111111111111',
    channelId: '22222222-2222-4222-8222-222222222222',
    sessionId: '33333333-3333-4333-8333-333333333333',
    sessionGeneration: 2,
    streamId: 'stream-1',
    workloadType: 'media_capture',
    ownerId: 'media-worker-1',
    parentLeaseOwner: 'runtime-worker-1',
    fencingToken: '7',
  };
  await withServer(handler, async (url) => {
    const headers = {
      Authorization: 'Bearer ' + token + '-media',
      'Content-Type': 'application/json',
    };
    const accepted = await fetch(url + '/internal/v1/media-workload/validate', {
      method: 'POST', headers, body: JSON.stringify({ identity, operation: 'stop' }),
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { current: true });

    const rejected = await fetch(url + '/internal/v1/media-workload/validate', {
      method: 'POST', headers, body: JSON.stringify({ identity, operation: 'frame' }),
    });
    assert.equal(rejected.status, 409);
    assert.deepEqual(await rejected.json(), { current: false });

    const malformed = await fetch(url + '/internal/v1/media-workload/validate', {
      method: 'POST', headers, body: JSON.stringify({ identity: { ...identity, fencingToken: '0' }, operation: 'start' }),
    });
    assert.equal(malformed.status, 400);

    const wrongWorkloadType = await fetch(url + '/internal/v1/media-workload/validate', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        identity: { ...identity, workloadType: 'eventsub_ingress' },
        operation: 'start',
      }),
    });
    assert.equal(wrongWorkloadType.status, 400);
  });
  assert.deepEqual(operations, ['stop', 'frame']);
});

test('Runtime media lease validator fails closed when PostgreSQL authority is unavailable', async () => {
  const handler = async (req: Parameters<typeof handleRuntimeControlRequest>[0], res: Parameters<typeof handleRuntimeControlRequest>[1]) => {
    const handled = await handleRuntimeControlRequest(req, res, {
      controlToken: token, mediaWorkerControlToken: token + '-media',
      enqueueManualSend: async () => { throw new TwitchChatSendQueueError('closed'); },
      validateMediaWorkloadLease: async () => { throw new Error('database unavailable'); },
    });
    if (!handled) { res.writeHead(404); res.end(); }
  };
  const identity = {
    id: '11111111-1111-4111-8111-111111111111',
    channelId: '22222222-2222-4222-8222-222222222222',
    sessionId: '33333333-3333-4333-8333-333333333333',
    sessionGeneration: 2, streamId: 'stream-1', workloadType: 'media_capture',
    ownerId: 'media-worker-1', parentLeaseOwner: 'runtime-worker-1', fencingToken: '7',
  };
  await withServer(handler, async (url) => {
    const response = await fetch(url + '/internal/v1/media-workload/validate', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token + '-media', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity, operation: 'start' }),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: 'lease_validation_unavailable' } });
  });
});

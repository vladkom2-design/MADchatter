import assert from 'node:assert/strict';
import test from 'node:test';

import { MediaWorkerClient, MediaWorkerClientError } from './mediaWorkerClient.js';

const identity = {
  sessionId: 'session-1',
  generation: 2,
  streamId: 'stream-1',
  broadcasterLogin: 'mychannel',
  workload: {
    grantId: '11111111-1111-4111-8111-111111111111',
    channelId: '22222222-2222-4222-8222-222222222222',
    workloadType: 'media_capture' as const,
    ownerId: 'media-worker-1',
    parentLeaseOwner: 'runtime-worker-1',
    fencingToken: '7',
  },
};

function client(fetchImpl: typeof fetch): MediaWorkerClient {
  return new MediaWorkerClient({
    baseUrl: 'http://media-worker:8090',
    controlToken: 'x'.repeat(40),
    fetchImpl,
  });
}

test('start and transcript requests are session scoped and use private bearer authentication', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const worker = client((async (input, init) => {
    calls.push({ url: String(input), ...(init ? { init } : {}) });
    return new Response(JSON.stringify(
      String(input).endsWith('/session/start') ? { started: true } :
        { segments: [{ id: 'tr_1', text: 'Привет', startedAt: '2026-11-29T00:00:00Z', endedAt: '2026-11-29T00:00:02Z', latencyMs: 120 }] },
    ), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);

  await worker.startSession(identity);
  const segments = await worker.getTranscript(identity);
  assert.equal(calls[0]?.url, 'http://media-worker:8090/internal/v1/session/start');
  assert.equal(new Headers(calls[0]?.init?.headers).get('authorization'), 'Bearer ' + 'x'.repeat(40));
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
    sessionId: 'session-1', generation: 2, streamId: 'stream-1',
    workload: {
      grantId: '11111111-1111-4111-8111-111111111111',
      channelId: '22222222-2222-4222-8222-222222222222',
      workloadType: 'media_capture', ownerId: 'media-worker-1',
      parentLeaseOwner: 'runtime-worker-1', fencingToken: '7',
    },
  });
  assert.equal(segments[0]?.text, 'Привет');
});

test('frame response is validated as a bounded JPEG and returned only in memory', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const worker = client((async () => new Response(jpeg, {
    status: 200, headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' },
  })) as typeof fetch);
  const image = await worker.captureFrame(identity);
  assert.equal(image.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(image.dataBase64, 'base64').length, jpeg.length);
});

test('worker errors do not expose response bodies', async () => {
  const worker = client((async () => new Response('sensitive stream url', { status: 503 })) as typeof fetch);
  await assert.rejects(worker.getTranscript(identity),
    (error: unknown) => error instanceof MediaWorkerClientError && error.code === 'worker_unavailable');
});

test('invalid worker base URLs and short shared tokens are rejected', () => {
  assert.throws(() => new MediaWorkerClient({ baseUrl: 'http://127.0.0.1:8090/path?x=1', controlToken: 'x'.repeat(40) }));
  assert.throws(() => new MediaWorkerClient({ baseUrl: 'http://media-worker:8090', controlToken: 'short' }));
});


test('Runtime lease heartbeat uses the active session identity and private bearer credential', async () => {
  let captured: { url?: string; init?: RequestInit } = {};
  const worker = client((async (input, init) => {
    captured = { url: String(input), ...(init ? { init } : {}) };
    return new Response(JSON.stringify({ heartbeat: true, leaseSeconds: 30 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch);
  await worker.heartbeat(identity);
  assert.equal(captured.url, 'http://media-worker:8090/internal/v1/session/heartbeat');
  assert.equal(new Headers(captured.init?.headers).get('authorization'), 'Bearer ' + 'x'.repeat(40));
  assert.deepEqual(JSON.parse(String(captured.init?.body)), {
    sessionId: 'session-1', generation: 2, streamId: 'stream-1', workload: identity.workload,
  });
});


test('frame response without content-length is streamed with a strict one-megabyte cap', async () => {
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1_048_577));
      controller.close();
    },
  });
  const worker = client((async () => new Response(oversized, {
    status: 200, headers: { 'content-type': 'image/jpeg' },
  })) as typeof fetch);
  await assert.rejects(worker.captureFrame(identity),
    (error: unknown) => error instanceof MediaWorkerClientError && error.code === 'frame_too_large');
});

test('transcript client enforces the same maximum character budget as the media worker', async () => {
  const segments = Array.from({ length: 8 }, (_, index) => ({
    id: 'tr_' + index,
    text: 'x'.repeat(1_200),
    startedAt: '2026-11-29T00:00:00Z',
    endedAt: '2026-11-29T00:00:01Z',
    latencyMs: 1,
  }));
  const worker = client((async () => new Response(JSON.stringify({ segments }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })) as typeof fetch);
  await assert.rejects(worker.getTranscript(identity),
    (error: unknown) => error instanceof MediaWorkerClientError && error.code === 'invalid_worker_response');
});


test('stop is scoped to the exact child lease and stream identity', async () => {
  let captured: { url?: string; body?: unknown } = {};
  const worker = client((async (input, init) => {
    captured = { url: String(input), body: JSON.parse(String(init?.body)) };
    return new Response(JSON.stringify({ stopped: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch);
  await worker.stopSession(identity, 'runtime_stop');
  assert.equal(captured.url, 'http://media-worker:8090/internal/v1/session/stop');
  assert.deepEqual(captured.body, {
    sessionId: 'session-1', generation: 2, streamId: 'stream-1',
    workload: identity.workload, reason: 'runtime_stop',
  });
});

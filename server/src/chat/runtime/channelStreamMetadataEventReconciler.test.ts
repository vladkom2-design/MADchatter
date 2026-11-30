import assert from 'node:assert/strict';
import test from 'node:test';

import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import type { RuntimeWorkloadLease } from './workloadLeaseRepository.js';
import {
  ChannelStreamMetadataEventReconciler,
  type ChannelStreamMetadataEventClient,
  type ChannelStreamMetadataEventRepository,
} from './channelStreamMetadataEventReconciler.js';
import type {
  TwitchChannelStreamMetadataSnapshot,
  TwitchStreamMetadataEvent,
} from '../streamMetadata.js';

const session: RuntimeSessionIdentity = {
  id: 'session-1',
  channelId: 'channel-1',
  twitchAccountId: 'account-1',
  broadcasterUserId: 'broadcaster-1',
  generation: 3,
  leaseOwner: 'runtime-worker-1',
  leaseUntil: new Date(Date.now() + 30_000),
  desiredState: 'running',
};


const workloadLease: RuntimeWorkloadLease = {
  id: '11111111-1111-4111-8111-111111111111',
  channelId: session.channelId,
  sessionId: session.id,
  sessionGeneration: session.generation,
  workloadType: 'eventsub_ingress',
  ownerId: 'eventsub-worker-1',
  parentLeaseOwner: session.leaseOwner,
  fencingToken: '42',
  status: 'active',
  leaseUntil: new Date(Date.now() + 30_000),
};

function makeEvent(
  overrides: Partial<TwitchStreamMetadataEvent> = {},
): TwitchStreamMetadataEvent {
  return {
    eventSubMessageId: 'eventsub-message-1',
    eventType: 'stream.online',
    broadcasterUserId: 'broadcaster-1',
    receivedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<TwitchChannelStreamMetadataSnapshot> = {},
): TwitchChannelStreamMetadataSnapshot {
  return {
    broadcasterId: 'broadcaster-1',
    streamStatus: 'live',
    streamId: 'stream-1',
    streamType: 'live',
    streamTitle: 'A current stream title',
    streamCategoryId: '509658',
    streamCategoryName: 'Just Chatting',
    streamLanguage: 'ru',
    streamStartedAt: new Date(Date.now() - 60_000).toISOString(),
    viewerCount: 123,
    streamTags: ['live'],
    channelTitle: 'Channel title',
    channelCategoryId: '509658',
    channelCategoryName: 'Just Chatting',
    broadcasterLanguage: 'ru',
    channelTags: [],
    contentClassificationLabels: [],
    observedAt: new Date().toISOString(),
    ...overrides,
  };
}

function createHarness(options: {
  alreadyProcessed?: boolean;
  fetchSnapshot?: (signal: AbortSignal | undefined) => Promise<TwitchChannelStreamMetadataSnapshot>;
  saveResult?: 'accepted' | 'duplicate' | 'stale_generation';
  saveError?: Error;
  onError?: () => void;
} = {}) {
  const calls = { hasProcessed: 0, fetch: 0, save: 0 };
  const receipts = new Set<string>();
  if (options.alreadyProcessed) receipts.add('eventsub-message-1');
  const saved: Array<{
    session: RuntimeSessionIdentity;
    snapshot: TwitchChannelStreamMetadataSnapshot;
    eventId: string;
    eventType: TwitchStreamMetadataEvent['eventType'];
    workloadLease: RuntimeWorkloadLease;
  }> = [];
  const errors: Array<{ code: string; eventType: TwitchStreamMetadataEvent['eventType'] }> = [];
  const client: ChannelStreamMetadataEventClient = {
    async getSnapshot(_input, signal) {
      calls.fetch += 1;
      return options.fetchSnapshot ? options.fetchSnapshot(signal) : makeSnapshot();
    },
  };
  const repository: ChannelStreamMetadataEventRepository = {
    async hasProcessedEvent(eventId) {
      calls.hasProcessed += 1;
      return receipts.has(eventId);
    },
    async saveSnapshotForEvent(runtimeSession, snapshot, eventId, eventType, actualLease) {
      calls.save += 1;
      saved.push({ session: runtimeSession, snapshot, eventId, eventType, workloadLease: actualLease });
      if (options.saveError) throw options.saveError;
      if (options.saveResult !== 'duplicate') receipts.add(eventId);
      return options.saveResult ?? 'accepted';
    },
  };
  const reconciler = new ChannelStreamMetadataEventReconciler(
    session,
    'bot-1',
    client,
    repository,
    (code, eventType) => {
      errors.push({ code, eventType });
      options.onError?.();
    },
  );
  return { reconciler, calls, saved, errors, receipts };
}

test('reconciles all supported metadata event types through an authoritative Helix snapshot', async () => {
  for (const eventType of ['stream.online', 'stream.offline', 'channel.update'] as const) {
    const h = createHarness();
    const event = makeEvent({ eventSubMessageId: 'event-' + eventType, eventType });
    const result = await h.reconciler.handle(event, new AbortController().signal, workloadLease);
    assert.equal(result, 'accepted');
    assert.equal(h.calls.hasProcessed, 1);
    assert.equal(h.calls.fetch, 1);
    assert.equal(h.calls.save, 1);
    assert.equal(h.saved[0]?.session.id, session.id);
    assert.equal(h.saved[0]?.eventId, event.eventSubMessageId);
    assert.equal(h.saved[0]?.eventType, eventType);
    assert.deepEqual(h.saved[0]?.workloadLease, workloadLease);
    assert.equal(h.saved[0]?.snapshot.broadcasterId, event.broadcasterUserId);
  }
});

test('durable duplicate preflight skips Helix and persistence', async () => {
  const h = createHarness({ alreadyProcessed: true });
  const result = await h.reconciler.handle(makeEvent(), new AbortController().signal, workloadLease);
  assert.equal(result, 'duplicate');
  assert.deepEqual(h.calls, { hasProcessed: 1, fetch: 0, save: 0 });
  assert.equal(h.reconciler.getSnapshot().duplicates, 1);
});

test('records a concurrent duplicate returned by the transactional repository', async () => {
  const h = createHarness({ saveResult: 'duplicate' });
  assert.equal(await h.reconciler.handle(makeEvent(), new AbortController().signal, workloadLease), 'duplicate');
  assert.equal(h.calls.fetch, 1);
  assert.equal(h.reconciler.getSnapshot().duplicates, 1);
});

test('records stale Runtime generation results without reporting reconciliation success', async () => {
  const h = createHarness({ saveResult: 'stale_generation' });
  assert.equal(await h.reconciler.handle(makeEvent(), new AbortController().signal, workloadLease), 'stale_generation');
  assert.equal(h.reconciler.getSnapshot().staleGeneration, 1);
  assert.equal(h.reconciler.getSnapshot().reconciled, 0);
});

test('failed Helix fetch is retryable and emits only a normalized error code', async () => {
  let fetchCalls = 0;
  const h = createHarness({
    fetchSnapshot: async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        const error = new Error('raw provider body must not enter telemetry');
        Object.assign(error, { code: 'rate_limited' });
        throw error;
      }
      return makeSnapshot();
    },
  });
  const event = makeEvent();
  await assert.rejects(h.reconciler.handle(event, new AbortController().signal, workloadLease));
  assert.deepEqual(h.errors, [{ code: 'rate_limited', eventType: 'stream.online' }]);
  assert.equal(h.receipts.has(event.eventSubMessageId), false);
  assert.equal(await h.reconciler.handle(event, new AbortController().signal, workloadLease), 'accepted');
  assert.equal(h.calls.save, 1);
  assert.equal(h.reconciler.getSnapshot().failures, 1);
  assert.equal(h.reconciler.getSnapshot().reconciled, 1);
});

test('does not let an error observer break retryable processing', async () => {
  const h = createHarness({
    fetchSnapshot: async () => {
      const error = new Error('temporary provider error');
      Object.assign(error, { code: 'upstream_unavailable' });
      throw error;
    },
    onError: () => { throw new Error('telemetry failure'); },
  });
  await assert.rejects(h.reconciler.handle(makeEvent(), new AbortController().signal, workloadLease));
  assert.equal(h.reconciler.getSnapshot().failures, 1);
  assert.equal(h.receipts.size, 0);
});

test('rejects a Helix response for another broadcaster and never persists it', async () => {
  const h = createHarness({
    fetchSnapshot: async () => makeSnapshot({ broadcasterId: 'wrong-broadcaster' }),
  });
  await assert.rejects(
    h.reconciler.handle(makeEvent(), new AbortController().signal, workloadLease),
    (error: unknown) => error instanceof Error && 'code' in error &&
      (error as { code: string }).code === 'invalid_response',
  );
  assert.equal(h.calls.save, 0);
  assert.equal(h.receipts.size, 0);
});

test('honors Runtime abort before and after the Helix request', async () => {
  const before = createHarness();
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    before.reconciler.handle(makeEvent(), preAborted.signal, workloadLease),
    (error: unknown) => error instanceof Error && 'code' in error &&
      (error as { code: string }).code === 'request_aborted',
  );
  assert.equal(before.calls.fetch, 0);

  const controller = new AbortController();
  const during = createHarness({
    fetchSnapshot: async (signal) => {
      signal?.throwIfAborted();
      controller.abort();
      return makeSnapshot();
    },
  });
  await assert.rejects(
    during.reconciler.handle(makeEvent(), controller.signal, workloadLease),
    (error: unknown) => error instanceof Error && 'code' in error &&
      (error as { code: string }).code === 'request_aborted',
  );
  assert.equal(during.calls.save, 0);
});

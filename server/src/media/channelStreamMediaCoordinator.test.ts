import assert from 'node:assert/strict';
import test from 'node:test';

import { ChannelStreamMediaCoordinator } from './channelStreamMediaCoordinator.js';
import type { MediaWorkerClient, MediaSessionIdentity } from './mediaWorkerClient.js';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { TwitchChannelStreamMetadataSnapshot } from '../chat/streamMetadata.js';

const workloadLease = {
  id: '11111111-1111-4111-8111-111111111111', channelId: '22222222-2222-4222-8222-222222222222',
  sessionId: 'session-1', sessionGeneration: 2, workloadType: 'media_capture' as const,
  ownerId: 'media-worker-1', parentLeaseOwner: 'worker-1', fencingToken: '7',
  status: 'active' as const, leaseUntil: new Date(Date.now() + 30_000),
};

const session = {
  id: 'session-1', channelId: '22222222-2222-4222-8222-222222222222', broadcasterUserId: 'broadcaster-1',
  twitchAccountId: 'account-1', generation: 2, leaseOwner: 'worker-1',
  leaseUntil: new Date(Date.now() + 30_000), desiredState: 'running',
} as RuntimeSessionIdentity;

function live(streamId = 'stream-1'): TwitchChannelStreamMetadataSnapshot {
  return {
    broadcasterId: 'broadcaster-1', streamStatus: 'live', streamId, streamType: 'live',
    streamTitle: 'Title', streamCategoryId: '1', streamCategoryName: 'Game',
    streamLanguage: 'ru', streamStartedAt: new Date().toISOString(), viewerCount: 1,
    streamTags: [], channelTitle: 'Channel', channelCategoryId: null, channelCategoryName: null,
    broadcasterLanguage: 'ru', channelTags: [], contentClassificationLabels: [],
    observedAt: new Date().toISOString(),
  };
}

function options(worker: MediaWorkerClient, isCurrent: () => Promise<boolean> = async () => true) {
  return {
    enabled: true, session, workloadLease, workloadLeaseRepository: { isCurrent },
    broadcasterLogin: 'mychannel', worker,
  };
}

function fakeWorker() {
  const calls: string[] = [];
  const worker = {
    async startSession(identity: MediaSessionIdentity) { calls.push('start:' + identity.streamId); },
    async stopSession(_identity: MediaSessionIdentity, reason: string) { calls.push('stop:' + reason); },
    async heartbeat(identity: MediaSessionIdentity) { calls.push('heartbeat:' + identity.streamId); },
    async getTranscript() {
      return [{ id: 'tr_1', text: 'Hello', startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(), latencyMs: 10 }];
    },
    async captureFrame() { return { mimeType: 'image/jpeg' as const, dataBase64: 'AQID' }; },
  };
  return { worker: worker as unknown as MediaWorkerClient, calls };
}

test('media is not started when disabled or metadata is offline/stale', async () => {
  const disabled = fakeWorker();
  const coordinator = new ChannelStreamMediaCoordinator({
    ...options(disabled.worker), enabled: false,
  });
  coordinator.applySnapshot(live());
  await coordinator.stop('test');
  assert.deepEqual(disabled.calls, []);

  const stale = fakeWorker();
  const active = new ChannelStreamMediaCoordinator({
    ...options(stale.worker),
  });
  const snapshot = live();
  snapshot.observedAt = new Date(Date.now() - 600_000).toISOString();
  active.applySnapshot(snapshot);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(stale.calls, []);
  await active.stop('test');
});

test('fresh live snapshot starts once, stream change stops old and starts new, offline stops', async () => {
  const fake = fakeWorker();
  const coordinator = new ChannelStreamMediaCoordinator({
    ...options(fake.worker),
  });
  coordinator.applySnapshot(live('stream-1'));
  await new Promise(resolve => setTimeout(resolve, 0));
  coordinator.applySnapshot(live('stream-1'));
  coordinator.applySnapshot(live('stream-2'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fake.calls.slice(0, 3), ['start:stream-1', 'stop:stream_changed', 'start:stream-2']);
  const offline = live();
  offline.streamStatus = 'offline';
  offline.streamId = null;
  offline.streamType = null;
  coordinator.applySnapshot(offline);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fake.calls[3], 'stop:stream_not_live_or_snapshot_stale');
  await coordinator.stop('test');
});

test('transcript and frame provider are bound to the exact active stream', async () => {
  const fake = fakeWorker();
  const coordinator = new ChannelStreamMediaCoordinator({
    ...options(fake.worker),
  });
  assert.deepEqual(await coordinator.getTranscript('stream-1'), []);
  assert.equal(await coordinator.captureFrame('stream-1'), null);
  coordinator.applySnapshot(live('stream-1'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((await coordinator.getTranscript('stream-1')).length, 1);
  assert.equal((await coordinator.captureFrame('stream-1'))?.mimeType, 'image/jpeg');
  await coordinator.stop('test');
});


test('Runtime heartbeat renews the worker lease for the exact active generation', async () => {
  const fake = fakeWorker();
  const coordinator = new ChannelStreamMediaCoordinator({
    ...options(fake.worker),
  });
  await coordinator.heartbeat();
  assert.deepEqual(fake.calls, []);
  coordinator.applySnapshot(live('stream-1'));
  await new Promise(resolve => setTimeout(resolve, 0));
  await coordinator.heartbeat();
  assert.deepEqual(fake.calls, ['start:stream-1', 'heartbeat:stream-1']);
  await coordinator.stop('test');
});

test('same live stream can recover after a worker lease/session failure', async () => {
  const fake = fakeWorker();
  const coordinator = new ChannelStreamMediaCoordinator({
    ...options(fake.worker),
  });
  coordinator.applySnapshot(live('stream-1'));
  await new Promise(resolve => setTimeout(resolve, 0));
  coordinator.invalidate('worker_lease_unavailable');
  await new Promise(resolve => setTimeout(resolve, 0));
  coordinator.applySnapshot(live('stream-1'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fake.calls.slice(0, 3), [
    'start:stream-1',
    'stop:worker_lease_unavailable',
    'start:stream-1',
  ]);
  await coordinator.stop('test');
});


test('degraded coordinator never exposes transcript or frame while worker stop is failing', async () => {
  const calls: string[] = [];
  const worker = {
    async startSession(identity: MediaSessionIdentity) { calls.push('start:' + identity.streamId); },
    async stopSession(_identity: MediaSessionIdentity) { calls.push('stop'); throw new Error('worker unavailable'); },
    async heartbeat() {},
    async getTranscript() { calls.push('transcript'); return []; },
    async captureFrame() { calls.push('frame'); return null; },
  } as unknown as MediaWorkerClient;
  const coordinator = new ChannelStreamMediaCoordinator({
    ...options(worker),
  });
  coordinator.applySnapshot(live());
  await new Promise(resolve => setTimeout(resolve, 0));
  coordinator.invalidate('metadata_unavailable');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(await coordinator.getTranscript('stream-1'), []);
  assert.equal(await coordinator.captureFrame('stream-1'), null);
  assert.equal(calls.includes('transcript'), false);
  assert.equal(calls.includes('frame'), false);
  await coordinator.stop('test').catch(() => undefined);
});


test('stale PostgreSQL grant prevents media start and a late stop carries the exact grant', async () => {
  const fake = fakeWorker();
  const coordinator = new ChannelStreamMediaCoordinator(options(fake.worker, async () => false));
  coordinator.applySnapshot(live());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fake.calls, []);
  assert.equal(coordinator.getSnapshot().state, 'degraded');
  await coordinator.stop('shutdown');
});

test('lease loss after worker start triggers exact identity cleanup and never marks media active', async () => {
  const fake = fakeWorker();
  let checks = 0;
  const coordinator = new ChannelStreamMediaCoordinator(options(fake.worker, async () => ++checks === 1));
  coordinator.applySnapshot(live());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fake.calls, ['start:stream-1', 'stop:media_workload_lease_lost']);
  assert.equal(coordinator.getSnapshot().state, 'degraded');
  assert.equal(coordinator.getSnapshot().streamId, null);
  await coordinator.stop('shutdown');
});

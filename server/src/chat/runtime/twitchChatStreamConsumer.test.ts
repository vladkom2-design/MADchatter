import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedTwitchChatMessage } from '../eventsub/chatMessage.js';
import {
  TwitchChatStreamConsumer,
  type RedisStreamCommandClient,
} from './twitchChatStreamConsumer.js';
import type { TwitchChatEventContext, TwitchChatEventPipeline } from './postgresTwitchChatEventPipeline.js';

const message: NormalizedTwitchChatMessage = {
  eventSubMessageId: 'eventsub-unit-1',
  messageId: 'chat-unit-1',
  broadcasterUserId: 'broadcaster-1',
  broadcasterUserLogin: 'streamer',
  broadcasterUserName: 'Streamer',
  chatterUserId: 'viewer-1',
  chatterUserLogin: 'viewer',
  chatterUserName: 'Viewer',
  text: 'Hello from a unit test',
  fragments: [],
  color: null,
  badges: [],
  messageType: 'text',
  timestamp: '2026-11-28T01:00:00.000Z',
  receivedAt: '2026-11-28T01:00:01.000Z',
  reply: null,
  isMe: false,
};
const context: TwitchChatEventContext = {
  sessionId: 'session-1',
  generation: 3,
  leaseOwner: 'worker-1',
  receivedAt: message.receivedAt,
  workloadLease: {
    grantId: '11111111-1111-4111-8111-111111111111',
    ownerId: 'eventsub-worker-1',
    fencingToken: '42',
  },
};

function streamEntry(id: string, value: unknown = message): [string, string[]] {
  return [id, [
    'eventsub_message_id', message.eventSubMessageId,
    'chat_message_id', message.messageId,
    'session_id', context.sessionId,
    'generation', String(context.generation),
    'lease_owner', context.leaseOwner,
    'workload_grant_id', context.workloadLease.grantId,
    'workload_owner_id', context.workloadLease.ownerId,
    'fencing_token', context.workloadLease.fencingToken,
    'received_at', context.receivedAt,
    'payload', JSON.stringify(value),
  ]];
}

function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) { resolve(); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('Timed out waiting for consumer state')); return; }
      setTimeout(poll, 5);
    };
    poll();
  });
}

class FakeRedis implements RedisStreamCommandClient {
  readonly commands: Array<{ command: string; args: Array<string | number> }> = [];
  entry: [string, string[]] | null = null;
  delivered = false;

  async call(command: string, ...args: Array<string | number>): Promise<unknown> {
    this.commands.push({ command, args });
    if (command === 'XGROUP') return 'OK';
    if (command === 'XAUTOCLAIM') return ['0-0', [], []];
    if (command === 'XREADGROUP') {
      if (this.entry && !this.delivered) {
        this.delivered = true;
        return [[String(args[args.length - 2]), [this.entry]]];
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return null;
    }
    if (command === 'XACK') return 1;
    if (command === 'EVAL') return 1;
    throw new Error('Unexpected Redis command: ' + command);
  }
}

function createConsumer(
  redis: FakeRedis,
  pipeline: TwitchChatEventPipeline,
): TwitchChatStreamConsumer {
  return new TwitchChatStreamConsumer(redis, pipeline, {
    streamKey: 'test:chat:stream',
    groupName: 'test:chat:group',
    consumerName: 'test-worker',
    blockMs: 100,
    claimMinIdleMs: 1_000,
    retryDelayMs: 100,
  });
}

test('acknowledges a Redis Stream entry only after the PostgreSQL pipeline resolves', async () => {
  const redis = new FakeRedis();
  redis.entry = streamEntry('100-0');
  let markAccepted!: () => void;
  let calls = 0;
  const pipeline: TwitchChatEventPipeline = {
    accept: async (actualMessage, actualContext) => {
      calls += 1;
      assert.deepEqual(actualMessage, message);
      assert.deepEqual(actualContext, context);
      await new Promise<void>((resolve) => { markAccepted = resolve; });
      return 'accepted';
    },
  };
  const consumer = createConsumer(redis, pipeline);
  await consumer.start();

  await waitFor(() => calls === 1);
  assert.equal(redis.commands.some(item => item.command === 'EVAL'), false);
  markAccepted();
  await waitFor(() => redis.commands.some(item => item.command === 'EVAL'));
  const ackEval = redis.commands.find(item => item.command === 'EVAL');
  assert.ok(String(ackEval?.args[0]).includes('XACK'));
  assert.ok(String(ackEval?.args[0]).includes('XDEL'));
  assert.equal(consumer.getSnapshot().processed, 1);
  assert.equal(consumer.getSnapshot().state, 'running');
  await consumer.stop();
});

test('leaves a failed pipeline entry pending and does not acknowledge it', async () => {
  const redis = new FakeRedis();
  redis.entry = streamEntry('101-0');
  const pipeline: TwitchChatEventPipeline = {
    async accept() { throw new Error('database temporarily unavailable'); },
  };
  const consumer = createConsumer(redis, pipeline);
  await consumer.start();
  await waitFor(() => consumer.getSnapshot().failures === 1);
  assert.equal(redis.commands.some(item => item.command === 'EVAL'), false);
  await consumer.stop();
});

test('moves a malformed stream envelope to the dead-letter stream before acknowledging it', async () => {
  const redis = new FakeRedis();
  redis.entry = streamEntry('102-0', { malformed: true });
  const pipeline: TwitchChatEventPipeline = {
    async accept() { throw new Error('must not dispatch malformed payload'); },
  };
  const consumer = createConsumer(redis, pipeline);
  await consumer.start();
  await waitFor(() => redis.commands.some(item => item.command === 'EVAL'));
  assert.equal(consumer.getSnapshot().deadLettered, 1);
  const deadLetterEval = redis.commands.find(item => item.command === 'EVAL');
  assert.ok(String(deadLetterEval?.args[0]).includes('XACK'));
  await consumer.stop();
});


test('dead-letters a Redis envelope whose immutable receive timestamp differs from its payload', async () => {
  const redis = new FakeRedis();
  const entry = streamEntry('103-0');
  const receivedAtIndex = entry[1].indexOf('received_at') + 1;
  entry[1][receivedAtIndex] = '2026-11-28T01:00:02.000Z';
  redis.entry = entry;
  let pipelineCalled = false;
  const pipeline: TwitchChatEventPipeline = {
    async accept() {
      pipelineCalled = true;
      return 'accepted';
    },
  };
  const consumer = createConsumer(redis, pipeline);
  await consumer.start();
  await waitFor(() => consumer.getSnapshot().deadLettered === 1);
  assert.equal(pipelineCalled, false);
  assert.equal(consumer.getSnapshot().processed, 0);
  await consumer.stop();
});

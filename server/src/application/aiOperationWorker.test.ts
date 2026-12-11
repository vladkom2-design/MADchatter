import assert from 'node:assert/strict';
import test from 'node:test';
import { AIOperationWorker, type AIOperationExecutor } from './aiOperationWorker.js';
import type {
  AIOperationClaim,
  AIOperationCompletion,
  AIOperationRecoverySummary,
  AIOperationRuntimeRepository,
  AIOperationRuntimeSession,
} from './aiOperationRuntimeRepository.js';

const session: AIOperationRuntimeSession = {
  id: '11111111-1111-4111-8111-111111111111',
  channelId: '22222222-2222-4222-8222-222222222222',
  generation: 1,
  leaseOwner: 'runtime-test',
};
const claim: AIOperationClaim = {
  id: '33333333-3333-4333-8333-333333333333',
  ownerId: '44444444-4444-4444-8444-444444444444',
  channelId: session.channelId,
  channelSessionId: session.id,
  sessionGeneration: 1,
  operationType: 'forge.generate',
  input: { instruction: 'Write a short response', contextMode: 'recent_chat', candidateCount: 1 },
  claimToken: '55555555-5555-4555-8555-555555555555',
  workerId: 'worker-test',
  leaseEpoch: 1,
  leaseUntil: new Date(Date.now() + 30_000),
  attemptCount: 0,
  providerCallStartedAt: null,
  runtimeSession: session,
};
const completion: AIOperationCompletion = {
  result: { candidates: [{ text: 'Hello chat!' }] },
  providerName: 'openai',
  modelName: 'test-model',
  usage: { inputTokens: 10, outputTokens: 5 },
};

class FakeRepository implements AIOperationRuntimeRepository {
  claimCalls = 0;
  recoverCalls = 0;
  beginCalls = 0;
  completeCalls = 0;
  failCodes: string[] = [];
  releaseCalls = 0;
  completeResult = true;

  async recoverExpiredClaims(): Promise<AIOperationRecoverySummary> {
    this.recoverCalls += 1;
    return { staleFailed: 0, staleIndeterminate: 0, expiredRequeued: 0, expiredCancelled: 0, expiredIndeterminate: 0 };
  }
  async claimNext(): Promise<AIOperationClaim | null> {
    this.claimCalls += 1;
    return { ...claim };
  }
  async renewClaim(value: AIOperationClaim): Promise<AIOperationClaim | null> {
    return value;
  }
  async beginProviderCall(): Promise<boolean> {
    this.beginCalls += 1;
    return true;
  }
  async completeClaim(): Promise<boolean> {
    this.completeCalls += 1;
    return this.completeResult;
  }
  async failClaim(_claim: AIOperationClaim, code: string): Promise<boolean> {
    this.failCodes.push(code);
    return true;
  }
  async releaseClaim(): Promise<boolean> {
    this.releaseCalls += 1;
    return true;
  }
}

function createWorker(repository: FakeRepository, executor: AIOperationExecutor): AIOperationWorker {
  return new AIOperationWorker({ repository, executor, workerId: 'worker-test', leaseMs: 9_000 });
}

test('worker refuses success when executor did not cross the provider-call marker', async () => {
  const repository = new FakeRepository();
  const worker = createWorker(repository, { execute: async () => completion });

  assert.equal(await worker.runOnce(session), true);
  assert.equal(repository.beginCalls, 0);
  assert.equal(repository.completeCalls, 0);
  assert.deepEqual(repository.failCodes, ['provider_handoff_not_started']);
});

test('worker crosses the durable provider marker before accepting a completion', async () => {
  const repository = new FakeRepository();
  const worker = createWorker(repository, {
    execute: async ({ beginProviderCall }) => {
      assert.equal(await beginProviderCall(), true);
      return completion;
    },
  });

  assert.equal(await worker.runOnce(session), true);
  assert.equal(repository.beginCalls, 1);
  assert.equal(repository.completeCalls, 1);
  assert.deepEqual(repository.failCodes, []);
});

test('worker shutdown cooperatively releases a claim before provider handoff', async () => {
  const repository = new FakeRepository();
  let signalStarted: (() => void) | undefined;
  const executing = new Promise<void>((resolve) => { signalStarted = resolve; });
  const worker = createWorker(repository, {
    execute: async ({ signal }) => {
      signalStarted?.();
      await new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('aborted'));
          return;
        }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return completion;
    },
  });

  const task = worker.runOnce(session);
  await executing;
  await worker.shutdown();
  await task;
  assert.equal(repository.releaseCalls, 1);
  assert.equal(repository.completeCalls, 0);
  assert.deepEqual(repository.failCodes, []);
});

test('worker records an uncertain outcome after executor failure beyond provider handoff', async () => {
  const repository = new FakeRepository();
  const worker = createWorker(repository, {
    execute: async ({ beginProviderCall }) => {
      assert.equal(await beginProviderCall(), true);
      throw new Error('private provider details must not escape');
    },
  });

  assert.equal(await worker.runOnce(session), true);
  assert.deepEqual(repository.failCodes, ['worker_execution_failed']);
  assert.equal(repository.completeCalls, 0);
});

test('worker dispatch is single-flight and does not overlap claims', async () => {
  const repository = new FakeRepository();
  let resolveExecution: (() => void) | undefined;
  let signalStarted: (() => void) | undefined;
  const executing = new Promise<void>((resolve) => { signalStarted = resolve; });
  const worker = createWorker(repository, {
    execute: async ({ beginProviderCall }) => {
      assert.equal(await beginProviderCall(), true);
      signalStarted?.();
      await new Promise<void>((resolve) => { resolveExecution = resolve; });
      return completion;
    },
  });

  const first = worker.runOnce(session);
  await executing;
  const second = worker.runOnce(session);
  assert.strictEqual(second, first);
  assert.equal(repository.claimCalls, 1);
  resolveExecution?.();
  await Promise.all([first, second]);
  assert.equal(repository.claimCalls, 1);
  assert.equal(repository.completeCalls, 1);
});


test('worker does not claim queued operations while executor preflight is closed', async () => {
  const repository = new FakeRepository();
  const worker = new AIOperationWorker({
    repository,
    executor: { canExecute: async () => false, execute: async () => completion },
    workerId: 'worker-test',
    leaseMs: 9_000,
  });
  assert.equal(await worker.runOnce(session), false);
  assert.equal(repository.recoverCalls, 1);
  assert.equal(repository.claimCalls, 0);
  assert.equal(repository.beginCalls, 0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import {
  RuntimeWorkloadLeaseRepository,
  RuntimeWorkloadLeaseRepositoryError,
  type ClaimRuntimeWorkloadLeaseInput,
  type RuntimeWorkloadLease,
} from './workloadLeaseRepository.js';

const session = {
  id: '39a13c6a-9c21-4c0c-86e7-9e4f6b5ecbc8',
  channelId: '79bc32ec-b90b-413f-ae18-9a7f954b9f1c',
  generation: 1,
  leaseOwner: 'runtime-owner-a',
};

const validInput: ClaimRuntimeWorkloadLeaseInput = {
  session,
  workloadType: 'eventsub_ingress',
  ownerId: 'eventsub-worker-a',
};

function expectRepositoryError(
  error: unknown,
  code: RuntimeWorkloadLeaseRepositoryError['code'],
): void {
  assert.ok(error instanceof RuntimeWorkloadLeaseRepositoryError);
  assert.equal(error.code, code);
}

test('Runtime workload lease rejects invalid workload names and child lease TTLs before database access', async () => {
  const repository = new RuntimeWorkloadLeaseRepository({} as unknown as Pool);

  await assert.rejects(
    repository.claim({ ...validInput, workloadType: 'application_global' as 'eventsub_ingress' }),
    (error: unknown) => {
      expectRepositoryError(error, 'invalid_argument');
      return true;
    },
  );

  await assert.rejects(
    repository.claim({ ...validInput, leaseTtlMs: 999 }),
    (error: unknown) => {
      expectRepositoryError(error, 'invalid_argument');
      return true;
    },
  );

  await assert.rejects(
    repository.claim({ ...validInput, leaseTtlMs: 120_001 }),
    (error: unknown) => {
      expectRepositoryError(error, 'invalid_argument');
      return true;
    },
  );
});

test('Runtime workload lease rejects malformed parent session identity', async () => {
  const repository = new RuntimeWorkloadLeaseRepository({} as unknown as Pool);

  await assert.rejects(
    repository.claim({
      ...validInput,
      session: { ...session, generation: 0 },
    }),
    (error: unknown) => {
      expectRepositoryError(error, 'invalid_argument');
      return true;
    },
  );
});

test('Runtime workload lease validates fencing token format and signed BIGINT range', async () => {
  const repository = new RuntimeWorkloadLeaseRepository({} as unknown as Pool);
  const baseLease: RuntimeWorkloadLease = {
    id: '2bece0e7-fb5c-481b-8660-1ea7ff1ca4ea',
    channelId: session.channelId,
    sessionId: session.id,
    sessionGeneration: 1,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-worker-a',
    parentLeaseOwner: session.leaseOwner,
    fencingToken: '1',
    status: 'active',
    leaseUntil: new Date(Date.now() + 10_000),
  };

  await assert.rejects(
    repository.isCurrent({ ...baseLease, fencingToken: '0' }),
    (error: unknown) => {
      expectRepositoryError(error, 'invalid_argument');
      return true;
    },
  );

  await assert.rejects(
    repository.isCurrent({ ...baseLease, fencingToken: '9223372036854775808' }),
    (error: unknown) => {
      expectRepositoryError(error, 'invalid_argument');
      return true;
    },
  );
});

test('Runtime workload lease fails closed and normalizes PostgreSQL connection failures', async () => {
  const offlinePool = {
    connect: async () => {
      throw new Error('connection refused');
    },
    query: async () => {
      throw new Error('connection refused');
    },
  } as unknown as Pool;
  const repository = new RuntimeWorkloadLeaseRepository(offlinePool);

  await assert.rejects(
    repository.claim(validInput),
    (error: unknown) => {
      expectRepositoryError(error, 'database_unavailable');
      return true;
    },
  );

  const lease: RuntimeWorkloadLease = {
    id: '2bece0e7-fb5c-481b-8660-1ea7ff1ca4ea',
    channelId: session.channelId,
    sessionId: session.id,
    sessionGeneration: 1,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-worker-a',
    parentLeaseOwner: session.leaseOwner,
    fencingToken: '1',
    status: 'active',
    leaseUntil: new Date(Date.now() + 10_000),
  };
  await assert.rejects(
    repository.isCurrent(lease),
    (error: unknown) => {
      expectRepositoryError(error, 'database_unavailable');
      return true;
    },
  );
});

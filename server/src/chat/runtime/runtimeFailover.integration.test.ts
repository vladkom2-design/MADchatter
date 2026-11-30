import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';

import { env } from '../../config/env.js';
import { closeDatabase, pool } from '../../db/client.js';
import {
  RuntimeSessionRepository,
  RuntimeSessionRepositoryError,
  type RuntimeSessionIdentity,
} from './runtimeSessionRepository.js';
import {
  RuntimeWorkloadLeaseRepository,
  RuntimeWorkloadLeaseRepositoryError,
  type RuntimeWorkloadLease,
} from './workloadLeaseRepository.js';

const { Pool } = pg;
const suffix = randomUUID().replaceAll('-', '');
const botUserId = 'failover-bot-' + suffix;
const broadcasterUserId = 'failover-channel-' + suffix;
const channelLogin = 'failover_' + suffix.slice(0, 16);
const sessions = new RuntimeSessionRepository(pool);
const workloads = new RuntimeWorkloadLeaseRepository(pool);

let ownerId: string | null = null;
let twitchAccountId: string | null = null;
let channelId: string | null = null;
const sessionIds: string[] = [];
const children: ChildProcess[] = [];

interface ChildRuntimeSession extends Omit<RuntimeSessionIdentity, 'leaseUntil'> {
  leaseUntil: string;
}

interface ChildWorkloadLease extends Omit<RuntimeWorkloadLease, 'leaseUntil'> {
  leaseUntil: string;
}

function startChild(source: string, variables: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...process.env, ...variables },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

function readJsonLine<T>(child: ChildProcess): Promise<T> {
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdout || !stderr) throw new Error('Worker process stdio pipes were not created');
  return new Promise<T>((resolve, reject) => {
    let output = '';
    let errorOutput = '';
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Worker process did not return its claim result in time: ' + errorOutput));
    }, 15_000);
    const onData = (chunk: Buffer | string) => {
      output += String(chunk);
      const newline = output.indexOf('\n');
      if (newline < 0) return;
      cleanup();
      try {
        resolve(JSON.parse(output.slice(0, newline)) as T);
      } catch {
        reject(new Error('Worker process returned invalid JSON: ' + output.slice(0, newline)));
      }
    };
    const onErrorData = (chunk: Buffer | string) => { errorOutput += String(chunk); };
    const onError = (error: Error) => {
      cleanup();
      reject(new Error('Worker process failed: ' + error.message + ' ' + errorOutput));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error('Worker exited before returning a claim result (' + code + '/' + signal + '): ' + errorOutput));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      stdout.removeListener('data', onData);
      stderr.removeListener('data', onErrorData);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    stdout.on('data', onData);
    stderr.on('data', onErrorData);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

function sessionWorkerSource(): string {
  const dbUrl = new URL('../../db/client.js', import.meta.url).href;
  const repositoryUrl = new URL('./runtimeSessionRepository.js', import.meta.url).href;
  return `
    const [{ pool, closeDatabase }, { RuntimeSessionRepository }] = await Promise.all([
      import(${JSON.stringify(dbUrl)}),
      import(${JSON.stringify(repositoryUrl)})
    ]);
    const input = JSON.parse(process.env.MC_FAILOVER_INPUT);
    const result = await new RuntimeSessionRepository(pool).claim(input);
    process.stdout.write(JSON.stringify(result) + '\\n');
    if (result && process.env.MC_FAILOVER_HOLD === '1') {
      setInterval(() => {}, 1000);
    } else {
      await closeDatabase();
    }
  `;
}

function workloadWorkerSource(): string {
  const dbUrl = new URL('../../db/client.js', import.meta.url).href;
  const repositoryUrl = new URL('./workloadLeaseRepository.js', import.meta.url).href;
  return `
    const [{ pool, closeDatabase }, { RuntimeWorkloadLeaseRepository }] = await Promise.all([
      import(${JSON.stringify(dbUrl)}),
      import(${JSON.stringify(repositoryUrl)})
    ]);
    const input = JSON.parse(process.env.MC_FAILOVER_INPUT);
    const result = await new RuntimeWorkloadLeaseRepository(pool).claim(input);
    process.stdout.write(JSON.stringify(result) + '\\n');
    if (result && process.env.MC_FAILOVER_HOLD === '1') {
      setInterval(() => {}, 1000);
    } else {
      await closeDatabase();
    }
  `;
}

function hydrateSession(value: ChildRuntimeSession): RuntimeSessionIdentity {
  return { ...value, leaseUntil: new Date(value.leaseUntil) };
}

function hydrateLease(value: ChildWorkloadLease): RuntimeWorkloadLease {
  return { ...value, leaseUntil: new Date(value.leaseUntil) };
}

after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await Promise.all(children.map(waitForExit));
  if (channelId) {
    await pool.query('DELETE FROM runtime_workload_lease_grants WHERE channel_id = $1', [channelId]).catch(() => undefined);
    await pool.query('DELETE FROM runtime_workload_lease_counters WHERE channel_id = $1', [channelId]).catch(() => undefined);
    await pool.query('DELETE FROM channel_sessions WHERE channel_id = $1', [channelId]).catch(() => undefined);
    await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  }
  if (sessionIds.length) {
    await pool.query('DELETE FROM channel_sessions WHERE id = ANY($1::uuid[])', [sessionIds]).catch(() => undefined);
  }
  if (twitchAccountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [twitchAccountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('separate Runtime processes fail over through parent and child lease expiry without accepting stale owners', async () => {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) " +
      "VALUES ($1, $2, $3, 'owner', 'active') RETURNING id",
    [botUserId, 'failover_owner_' + suffix.slice(0, 10), 'Failover Integration Owner'],
  );
  ownerId = owner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts (" +
      "owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, " +
      "refresh_token_ciphertext, encryption_key_version, auth_status" +
      ") VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'], $5, $6, 'failover-v1', 'active') " +
      "RETURNING id",
    [
      ownerId,
      botUserId,
      'failover_bot_' + suffix.slice(0, 10),
      'Failover Integration Bot',
      Buffer.from('encrypted-access'),
      Buffer.from('encrypted-refresh'),
    ],
  );
  twitchAccountId = account.rows[0]!.id;

  const commonSessionInput = {
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    channelLogin,
    channelDisplayName: 'Failover Integration Channel',
    leaseTtlMs: 60_000,
  };
  const runtimeA = startChild(sessionWorkerSource(), {
    MC_FAILOVER_INPUT: JSON.stringify({ ...commonSessionInput, workerId: 'runtime-process-a-' + suffix }),
    MC_FAILOVER_HOLD: '1',
  });
  const runtimeB = startChild(sessionWorkerSource(), {
    MC_FAILOVER_INPUT: JSON.stringify({ ...commonSessionInput, workerId: 'runtime-process-b-' + suffix }),
    MC_FAILOVER_HOLD: '1',
  });

  const [runtimeResultA, runtimeResultB] = await Promise.all([
    readJsonLine<ChildRuntimeSession | null>(runtimeA),
    readJsonLine<ChildRuntimeSession | null>(runtimeB),
  ]);
  const runtimeWinners = [runtimeResultA, runtimeResultB].filter((value): value is ChildRuntimeSession => value !== null);
  assert.equal(runtimeWinners.length, 1, 'two OS processes must not own the same parent Runtime session');
  const staleSession = hydrateSession(runtimeWinners[0]!);
  sessionIds.push(staleSession.id);
  channelId = staleSession.channelId;
  const owningRuntime = runtimeResultA ? runtimeA : runtimeB;
  const losingRuntime = runtimeResultA ? runtimeB : runtimeA;
  await waitForExit(losingRuntime);

  // SIGKILL models a host/process crash: no graceful release is allowed to help the replacement.
  owningRuntime.kill('SIGKILL');
  await waitForExit(owningRuntime);
  await pool.query(
    'UPDATE channel_sessions SET lease_until = CLOCK_TIMESTAMP() - INTERVAL \'1 second\' WHERE id = $1',
    [staleSession.id],
  );

  const replacementSession = await sessions.claim({
    ...commonSessionInput,
    workerId: 'runtime-process-c-' + suffix,
  });
  assert.ok(replacementSession);
  sessionIds.push(replacementSession.id);
  assert.equal(replacementSession.generation, staleSession.generation + 1);
  assert.equal(await sessions.heartbeat(staleSession, 30_000), false, 'crashed Runtime identity cannot heartbeat after takeover');
  assert.equal(await sessions.setStatus(staleSession, 'running', 'connected'), false, 'stale Runtime cannot publish fresh status');

  const commonWorkloadInput = {
    session: replacementSession,
    workloadType: 'media_capture' as const,
    leaseTtlMs: 30_000,
  };
  const mediaA = startChild(workloadWorkerSource(), {
    MC_FAILOVER_INPUT: JSON.stringify({ ...commonWorkloadInput, ownerId: 'media-process-a-' + suffix }),
    MC_FAILOVER_HOLD: '1',
  });
  const mediaB = startChild(workloadWorkerSource(), {
    MC_FAILOVER_INPUT: JSON.stringify({ ...commonWorkloadInput, ownerId: 'media-process-b-' + suffix }),
    MC_FAILOVER_HOLD: '1',
  });
  const [mediaResultA, mediaResultB] = await Promise.all([
    readJsonLine<ChildWorkloadLease | null>(mediaA),
    readJsonLine<ChildWorkloadLease | null>(mediaB),
  ]);
  const mediaWinners = [mediaResultA, mediaResultB].filter((value): value is ChildWorkloadLease => value !== null);
  assert.equal(mediaWinners.length, 1, 'separate worker processes must contend on one durable media lease');
  const staleMediaLease = hydrateLease(mediaWinners[0]!);
  const owningMediaWorker = mediaResultA ? mediaA : mediaB;
  const losingMediaWorker = mediaResultA ? mediaB : mediaA;
  await waitForExit(losingMediaWorker);

  owningMediaWorker.kill('SIGKILL');
  await waitForExit(owningMediaWorker);
  await pool.query(
    'UPDATE runtime_workload_lease_grants SET lease_until = CLOCK_TIMESTAMP() - INTERVAL \'1 second\' WHERE id = $1',
    [staleMediaLease.id],
  );

  const replacementWorker = startChild(workloadWorkerSource(), {
    MC_FAILOVER_INPUT: JSON.stringify({
      ...commonWorkloadInput,
      ownerId: 'media-process-c-' + suffix,
    }),
    MC_FAILOVER_HOLD: '0',
  });
  const replacementResult = await readJsonLine<ChildWorkloadLease | null>(replacementWorker);
  assert.ok(replacementResult);
  const replacementLease = hydrateLease(replacementResult);
  assert.equal(replacementLease.fencingToken, (BigInt(staleMediaLease.fencingToken) + 1n).toString());
  assert.equal(await workloads.isCurrent(replacementLease), true);
  assert.equal(await workloads.renew(staleMediaLease), null, 'old process grant cannot be renewed after expiry and takeover');
  assert.equal(await workloads.release(staleMediaLease), false, 'old process grant cannot release the replacement');
  assert.equal(await workloads.validateWorkerOperation(staleMediaLease, 'frame'), false, 'old process cannot commit a late frame');

  const unavailableUrl = new URL(env.DATABASE_URL);
  unavailableUrl.port = '1';
  const unavailablePool = new Pool({
    connectionString: unavailableUrl.toString(),
    connectionTimeoutMillis: 500,
    max: 1,
  });
  try {
    const unavailableSessions = new RuntimeSessionRepository(unavailablePool);
    const unavailableWorkloads = new RuntimeWorkloadLeaseRepository(unavailablePool);
    await assert.rejects(
      unavailableSessions.heartbeat(replacementSession, 30_000),
      (error: unknown) =>
        error instanceof RuntimeSessionRepositoryError && error.code === 'database_unavailable',
      'a Runtime process must not renew its cached parent lease while PostgreSQL is unreachable',
    );
    await assert.rejects(
      unavailableWorkloads.renew(replacementLease),
      (error: unknown) =>
        error instanceof RuntimeWorkloadLeaseRepositoryError && error.code === 'database_unavailable',
      'a child worker must not renew its cached grant while PostgreSQL is unreachable',
    );
    await assert.rejects(
      unavailableWorkloads.claim({
        session: replacementSession,
        workloadType: 'stream_metadata',
        ownerId: 'partitioned-worker-' + suffix,
      }),
      (error: unknown) =>
        error instanceof RuntimeWorkloadLeaseRepositoryError && error.code === 'database_unavailable',
      'PostgreSQL connection loss must fail closed instead of granting cached ownership',
    );
  } finally {
    await unavailablePool.end();
  }
});

import type { Pool } from 'pg';

export interface OutboxDispatchEvent {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  createdAt: string;
  attemptCount: number;
}
export interface OutboxDispatcherConfig {
  consumerName: string; workerId: string; eventTypes: string[]; aggregateId?: string;
  maxEventAgeMs?: number; batchSize?: number; leaseMs?: number; maxAttempts?: number;
  retryBaseMs?: number; retryMaxMs?: number;
}
export interface OutboxDispatchContext {
  signal: AbortSignal; idempotencyKey: string; attemptCount: number; workerId: string;
  claimToken: string; leaseEpoch: string;
}
export type OutboxDispatchHandler = (event: OutboxDispatchEvent, context: OutboxDispatchContext) => Promise<void> | void;
export interface OutboxDispatchBatchResult {
  claimed: number; delivered: number; retried: number; deadLettered: number; leaseLost: number; released: number;
}
interface ClaimedOutboxRow {
  id: string; aggregate_type: string; aggregate_id: string; event_type: string; payload: unknown;
  created_at: Date | string; attempt_count: number | string; claim_token: string; lease_epoch: string | number;
}
interface ClaimedOutboxItem { event: OutboxDispatchEvent; claimToken: string; leaseEpoch: string; }
interface DeliveryUpdateRow { status: 'pending' | 'dead_letter'; }
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 60_000;

export function calculateOutboxRetryDelayMs(attemptCount: number, baseMs = DEFAULT_RETRY_BASE_MS, maxMs = DEFAULT_RETRY_MAX_MS): number {
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 1 ||
      !Number.isSafeInteger(baseMs) || baseMs < 1 ||
      !Number.isSafeInteger(maxMs) || maxMs < baseMs) throw new Error('Invalid outbox retry configuration');
  return Math.min(baseMs * (2 ** Math.min(attemptCount - 1, 30)), maxMs);
}
export function toOutboxErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) return 'handler_failed';
  const code = (error as { code: unknown }).code;
  return typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code) ? code : 'handler_failed';
}
function isAbortError(error: unknown): boolean { return error instanceof Error && error.name === 'AbortError'; }
function toEvent(row: ClaimedOutboxRow): OutboxDispatchEvent {
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString();
  return {
    id: row.id, aggregateType: row.aggregate_type, aggregateId: row.aggregate_id, eventType: row.event_type,
    payload: row.payload, createdAt, attemptCount: Number(row.attempt_count),
  };
}
function toClaimedItem(row: ClaimedOutboxRow): ClaimedOutboxItem {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.claim_token)) {
    throw new Error('Outbox claim returned an invalid token');
  }
  const leaseEpoch = String(row.lease_epoch);
  if (!/^[1-9][0-9]*$/.test(leaseEpoch)) throw new Error('Outbox claim returned an invalid lease epoch');
  return { event: toEvent(row), claimToken: row.claim_token, leaseEpoch };
}

/**
 * Consumer-specific at-least-once delivery. Each claim gets a fresh UUID and a
 * monotonic per-delivery epoch. Every terminal mutation is fenced by that
 * exact attempt, process owner, and still-live PostgreSQL lease.
 */
export class PostgresOutboxDispatcher {
  private readonly config: Required<Omit<OutboxDispatcherConfig, 'aggregateId' | 'maxEventAgeMs'>> & { aggregateId: string | null; maxEventAgeMs: number | null };
  constructor(private readonly pool: Pool, config: OutboxDispatcherConfig) {
    const normalized = {
      consumerName: config.consumerName, workerId: config.workerId, eventTypes: [...new Set(config.eventTypes)],
      aggregateId: config.aggregateId ?? null, maxEventAgeMs: config.maxEventAgeMs ?? null,
      batchSize: config.batchSize ?? DEFAULT_BATCH_SIZE, leaseMs: config.leaseMs ?? DEFAULT_LEASE_MS,
      maxAttempts: config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, retryBaseMs: config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      retryMaxMs: config.retryMaxMs ?? DEFAULT_RETRY_MAX_MS,
    };
    if (!normalized.consumerName.trim() || normalized.consumerName.length > 120 ||
        !normalized.workerId.trim() || normalized.workerId.length > 160 ||
        normalized.eventTypes.length < 1 || normalized.eventTypes.some((type) => !type.trim() || type.length > 160) ||
        (normalized.aggregateId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(normalized.aggregateId)) ||
        (normalized.maxEventAgeMs !== null && (!Number.isSafeInteger(normalized.maxEventAgeMs) || normalized.maxEventAgeMs < 1_000 || normalized.maxEventAgeMs > 24 * 60 * 60 * 1_000)) ||
        !Number.isSafeInteger(normalized.batchSize) || normalized.batchSize < 1 || normalized.batchSize > 100 ||
        !Number.isSafeInteger(normalized.leaseMs) || normalized.leaseMs < 100 || normalized.leaseMs > 300_000 ||
        !Number.isSafeInteger(normalized.maxAttempts) || normalized.maxAttempts < 1 || normalized.maxAttempts > 100 ||
        !Number.isSafeInteger(normalized.retryBaseMs) || normalized.retryBaseMs < 1 ||
        !Number.isSafeInteger(normalized.retryMaxMs) || normalized.retryMaxMs < normalized.retryBaseMs) {
      throw new Error('Invalid PostgreSQL outbox dispatcher configuration');
    }
    this.config = normalized;
  }

  async dispatchBatch(handler: OutboxDispatchHandler, signal: AbortSignal = new AbortController().signal): Promise<OutboxDispatchBatchResult> {
    const claims = await this.claimBatch();
    const result: OutboxDispatchBatchResult = { claimed: claims.length, delivered: 0, retried: 0, deadLettered: 0, leaseLost: 0, released: 0 };
    for (const claim of claims) {
      const { event } = claim;
      const attempt = { workerId: this.config.workerId, claimToken: claim.claimToken, leaseEpoch: claim.leaseEpoch };
      if (signal.aborted) {
        if (await this.release(event.id, attempt)) result.released += 1; else result.leaseLost += 1;
        continue;
      }

      // A batch may wait behind earlier handlers. Revalidate/extend this
      // particular claim immediately before invoking its handler.
      if (!(await this.renewClaim(event.id, attempt))) {
        result.leaseLost += 1;
        continue;
      }

      const handlerController = new AbortController();
      const abortFromCaller = () => handlerController.abort(signal.reason);
      if (signal.aborted) abortFromCaller();
      else signal.addEventListener('abort', abortFromCaller, { once: true });
      const stopRenewal = this.startLeaseRenewal(event.id, attempt, handlerController);
      let handlerFailed = false;
      let handlerError: unknown;
      try {
        await handler(event, {
          signal: handlerController.signal,
          idempotencyKey: event.id,
          attemptCount: event.attemptCount,
          ...attempt,
        });
      } catch (error) {
        handlerFailed = true;
        handlerError = error;
      }

      await stopRenewal();
      signal.removeEventListener('abort', abortFromCaller);

      if (handlerController.signal.aborted || (handlerFailed && isAbortError(handlerError))) {
        if (await this.release(event.id, attempt)) result.released += 1; else result.leaseLost += 1;
        continue;
      }
      if (handlerFailed) {
        const status = await this.scheduleRetry(event.id, event.attemptCount, toOutboxErrorCode(handlerError), attempt);
        if (status === 'pending') result.retried += 1;
        else if (status === 'dead_letter') result.deadLettered += 1;
        else result.leaseLost += 1;
        continue;
      }
      if (await this.acknowledge(event.id, attempt)) result.delivered += 1;
      else result.leaseLost += 1;
    }
    return result;
  }

  private async renewClaim(
    eventId: string,
    attempt: { workerId: string; claimToken: string; leaseEpoch: string },
  ): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE outbox_consumer_deliveries SET lease_until = clock_timestamp() + ($6::bigint * INTERVAL '1 millisecond'), updated_at = clock_timestamp() " +
      "WHERE consumer_name = $1 AND outbox_event_id = $2 AND status = 'processing' AND lease_owner = $3 AND claim_token = $4 " +
      "AND lease_epoch = $5::bigint AND lease_until > clock_timestamp()",
      [this.config.consumerName, eventId, attempt.workerId, attempt.claimToken, attempt.leaseEpoch, this.config.leaseMs],
    );
    return result.rowCount === 1;
  }

  private startLeaseRenewal(
    eventId: string,
    attempt: { workerId: string; claimToken: string; leaseEpoch: string },
    controller: AbortController,
  ): () => Promise<void> {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<void> | null = null;
    const schedule = (): void => {
      if (stopped || controller.signal.aborted) return;
      timer = setTimeout(() => {
        timer = null;
        inFlight = this.renewClaim(eventId, attempt)
          .then((current) => {
            if (!current) controller.abort(new Error('outbox_claim_lost'));
          })
          .catch((error: unknown) => controller.abort(error))
          .finally(() => {
            inFlight = null;
            schedule();
          });
      }, Math.max(25, Math.floor(this.config.leaseMs / 3)));
    };
    schedule();
    return async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await inFlight;
    };
  }

  private async claimBatch(): Promise<ClaimedOutboxItem[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<ClaimedOutboxRow>(
        [
          'WITH candidates AS (',
          '  SELECT event.id FROM outbox_events AS event',
          '    LEFT JOIN outbox_consumer_deliveries AS delivery ON delivery.consumer_name = $1 AND delivery.outbox_event_id = event.id',
          '   WHERE event.event_type = ANY($2::text[])',
          '     AND ($6::uuid IS NULL OR event.aggregate_id = $6::uuid)',
          "     AND ($7::bigint IS NULL OR event.created_at >= clock_timestamp() - ($7::bigint * INTERVAL '1 millisecond'))",
          '     AND (delivery.outbox_event_id IS NULL OR',
          "       (delivery.status = 'pending' AND delivery.available_at <= clock_timestamp()) OR",
          "       (delivery.status = 'processing' AND delivery.lease_until <= clock_timestamp()))",
          '   ORDER BY event.created_at ASC, event.id ASC LIMIT $3 FOR UPDATE OF event SKIP LOCKED',
          '), claimed AS (',
          '  INSERT INTO outbox_consumer_deliveries (consumer_name, outbox_event_id, status, attempt_count, lease_owner, lease_until, claim_token, lease_epoch)',
          "  SELECT $1, candidates.id, 'processing', 1, $4, clock_timestamp() + ($5::bigint * INTERVAL '1 millisecond'), gen_random_uuid(), 1 FROM candidates",
          '  ON CONFLICT (consumer_name, outbox_event_id) DO UPDATE SET',
          "    status = 'processing', attempt_count = outbox_consumer_deliveries.attempt_count + 1,",
          '    lease_owner = EXCLUDED.lease_owner, lease_until = EXCLUDED.lease_until,',
          '    claim_token = gen_random_uuid(), lease_epoch = outbox_consumer_deliveries.lease_epoch + 1,',
          '    available_at = clock_timestamp(), last_error_code = NULL, updated_at = clock_timestamp()',
          '  WHERE (outbox_consumer_deliveries.status = \'pending\' AND outbox_consumer_deliveries.available_at <= clock_timestamp())',
          "     OR (outbox_consumer_deliveries.status = 'processing' AND outbox_consumer_deliveries.lease_until <= clock_timestamp())",
          '  RETURNING outbox_event_id, attempt_count, claim_token, lease_epoch::text AS lease_epoch',
          ')',
          'SELECT event.id, event.aggregate_type, event.aggregate_id, event.event_type, event.payload, event.created_at,',
          '       claimed.attempt_count, claimed.claim_token, claimed.lease_epoch',
          '  FROM claimed JOIN outbox_events AS event ON event.id = claimed.outbox_event_id',
          ' ORDER BY event.created_at ASC, event.id ASC',
        ].join('\n'),
        [this.config.consumerName, this.config.eventTypes, this.config.batchSize, this.config.workerId, this.config.leaseMs, this.config.aggregateId, this.config.maxEventAgeMs],
      );
      await client.query('COMMIT');
      return result.rows.map(toClaimedItem);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  private async acknowledge(eventId: string, attempt: { workerId: string; claimToken: string; leaseEpoch: string }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE outbox_consumer_deliveries SET status = 'delivered', delivered_at = clock_timestamp(), lease_owner = NULL, lease_until = NULL, claim_token = NULL, updated_at = clock_timestamp() " +
      "WHERE consumer_name = $1 AND outbox_event_id = $2 AND status = 'processing' AND lease_owner = $3 AND claim_token = $4 AND lease_epoch = $5::bigint AND lease_until > clock_timestamp()",
      [this.config.consumerName, eventId, attempt.workerId, attempt.claimToken, attempt.leaseEpoch],
    );
    return result.rowCount === 1;
  }

  private async scheduleRetry(eventId: string, attemptCount: number, errorCode: string, attempt: { workerId: string; claimToken: string; leaseEpoch: string }): Promise<'pending' | 'dead_letter' | null> {
    const deadLetter = attemptCount >= this.config.maxAttempts;
    const delayMs = calculateOutboxRetryDelayMs(attemptCount, this.config.retryBaseMs, this.config.retryMaxMs);
    const result = await this.pool.query<DeliveryUpdateRow>(
      [
        'UPDATE outbox_consumer_deliveries',
        "   SET status = CASE WHEN $6::boolean THEN 'dead_letter' ELSE 'pending' END,",
        "       available_at = CASE WHEN $6::boolean THEN available_at ELSE clock_timestamp() + ($7::bigint * INTERVAL '1 millisecond') END,",
        '       dead_lettered_at = CASE WHEN $6::boolean THEN clock_timestamp() ELSE NULL END,',
        '       last_error_code = $5, lease_owner = NULL, lease_until = NULL, claim_token = NULL, updated_at = clock_timestamp()',
        " WHERE consumer_name = $1 AND outbox_event_id = $2 AND status = 'processing' AND lease_owner = $3 AND claim_token = $4 AND lease_epoch = $8::bigint AND lease_until > clock_timestamp()",
        ' RETURNING status',
      ].join('\n'),
      [this.config.consumerName, eventId, attempt.workerId, attempt.claimToken, errorCode, deadLetter, delayMs, attempt.leaseEpoch],
    );
    return result.rows[0]?.status ?? null;
  }

  private async release(eventId: string, attempt: { workerId: string; claimToken: string; leaseEpoch: string }): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE outbox_consumer_deliveries SET status = 'pending', available_at = clock_timestamp(), lease_owner = NULL, lease_until = NULL, claim_token = NULL, updated_at = clock_timestamp() " +
      "WHERE consumer_name = $1 AND outbox_event_id = $2 AND status = 'processing' AND lease_owner = $3 AND claim_token = $4 AND lease_epoch = $5::bigint AND lease_until > clock_timestamp()",
      [this.config.consumerName, eventId, attempt.workerId, attempt.claimToken, attempt.leaseEpoch],
    );
    return result.rowCount === 1;
  }
}

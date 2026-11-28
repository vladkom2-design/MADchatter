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
  consumerName: string;
  workerId: string;
  eventTypes: string[];
  aggregateId?: string;
  maxEventAgeMs?: number;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface OutboxDispatchContext {
  signal: AbortSignal;
  idempotencyKey: string;
  attemptCount: number;
}

export type OutboxDispatchHandler = (
  event: OutboxDispatchEvent,
  context: OutboxDispatchContext,
) => Promise<void> | void;

export interface OutboxDispatchBatchResult {
  claimed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
  leaseLost: number;
  released: number;
}

interface ClaimedOutboxRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: unknown;
  created_at: Date | string;
  attempt_count: number | string;
}

interface DeliveryUpdateRow {
  status: 'pending' | 'dead_letter';
}

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 60_000;

export function calculateOutboxRetryDelayMs(
  attemptCount: number,
  baseMs = DEFAULT_RETRY_BASE_MS,
  maxMs = DEFAULT_RETRY_MAX_MS,
): number {
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 1 ||
      !Number.isSafeInteger(baseMs) || baseMs < 1 ||
      !Number.isSafeInteger(maxMs) || maxMs < baseMs) {
    throw new Error('Invalid outbox retry configuration');
  }
  return Math.min(baseMs * (2 ** Math.min(attemptCount - 1, 30)), maxMs);
}

export function toOutboxErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return 'handler_failed';
  }
  const code = (error as { code: unknown }).code;
  return typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code)
    ? code
    : 'handler_failed';
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function toEvent(row: ClaimedOutboxRow): OutboxDispatchEvent {
  const createdAt = row.created_at instanceof Date
    ? row.created_at.toISOString()
    : new Date(row.created_at).toISOString();
  return {
    id: row.id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: row.payload,
    createdAt,
    attemptCount: Number(row.attempt_count),
  };
}

/**
 * Consumer-specific, at-least-once delivery over the canonical PostgreSQL
 * outbox. The consumer's delivery row is independent of outbox_events so the
 * Dashboard can continue replaying the original chat event history.
 *
 * A handler must use event.id as its idempotency key for any durable side
 * effect. A crash after the side effect but before acknowledge() can cause a
 * retry; this dispatcher deliberately does not claim exactly-once execution.
 */
export class PostgresOutboxDispatcher {
  private readonly config: Required<Omit<OutboxDispatcherConfig, 'aggregateId' | 'maxEventAgeMs'>> & { aggregateId: string | null; maxEventAgeMs: number | null };

  constructor(
    private readonly pool: Pool,
    config: OutboxDispatcherConfig,
  ) {
    const normalized = {
      consumerName: config.consumerName,
      workerId: config.workerId,
      eventTypes: [...new Set(config.eventTypes)],
      aggregateId: config.aggregateId ?? null,
      maxEventAgeMs: config.maxEventAgeMs ?? null,
      batchSize: config.batchSize ?? DEFAULT_BATCH_SIZE,
      leaseMs: config.leaseMs ?? DEFAULT_LEASE_MS,
      maxAttempts: config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      retryBaseMs: config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      retryMaxMs: config.retryMaxMs ?? DEFAULT_RETRY_MAX_MS,
    };
    if (
      !normalized.consumerName.trim() || normalized.consumerName.length > 120 ||
      !normalized.workerId.trim() || normalized.workerId.length > 160 ||
      normalized.eventTypes.length < 1 ||
      normalized.eventTypes.some((type) => !type.trim() || type.length > 160) ||
      (normalized.aggregateId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(normalized.aggregateId)) ||
      (normalized.maxEventAgeMs !== null && (!Number.isSafeInteger(normalized.maxEventAgeMs) || normalized.maxEventAgeMs < 1_000 || normalized.maxEventAgeMs > 24 * 60 * 60 * 1_000)) ||
      !Number.isSafeInteger(normalized.batchSize) || normalized.batchSize < 1 || normalized.batchSize > 100 ||
      !Number.isSafeInteger(normalized.leaseMs) || normalized.leaseMs < 100 || normalized.leaseMs > 300_000 ||
      !Number.isSafeInteger(normalized.maxAttempts) || normalized.maxAttempts < 1 || normalized.maxAttempts > 100 ||
      !Number.isSafeInteger(normalized.retryBaseMs) || normalized.retryBaseMs < 1 ||
      !Number.isSafeInteger(normalized.retryMaxMs) || normalized.retryMaxMs < normalized.retryBaseMs
    ) {
      throw new Error('Invalid PostgreSQL outbox dispatcher configuration');
    }
    this.config = normalized;
  }

  async dispatchBatch(
    handler: OutboxDispatchHandler,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<OutboxDispatchBatchResult> {
    const events = await this.claimBatch();
    const result: OutboxDispatchBatchResult = {
      claimed: events.length,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
      leaseLost: 0,
      released: 0,
    };

    for (const event of events) {
      if (signal.aborted) {
        if (await this.release(event.id)) result.released += 1;
        continue;
      }

      try {
        await handler(event, {
          signal,
          idempotencyKey: event.id,
          attemptCount: event.attemptCount,
        });
        if (signal.aborted) {
          if (await this.release(event.id)) result.released += 1;
          continue;
        }
        if (await this.acknowledge(event.id)) result.delivered += 1;
        else result.leaseLost += 1;
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          if (await this.release(event.id)) result.released += 1;
          continue;
        }
        const status = await this.scheduleRetry(
          event.id,
          event.attemptCount,
          toOutboxErrorCode(error),
        );
        if (status === 'pending') result.retried += 1;
        else if (status === 'dead_letter') result.deadLettered += 1;
        else result.leaseLost += 1;
      }
    }
    return result;
  }

  private async claimBatch(): Promise<OutboxDispatchEvent[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<ClaimedOutboxRow>(
        [
          'WITH candidates AS (',
          '  SELECT event.id',
          '    FROM outbox_events AS event',
          '    LEFT JOIN outbox_consumer_deliveries AS delivery',
          '      ON delivery.consumer_name = $1',
          '     AND delivery.outbox_event_id = event.id',
          '   WHERE event.event_type = ANY($2::text[])',
          '     AND ($6::uuid IS NULL OR event.aggregate_id = $6::uuid)',
          '     AND ($7::bigint IS NULL OR event.created_at >= NOW() - ($7::bigint * INTERVAL \'1 millisecond\'))',
          '     AND (',
          '       delivery.outbox_event_id IS NULL',
          "       OR (delivery.status = 'pending' AND delivery.available_at <= NOW())",
          "       OR (delivery.status = 'processing' AND delivery.lease_until <= NOW())",
          '     )',
          '   ORDER BY event.created_at ASC, event.id ASC',
          '   LIMIT $3',
          '   FOR UPDATE OF event SKIP LOCKED',
          '),',
          'claimed AS (',
          '  INSERT INTO outbox_consumer_deliveries (',
          '    consumer_name, outbox_event_id, status, attempt_count, lease_owner, lease_until',
          "  ) SELECT $1, candidates.id, 'processing', 1, $4,",
          "           NOW() + ($5::bigint * INTERVAL '1 millisecond')",
          '      FROM candidates',
          '  ON CONFLICT (consumer_name, outbox_event_id)',
          '  DO UPDATE SET',
          "    status = 'processing',",
          '    attempt_count = outbox_consumer_deliveries.attempt_count + 1,',
          '    lease_owner = EXCLUDED.lease_owner,',
          '    lease_until = EXCLUDED.lease_until,',
          '    available_at = NOW(),',
          '    last_error_code = NULL,',
          '    updated_at = NOW()',
          '  WHERE',
          "    (outbox_consumer_deliveries.status = 'pending'",
          '      AND outbox_consumer_deliveries.available_at <= NOW())',
          '    OR',
          "    (outbox_consumer_deliveries.status = 'processing'",
          '      AND outbox_consumer_deliveries.lease_until <= NOW())',
          '  RETURNING outbox_event_id, attempt_count',
          ')',
          'SELECT event.id, event.aggregate_type, event.aggregate_id,',
          '       event.event_type, event.payload, event.created_at,',
          '       claimed.attempt_count',
          '  FROM claimed',
          '  JOIN outbox_events AS event ON event.id = claimed.outbox_event_id',
          ' ORDER BY event.created_at ASC, event.id ASC',
        ].join('\n'),
        [
          this.config.consumerName,
          this.config.eventTypes,
          this.config.batchSize,
          this.config.workerId,
          this.config.leaseMs,
          this.config.aggregateId,
          this.config.maxEventAgeMs,
        ],
      );
      await client.query('COMMIT');
      return result.rows.map(toEvent);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async acknowledge(eventId: string): Promise<boolean> {
    const result = await this.pool.query(
      [
        "UPDATE outbox_consumer_deliveries SET status = 'delivered',",
        '  delivered_at = NOW(), lease_owner = NULL, lease_until = NULL, updated_at = NOW()',
        'WHERE consumer_name = $1 AND outbox_event_id = $2',
        "  AND status = 'processing' AND lease_owner = $3 AND lease_until > NOW()",
      ].join('\n'),
      [this.config.consumerName, eventId, this.config.workerId],
    );
    return result.rowCount === 1;
  }

  private async scheduleRetry(
    eventId: string,
    attemptCount: number,
    errorCode: string,
  ): Promise<'pending' | 'dead_letter' | null> {
    const deadLetter = attemptCount >= this.config.maxAttempts;
    const delayMs = calculateOutboxRetryDelayMs(
      attemptCount,
      this.config.retryBaseMs,
      this.config.retryMaxMs,
    );
    const result = await this.pool.query<DeliveryUpdateRow>(
      [
        'UPDATE outbox_consumer_deliveries',
        "   SET status = CASE WHEN $5::boolean THEN 'dead_letter' ELSE 'pending' END,",
        "       available_at = CASE WHEN $5::boolean THEN available_at",
        "         ELSE NOW() + ($6::bigint * INTERVAL '1 millisecond') END,",
        '       dead_lettered_at = CASE WHEN $5::boolean THEN NOW() ELSE NULL END,',
        '       last_error_code = $4, lease_owner = NULL, lease_until = NULL, updated_at = NOW()',
        ' WHERE consumer_name = $1 AND outbox_event_id = $2',
        "   AND status = 'processing' AND lease_owner = $3 AND lease_until > NOW()",
        ' RETURNING status',
      ].join('\n'),
      [
        this.config.consumerName,
        eventId,
        this.config.workerId,
        errorCode,
        deadLetter,
        delayMs,
      ],
    );
    return result.rows[0]?.status ?? null;
  }

  private async release(eventId: string): Promise<boolean> {
    const result = await this.pool.query(
      [
        "UPDATE outbox_consumer_deliveries SET status = 'pending', available_at = NOW(),",
        '  lease_owner = NULL, lease_until = NULL, updated_at = NOW()',
        'WHERE consumer_name = $1 AND outbox_event_id = $2',
        "  AND status = 'processing' AND lease_owner = $3",
      ].join('\n'),
      [this.config.consumerName, eventId, this.config.workerId],
    );
    return result.rowCount === 1;
  }
}

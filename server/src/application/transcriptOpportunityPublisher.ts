import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { MediaTranscriptSegment } from '../media/mediaWorkerClient.js';

const EVENT_TYPE = 'twitch.stream.transcript.finalized';
const DEFAULT_MAX_SEGMENT_AGE_MS = 90_000;
const MAX_SEGMENT_DURATION_MS = 60_000;
const MAX_SEGMENT_CHARACTERS = 1_200;
const MAX_SEGMENTS_PER_POLL = 100;

export interface TranscriptOpportunityPublishResult {
  scopeMatched: boolean;
  observed: number;
  published: number;
  duplicates: number;
  stale: number;
  invalid: number;
}

export interface TranscriptOpportunityPublisherSnapshot {
  inFlight: boolean;
  polls: number;
  observed: number;
  published: number;
  duplicates: number;
  stale: number;
  invalid: number;
  scopeRejected: number;
  lastPollAt: string | null;
  lastSuccessfulPollAt: string | null;
  lastErrorCode: string | null;
}

export interface TranscriptOpportunityPublisherOptions {
  maxSegmentAgeMs?: number;
  now?: () => number;
}

interface EligibleSegment {
  id: string;
  segmentId: string;
  text: string;
  startedAt: string;
  endedAt: string;
}

interface PublishQueryRow {
  scope_count: number | string;
  inserted_count: number | string;
}

function deterministicEventId(session: RuntimeSessionIdentity, streamId: string, segmentId: string): string {
  const bytes = createHash('sha256')
    .update([session.id, String(session.generation), streamId, segmentId].join(':'))
    .digest()
    .subarray(0, 16);
  // UUID v5-shaped identifier backed by SHA-256. Stable across Runtime restarts
  // so polling the same finalized segment can never create another opportunity.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' +
    hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error && 'code' in error
    ? String((error as { code: unknown }).code)
    : 'transcript_opportunity_publish_failed';
  return /^[a-z0-9_]{1,80}$/i.test(code) ? code : 'transcript_opportunity_publish_failed';
}

export class TranscriptOpportunityPublisher {
  private readonly maxSegmentAgeMs: number;
  private readonly now: () => number;
  private pollInFlight: Promise<TranscriptOpportunityPublishResult> | null = null;
  private polls = 0;
  private observed = 0;
  private published = 0;
  private duplicates = 0;
  private stale = 0;
  private invalid = 0;
  private scopeRejected = 0;
  private lastPollAt: string | null = null;
  private lastSuccessfulPollAt: string | null = null;
  private lastErrorCode: string | null = null;

  constructor(
    private readonly pool: Pick<Pool, 'query'>,
    private readonly session: RuntimeSessionIdentity,
    options: TranscriptOpportunityPublisherOptions = {},
  ) {
    this.maxSegmentAgeMs = options.maxSegmentAgeMs ?? DEFAULT_MAX_SEGMENT_AGE_MS;
    this.now = options.now ?? Date.now;
    if (!session?.id || !session.channelId || !session.broadcasterUserId || !session.leaseOwner ||
        !Number.isSafeInteger(session.generation) || session.generation < 1 ||
        !Number.isSafeInteger(this.maxSegmentAgeMs) ||
        this.maxSegmentAgeMs < 10_000 || this.maxSegmentAgeMs > 180_000) {
      throw new Error('Invalid transcript opportunity publisher configuration');
    }
  }

  pollOnce(
    streamId: string,
    readTranscript: (streamId: string) => Promise<MediaTranscriptSegment[]>,
  ): Promise<TranscriptOpportunityPublishResult> {
    if (this.pollInFlight) return this.pollInFlight;
    this.polls += 1;
    this.lastPollAt = new Date(this.now()).toISOString();
    const task = readTranscript(streamId)
      .then((segments) => this.publish(streamId, segments))
      .then((result) => {
        this.lastSuccessfulPollAt = new Date(this.now()).toISOString();
        this.lastErrorCode = null;
        return result;
      })
      .catch((error: unknown) => {
        this.lastErrorCode = safeErrorCode(error);
        throw error;
      })
      .finally(() => {
        if (this.pollInFlight === task) this.pollInFlight = null;
      });
    this.pollInFlight = task;
    return task;
  }

  async waitForIdle(): Promise<void> {
    await this.pollInFlight?.catch(() => undefined);
  }

  getSnapshot(): TranscriptOpportunityPublisherSnapshot {
    return {
      inFlight: this.pollInFlight !== null,
      polls: this.polls,
      observed: this.observed,
      published: this.published,
      duplicates: this.duplicates,
      stale: this.stale,
      invalid: this.invalid,
      scopeRejected: this.scopeRejected,
      lastPollAt: this.lastPollAt,
      lastSuccessfulPollAt: this.lastSuccessfulPollAt,
      lastErrorCode: this.lastErrorCode,
    };
  }

  private async publish(
    streamId: string,
    segments: readonly MediaTranscriptSegment[],
  ): Promise<TranscriptOpportunityPublishResult> {
    if (typeof streamId !== 'string' || !streamId.trim() || streamId.length > 100 ||
        !Array.isArray(segments)) {
      throw new Error('Invalid finalized transcript batch');
    }
    const now = this.now();
    const eligible: EligibleSegment[] = [];
    let stale = 0;
    let invalid = 0;
    const seen = new Set<string>();

    for (const segment of segments.slice(-MAX_SEGMENTS_PER_POLL)) {
      if (!segment || typeof segment.id !== 'string' ||
          !/^[A-Za-z0-9._:-]{1,80}$/.test(segment.id) ||
          typeof segment.text !== 'string' || !segment.text.trim() ||
          segment.text.length > MAX_SEGMENT_CHARACTERS ||
          typeof segment.startedAt !== 'string' || typeof segment.endedAt !== 'string') {
        invalid += 1;
        continue;
      }
      const startedAtMs = Date.parse(segment.startedAt);
      const endedAtMs = Date.parse(segment.endedAt);
      const ageMs = now - endedAtMs;
      if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs) ||
          startedAtMs > endedAtMs || endedAtMs - startedAtMs > MAX_SEGMENT_DURATION_MS) {
        invalid += 1;
        continue;
      }
      if (!Number.isFinite(ageMs) || ageMs < -10_000 || ageMs > this.maxSegmentAgeMs) {
        stale += 1;
        continue;
      }
      if (seen.has(segment.id)) {
        invalid += 1;
        continue;
      }
      seen.add(segment.id);
      eligible.push({
        id: deterministicEventId(this.session, streamId, segment.id),
        segmentId: segment.id,
        text: segment.text.trim(),
        startedAt: new Date(startedAtMs).toISOString(),
        endedAt: new Date(endedAtMs).toISOString(),
      });
    }

    this.observed += segments.length;
    this.stale += stale;
    this.invalid += invalid;
    if (eligible.length === 0) {
      return { scopeMatched: true, observed: segments.length, published: 0, duplicates: 0, stale, invalid };
    }

    const result = await this.pool.query<PublishQueryRow>(
      `WITH current_session AS MATERIALIZED (
         SELECT session.id, session.generation, session.channel_id
           FROM channel_sessions AS session
           JOIN channels AS channel ON channel.id = session.channel_id
           JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
           JOIN app_users AS owner ON owner.id = account.owner_id
          WHERE session.id = $1::uuid
            AND session.generation = $2
            AND session.lease_owner = $3
            AND session.desired_state = 'running'
            AND session.runtime_status = 'running'
            AND session.chat_status = 'connected'
            AND session.lease_until > NOW()
            AND account.auth_status = 'active'
            AND account.revoked_at IS NULL
            AND owner.status = 'active'
            AND channel.broadcaster_id = $4
       ),
       current_stream AS MATERIALIZED (
         SELECT current_session.id, current_session.generation
           FROM current_session
           JOIN channel_stream_snapshots AS snapshot
             ON snapshot.channel_id = current_session.channel_id
            AND snapshot.session_id = current_session.id
            AND snapshot.session_generation = current_session.generation
          WHERE snapshot.stream_status = 'live'
            AND snapshot.stream_id = $5
            AND snapshot.observed_at >= NOW() - INTERVAL '180 seconds'
          ORDER BY snapshot.observed_at DESC
          LIMIT 1
       ),
       incoming AS (
         SELECT entry.id, entry.segment_id, entry.segment_text, entry.started_at, entry.ended_at
           FROM jsonb_to_recordset($6::jsonb) AS entry(
             id text, segment_id text, segment_text text, started_at text, ended_at text
           )
       ),
       inserted AS (
         INSERT INTO outbox_events (
           id, aggregate_type, aggregate_id, event_type, payload, created_at
         )
         SELECT
           incoming.id::uuid,
           'channel_session',
           current_stream.id,
           'twitch.stream.transcript.finalized',
           jsonb_build_object(
             'sessionId', current_stream.id,
             'generation', current_stream.generation,
             'streamId', $5::text,
             'segment', jsonb_build_object(
               'id', incoming.segment_id,
               'text', incoming.segment_text,
               'startedAt', incoming.started_at,
               'endedAt', incoming.ended_at
             )
           ),
           incoming.ended_at::timestamptz
         FROM current_stream
         CROSS JOIN incoming
         ON CONFLICT (id) DO NOTHING
         RETURNING id
       )
       SELECT
         (SELECT COUNT(*)::integer FROM current_stream) AS scope_count,
         (SELECT COUNT(*)::integer FROM inserted) AS inserted_count`,
      [
        this.session.id,
        this.session.generation,
        this.session.leaseOwner,
        this.session.broadcasterUserId,
        streamId,
        JSON.stringify(eligible),
      ],
    );

    const scopeMatched = Number(result.rows[0]?.scope_count ?? 0) === 1;
    const insertedCount = Number(result.rows[0]?.inserted_count ?? 0);
    const duplicates = scopeMatched ? Math.max(0, eligible.length - insertedCount) : 0;
    const published = scopeMatched ? insertedCount : 0;
    if (!scopeMatched) this.scopeRejected += eligible.length;
    this.published += published;
    this.duplicates += duplicates;
    return {
      scopeMatched,
      observed: segments.length,
      published,
      duplicates,
      stale,
      invalid,
    };
  }
}

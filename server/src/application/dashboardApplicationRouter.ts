import express, { type Request, type Response } from 'express';
import type { Pool, PoolClient } from 'pg';

import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { SessionCookieConfig } from '../auth/sessionCookie.js';
import { readSessionCookie } from '../auth/sessionCookie.js';

interface OwnerContext { ownerId: string; }
interface SessionRow {
  id: string;
  generation: number | string;
  desired_state: string;
  runtime_status: string;
  chat_status: string;
  media_status: string;
  decision_status: string;
  response_status: string;
  lease_until: Date | string | null;
  last_error_code: string | null;
  auth_status: string;
  revoked_at: Date | string | null;
  channel_id: string;
  broadcaster_id: string;
  channel_login: string;
  channel_display_name: string;
  language: string;
  persona_config: unknown;
  participation_config: unknown;
  ai_config: unknown;
  settings_updated_at: Date | string | null;
}
interface DecisionRow {
  id: string;
  status: string;
  action: string | null;
  confidence: number | string | null;
  reason_code: string | null;
  decision_payload: unknown;
  created_at: Date | string;}
interface IntentRow {
  id: string;
  status: string;
  last_error_code: string | null;
  created_at: Date | string;
  sent_at: Date | string | null;
}

export interface DashboardApplicationRouterOptions {
  pool: Pool;
  sessionRepository: BrowserSessionRepository;
  sessionCookie: SessionCookieConfig;
  dashboardOrigin: string;
  applicationEnabled: boolean;
}

export interface DashboardApplicationPatch {
  persona: Record<string, unknown>;
  participation: Record<string, unknown>;
  ai: Record<string, unknown>;
}

const PERSONA_FIELDS = new Set([
  'identityMode', 'identityStory', 'activePersonaId', 'customDirectives',
  'additionalInstructions', 'humorLevel', 'chaosLevel', 'activeProfiles',
  'primaryProfile', 'emoteDensity', 'toxicityFilter', 'lengthPreference',
  'generationMode',
]);
const PARTICIPATION_FIELDS = new Set([
  'profile', 'manualMode', 'awarenessEnabled', 'globalStop',
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length <= maximum;
}
function safeCode(value: string | null): string | null {
  return value && /^[a-z0-9_]{1,80}$/i.test(value) ? value : null;
}
function safeTokenCount(value: unknown): number | null {
  const count = typeof value === 'string' && /^[0-9]{1,15}$/.test(value) ? Number(value) : value;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;
}
function safeDecisionTelemetry(value: unknown): {
  providerName: string | null;
  model: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
  wouldSend: boolean;
} {
  const payload = isRecord(value) ? value : {};
  const provider = isRecord(payload.provider) ? payload.provider : {};
  const providerName = ['openai', 'openai-compatible', 'gemini', 'anthropic', 'ollama']
    .includes(String(provider.name)) ? String(provider.name) : null;
  const rawModel = provider.model;
  const model = typeof rawModel === 'string' && rawModel.length <= 200 &&
    /^[a-z0-9._:/-]+$/i.test(rawModel) ? rawModel : null;
  const rawUsage = isRecord(payload.usage) ? payload.usage : null;
  return {
    providerName,
    model,
    usage: rawUsage ? {
      inputTokens: safeTokenCount(rawUsage.inputTokens),
      outputTokens: safeTokenCount(rawUsage.outputTokens),
      totalTokens: safeTokenCount(rawUsage.totalTokens),
    } : null,
    wouldSend: payload.wouldSend === true,
  };
}
function safeAggregate(value: unknown): number | null {
  return safeTokenCount(value);
}
function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function dashboardRequest(req: Request, origin: string): boolean {
  const requestOrigin = req.header('origin');
  if (requestOrigin) return requestOrigin === origin;
  const referer = req.header('referer');
  if (!referer) return false;
  try { return new URL(referer).origin === origin; } catch { return false; }
}
function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}
function sendError(res: Response, status: number, code: string, message: string): void {
  noStore(res);
  res.status(status).json({ error: { code, message } });
}
async function resolveOwner(
  req: Request,
  options: DashboardApplicationRouterOptions,
): Promise<OwnerContext | null> {
  const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
  if (!secret) return null;
  const session = await options.sessionRepository.resolve(secret);
  return session ? { ownerId: session.ownerId } : null;
}

function parsePersonaPatch(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !PERSONA_FIELDS.has(key))) return null;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (['identityMode'].includes(key)) {
      if (item !== 'admit' && item !== 'custom') return null;
      result.botIdentityMode = item;
    } else if (key === 'identityStory') {
      if (!boundedText(item, 4_000)) return null;
      result.botIdentityStory = item;
    } else if (key === 'activePersonaId') {
      if (item !== null && !boundedText(item, 120)) return null;
      result.activePersonaId = item;
    } else if (key === 'customDirectives' || key === 'additionalInstructions') {
      if (!boundedText(item, 4_000)) return null;
      result[key] = item;
    } else if (key === 'humorLevel' || key === 'chaosLevel') {
      if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 100) return null;
      result[key] = item;
    } else if (key === 'activeProfiles') {
      if (!Array.isArray(item) || item.length > 12 ||
          item.some((profile) => !boundedText(profile, 60) || profile.trim().length === 0)) return null;
      result.activeProfiles = [...new Set(item as string[])];
    } else if (key === 'primaryProfile') {
      if (!boundedText(item, 60) || item.trim().length === 0) return null;
      result.primaryProfile = item;
    } else if (key === 'emoteDensity') {
      if (item !== 'minimal' && item !== 'moderate' && item !== 'heavy') return null;
      result.emoteDensity = item;
    } else if (key === 'toxicityFilter') {
      if (item !== 'family' && item !== 'standard' && item !== 'unfiltered') return null;
      result.toxicityFilter = item;
    } else if (key === 'lengthPreference' || key === 'generationMode') {
      if (!boundedText(item, 40) || item.trim().length === 0) return null;
      result[key] = item;
    }
  }
  return result;
}

function parseParticipationPatch(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !PARTICIPATION_FIELDS.has(key))) return null;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'profile') {
      if (item !== 'standard' && item !== 'stream_companion') return null;
    } else if (key === 'manualMode') {
      if (item !== 'auto' && item !== 'quiet' && item !== 'direct_only') return null;
    } else if (typeof item !== 'boolean') return null;
    result[key] = item;
  }
  return result;
}

function parseAiPatch(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'enabled') ||
      typeof value.enabled !== 'boolean') return null;
  return { enabled: value.enabled };
}

function storedAiEnabled(value: unknown): boolean {
  const stored = isRecord(value) ? value : {};
  return stored.enabled === true;
}

function sanitizeStoredPersona(value: unknown): Record<string, unknown> {
  const stored = isRecord(value) ? value : {};
  const candidate: Record<string, unknown> = {};
  if ('botIdentityMode' in stored) candidate.identityMode = stored.botIdentityMode;
  if ('botIdentityStory' in stored) candidate.identityStory = stored.botIdentityStory;
  for (const key of [
    'activePersonaId', 'customDirectives', 'additionalInstructions', 'humorLevel',
    'chaosLevel', 'activeProfiles', 'primaryProfile', 'emoteDensity',
    'toxicityFilter', 'lengthPreference', 'generationMode',
  ]) {
    if (key in stored) candidate[key] = stored[key];
  }
  return parsePersonaPatch(candidate) ?? {};
}

function sanitizeStoredParticipation(value: unknown): Record<string, unknown> {
  const stored = isRecord(value) ? value : {};
  const candidate: Record<string, unknown> = {};
  for (const key of ['profile', 'manualMode', 'awarenessEnabled', 'globalStop']) {
    if (key in stored) candidate[key] = stored[key];
  }
  return parseParticipationPatch(candidate) ?? {};
}

export function parseDashboardApplicationPatch(value: unknown): DashboardApplicationPatch | null {
  if (!isRecord(value) ||
      Object.keys(value).some((key) => key !== 'persona' && key !== 'participation' && key !== 'ai') ||
      (!('persona' in value) && !('participation' in value) && !('ai' in value))) return null;
  const persona = value.persona === undefined ? {} : parsePersonaPatch(value.persona);
  const participation = value.participation === undefined ? {} : parseParticipationPatch(value.participation);
  const ai = value.ai === undefined ? {} : parseAiPatch(value.ai);
  if (!persona || !participation || !ai ||
      (Object.keys(persona).length === 0 && Object.keys(participation).length === 0 && Object.keys(ai).length === 0)) return null;
  return { persona, participation, ai };
}

async function loadLatestSession(pool: Pool, ownerId: string): Promise<SessionRow | null> {
  const result = await pool.query<SessionRow>(
    `SELECT session.id, session.generation, session.desired_state,
            session.runtime_status, session.chat_status, session.media_status,
            session.decision_status, session.response_status, session.lease_until,
            session.last_error_code, account.auth_status, account.revoked_at,
            channel.id AS channel_id, channel.broadcaster_id,
            channel.login AS channel_login, channel.display_name AS channel_display_name,
            COALESCE(settings.language, 'ru') AS language,
            COALESCE(settings.persona_config, '{}'::jsonb) AS persona_config,
            COALESCE(settings.participation_config, '{}'::jsonb) AS participation_config,
            COALESCE(settings.ai_config, '{}'::jsonb) AS ai_config,
            settings.updated_at AS settings_updated_at
       FROM channel_sessions AS session
       JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
       JOIN app_users AS owner ON owner.id = account.owner_id
       JOIN channels AS channel ON channel.id = session.channel_id
       LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
      WHERE account.owner_id = $1 AND owner.status = 'active'
      ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                    THEN 0 ELSE 1 END,
               session.started_at DESC NULLS LAST, session.created_at DESC
      LIMIT 1`,
    [ownerId],
  );
  return result.rows[0] ?? null;
}

async function loadReadModel(pool: Pool, ownerId: string, applicationEnabled: boolean): Promise<Record<string, unknown>> {
  const session = await loadLatestSession(pool, ownerId);
  if (!session) {
    return {
      available: false,
      session: null,
      settings: { persona: {}, participation: { profile: 'standard', manualMode: 'auto', awarenessEnabled: true, globalStop: false }, aiEnabled: false, updatedAt: null },
      automation: { enabled: false, state: 'not_connected', reason: 'channel_session_not_found' },
      decisions: [],
      sendIntents: [],
      usageSummary: { windowHours: 24, evaluations: 0, shadowWouldSend: 0, suppressed: 0,
        inputTokens: null, outputTokens: null, totalTokens: null, sent: 0, dropped: 0, unknown: 0 },
    };
  }
  const sessionId = session.id;
  const [decisions, intents, usage, deliverySummary] = await Promise.all([
    pool.query<DecisionRow>(
      `SELECT id, status, action, confidence, reason_code, decision_payload, created_at
         FROM channel_decisions WHERE channel_session_id = $1
        ORDER BY created_at DESC, id DESC LIMIT 20`,
      [sessionId],
    ),
    pool.query<IntentRow>(
      `SELECT id, status, last_error_code, created_at, sent_at
         FROM response_send_intents WHERE channel_session_id = $1
        ORDER BY created_at DESC, id DESC LIMIT 20`,
      [sessionId],
    ),
    pool.query<{
      evaluations: string; shadow_would_send: string; suppressed: string;
      input_tokens: string; output_tokens: string; total_tokens: string;
      input_samples: string; output_samples: string; total_samples: string;
    }>(
      `SELECT
         COUNT(*)::text AS evaluations,
         COUNT(*) FILTER (WHERE reason_code = 'shadow_mode' AND decision_payload->>'wouldSend' = 'true')::text AS shadow_would_send,
         COUNT(*) FILTER (WHERE status = 'suppressed')::text AS suppressed,
         COALESCE(SUM(CASE WHEN decision_payload #>> '{usage,inputTokens}' ~ '^[0-9]{1,15}
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
      ...safeDecisionTelemetry(row.decision_payload),
    })),
    usageSummary: (() => {
      const row = usage.rows[0];
      const delivery = deliverySummary.rows[0];
      const sampleCount = (value: string | undefined) => Number(value ?? 0);
      return {
        windowHours: 24,
        evaluations: safeAggregate(row?.evaluations) ?? 0,
        shadowWouldSend: safeAggregate(row?.shadow_would_send) ?? 0,
        suppressed: safeAggregate(row?.suppressed) ?? 0,
        inputTokens: sampleCount(row?.input_samples) > 0 ? safeAggregate(row?.input_tokens) : null,
        outputTokens: sampleCount(row?.output_samples) > 0 ? safeAggregate(row?.output_tokens) : null,
        totalTokens: sampleCount(row?.total_samples) > 0 ? safeAggregate(row?.total_tokens) : null,
        sent: safeAggregate(delivery?.sent) ?? 0,
        dropped: safeAggregate(delivery?.dropped) ?? 0,
        unknown: safeAggregate(delivery?.unknown) ?? 0,
      };
    })(),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}

           THEN (decision_payload #>> '{usage,inputTokens}')::bigint ELSE 0::bigint END), 0)::text AS input_tokens,
         COALESCE(SUM(CASE WHEN decision_payload #>> '{usage,outputTokens}' ~ '^[0-9]{1,15}
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
    })),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}

           THEN (decision_payload #>> '{usage,outputTokens}')::bigint ELSE 0::bigint END), 0)::text AS output_tokens,
         COALESCE(SUM(CASE WHEN decision_payload #>> '{usage,totalTokens}' ~ '^[0-9]{1,15}
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
    })),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}

           THEN (decision_payload #>> '{usage,totalTokens}')::bigint ELSE 0::bigint END), 0)::text AS total_tokens,
         COUNT(*) FILTER (WHERE decision_payload #>> '{usage,inputTokens}' ~ '^[0-9]{1,15}
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
    })),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}
)::text AS input_samples,
         COUNT(*) FILTER (WHERE decision_payload #>> '{usage,outputTokens}' ~ '^[0-9]{1,15}
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
    })),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}
)::text AS output_samples,
         COUNT(*) FILTER (WHERE decision_payload #>> '{usage,totalTokens}' ~ '^[0-9]{1,15}
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
    })),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}
)::text AS total_samples
       FROM channel_decisions AS decision
       JOIN channel_sessions AS channel_session ON channel_session.id = decision.channel_session_id
       WHERE channel_session.channel_id = $1 AND decision.created_at >= NOW() - INTERVAL '24 hours'`,
      [session.channel_id],
    ),
    pool.query<{ sent: string; dropped: string; unknown: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE intent.status = 'sent')::text AS sent,
         COUNT(*) FILTER (WHERE intent.status = 'dropped')::text AS dropped,
         COUNT(*) FILTER (WHERE intent.status = 'unknown')::text AS unknown
       FROM response_send_intents AS intent
       JOIN channel_sessions AS channel_session ON channel_session.id = intent.channel_session_id
       WHERE channel_session.channel_id = $1 AND intent.created_at >= NOW() - INTERVAL '24 hours'`,
      [session.channel_id],
    ),
  ]);
  const active = session.desired_state === 'running' &&
    session.lease_until !== null && new Date(session.lease_until).getTime() > Date.now();
  const aiEnabled = storedAiEnabled(session.ai_config);
  const participation = isRecord(session.participation_config) ? session.participation_config : {};
  const globalStop = participation.globalStop === true || participation.botsGlobalStop === true;
  const automationReady = applicationEnabled && aiEnabled && active && !globalStop &&
    session.runtime_status === 'running' && session.chat_status === 'connected' &&
    session.auth_status === 'active' && session.revoked_at === null;
  const automationReason = !applicationEnabled ? 'global_kill_switch'
    : !aiEnabled ? 'channel_ai_disabled'
      : globalStop ? 'global_stop'
        : !active ? 'session_not_active'
        : session.runtime_status !== 'running' ? 'runtime_not_running'
          : session.chat_status !== 'connected' ? 'chat_not_connected'
          : session.auth_status !== 'active' || session.revoked_at !== null ? 'bot_authorization_unavailable'
            : 'ready';
  return {
    available: true,
    channel: {
      broadcasterId: session.broadcaster_id,
      login: session.channel_login,
      displayName: session.channel_display_name,
      language: session.language,
    },
    session: {
      id: session.id,
      generation: Number(session.generation),
      available: active,
      desiredState: session.desired_state,
      runtimeStatus: session.runtime_status,
      chatStatus: session.chat_status,
      mediaStatus: session.media_status,
      decisionStatus: session.decision_status,
      responseStatus: session.response_status,
      leaseUntil: iso(session.lease_until),
      lastErrorCode: safeCode(session.last_error_code),
      authStatus: session.revoked_at !== null ? 'revoked' : session.auth_status,
    },
    settings: {
      persona: sanitizeStoredPersona(session.persona_config),
      participation: sanitizeStoredParticipation(session.participation_config),
      aiEnabled,
      updatedAt: iso(session.settings_updated_at),
    },
    automation: {
      enabled: automationReady,
      state: automationReady ? 'enabled' : 'disabled',
      reason: automationReason,
    },
    decisions: decisions.rows.map((row) => ({
      id: row.id,
      status: row.status,
      action: row.action && /^[a-z0-9_]{1,60}$/i.test(row.action) ? row.action : null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      reasonCode: safeCode(row.reason_code),
      createdAt: iso(row.created_at),
    })),
    // Never return the generated message body or provider output in the read model.
    sendIntents: intents.rows.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: safeCode(row.last_error_code),
      createdAt: iso(row.created_at),
      sentAt: iso(row.sent_at),
    })),
  };
}

async function updateSettings(
  pool: Pool,
  ownerId: string,
  patch: DashboardApplicationPatch,
): Promise<boolean> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{ channel_id: string }>(
      `SELECT channel.id AS channel_id
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE account.owner_id = $1 AND owner.status = 'active'
        ORDER BY CASE WHEN session.desired_state = 'running' AND session.lease_until > NOW()
                      THEN 0 ELSE 1 END,
                 session.started_at DESC NULLS LAST, session.created_at DESC
        LIMIT 1
        FOR UPDATE OF session`,
      [ownerId],
    );
    const channelId = selected.rows[0]?.channel_id;
    if (!channelId) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO channel_settings (channel_id, persona_config, participation_config, ai_config)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)
       ON CONFLICT (channel_id) DO UPDATE
         SET persona_config = channel_settings.persona_config || EXCLUDED.persona_config,
             participation_config = channel_settings.participation_config || EXCLUDED.participation_config,
             ai_config = channel_settings.ai_config || EXCLUDED.ai_config,
             updated_at = NOW()`,
      [channelId, JSON.stringify(patch.persona), JSON.stringify(patch.participation), JSON.stringify(patch.ai)],
    );
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('dashboard_settings_unavailable');
  } finally {
    client.release();
  }
}

export function createDashboardApplicationRouter(options: DashboardApplicationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Dashboard application router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/application/state', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_state_unavailable', 'Не удалось прочитать состояние серверного контура.');
    }
  });

  router.put('/api/application/settings', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const patch = parseDashboardApplicationPatch(req.body);
      if (!patch) {
        sendError(res, 400, 'invalid_settings', 'Настройки содержат неизвестные поля или недопустимые значения.');
        return;
      }
      const updated = await updateSettings(options.pool, owner.ownerId, patch);
      if (!updated) {
        sendError(res, 409, 'channel_session_unavailable', 'Серверный канал ещё не создан. Запустите серверную Twitch-сессию.');
        return;
      }
      res.status(200).json(await loadReadModel(options.pool, owner.ownerId, options.applicationEnabled));
    } catch {
      sendError(res, 503, 'application_settings_unavailable', 'Не удалось сохранить серверные настройки.');
    }
  });

  return router;
}

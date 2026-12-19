import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../db/client.js';
import {
  ChannelDecisionCostError,
  PostgresChannelDecisionCostBudgetRepository,
} from './channelDecisionCostBudgetRepository.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerId = randomUUID();
const accountId = randomUUID();
const channelId = randomUUID();
const sessionId = randomUUID();
const model = 'autoforge-budget-' + suffix.slice(0, 20);
const runtimeLeaseOwner = 'runtime-cost-test-' + suffix;
const decisionWorker = 'application-cost-test-' + suffix;
const eventIds: string[] = [];
const decisionIds: string[] = [];
const repository = new PostgresChannelDecisionCostBudgetRepository(pool);
const rates = {
  provider: 'openai' as const,
  model,
  inputTokenCeiling: 1_000,
  outputTokenCeiling: 500,
};
const claim = (decisionId: string, directlyAddressed = false, visionRequired = false) => ({
  decisionId, ownerId, channelId, sessionId, generation: 1,
  workerId: decisionWorker, directlyAddressed, visionRequired,
});

async function insertDecision(index: number, leaseMs = 120_000): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
     VALUES ('channel_session', $1, 'twitch.chat.message.received', $2::jsonb) RETURNING id`,
    [sessionId, JSON.stringify({ sessionId, generation: 1, message: { messageId: 'message-' + index } })],
  );
  const eventId = inserted.rows[0]?.id;
  if (!eventId) throw new Error('test outbox event was not inserted');
  eventIds.push(eventId);
  const decision = await pool.query<{ id: string }>(
    `INSERT INTO channel_decisions (outbox_event_id, channel_session_id, session_generation,
                                    status, lease_owner, lease_until)
     VALUES ($1, $2, 1, 'evaluating', $3, clock_timestamp() + ($4::text || ' milliseconds')::interval)
     RETURNING id`,
    [eventId, sessionId, decisionWorker, leaseMs],
  );
  const decisionId = decision.rows[0]?.id;
  if (!decisionId) throw new Error('test channel decision was not inserted');
  decisionIds.push(decisionId);
  return decisionId;
}

async function budgetSnapshot(): Promise<{ budget_microusd: string; reserved_microusd: string; spent_microusd: string }> {
  const result = await pool.query<{ budget_microusd: string; reserved_microusd: string; spent_microusd: string }>(
    `SELECT budget_microusd::text, reserved_microusd::text, spent_microusd::text
       FROM ai_owner_monthly_budgets
      WHERE owner_id = $1 AND month_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date`,
    [ownerId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('test owner monthly budget row is missing');
  return row;
}

after(async () => {
  if (decisionIds.length) {
    await pool.query('DELETE FROM channel_decisions WHERE id = ANY($1::uuid[])', [decisionIds]).catch(() => undefined);
  }
  if (eventIds.length) await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [eventIds]).catch(() => undefined);
  await pool.query('DELETE FROM ai_model_rate_cards WHERE provider = $1 AND model = $2', ['openai', model]).catch(() => undefined);
  await pool.query('DELETE FROM channel_settings WHERE channel_id = $1', [channelId]).catch(() => undefined);
  await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('autonomous decisions share the owner/month budget with Manual Forge and reconcile crash reservations safely', async () => {
  await pool.query(
    `INSERT INTO app_users (id, twitch_user_id, login, display_name, role, status)
     VALUES ($1, $2, $3, 'AutoForge Budget Owner', 'owner', 'active')`,
    [ownerId, 'budget-owner-' + suffix, 'budget_owner_' + suffix.slice(0, 8)],
  );
  await pool.query(
    `INSERT INTO twitch_accounts (
       id, owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext,
       refresh_token_ciphertext, encryption_key_version, auth_status
     ) VALUES ($1, $2, $3, 'madchatter', 'MADchatter', ARRAY['user:write:chat'], $4, $5, 'test-v1', 'active')`,
    [accountId, ownerId, 'budget-bot-' + suffix, Buffer.alloc(32, 1), Buffer.alloc(32, 2)],
  );
  await pool.query(
    `INSERT INTO channels (id, broadcaster_id, login, display_name)
     VALUES ($1, $2, $3, 'AutoForge Budget Channel')`,
    [channelId, 'budget-channel-' + suffix, 'budget_channel_' + suffix.slice(0, 8)],
  );
  await pool.query(
    `INSERT INTO channel_sessions (
       id, channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, $3, 'running', 'running', 'connected', 1, $4, clock_timestamp() + INTERVAL '10 minutes', clock_timestamp())`,
    [sessionId, channelId, accountId, runtimeLeaseOwner],
  );
  await pool.query(
    `INSERT INTO channel_settings (channel_id, participation_config, ai_config)
     VALUES ($1, '{"globalStop":false,"botsGlobalStop":false,"manualMode":"auto"}'::jsonb, '{"enabled":true}'::jsonb)`,
    [channelId],
  );
  await pool.query(
    `INSERT INTO owner_generation_provider_configs (
       owner_id, provider, model, base_url, api_key_ciphertext, encryption_key_version, vision_enabled, timeout_ms
     ) VALUES ($1, 'openai', $2, NULL, $3, 'test-v1', FALSE, 45000)`,
    [ownerId, model, Buffer.alloc(32, 3)],
  );
  await pool.query(
    `INSERT INTO ai_model_rate_cards (provider, model, input_microusd_per_million_tokens,
                                      output_microusd_per_million_tokens, active)
     VALUES ('openai', $1, 1000000, 2000000, TRUE)`,
    [model],
  );
  await pool.query(
    `INSERT INTO ai_owner_monthly_budgets (owner_id, month_start, budget_microusd, reserved_microusd, spent_microusd)
     VALUES ($1, date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date, 10000, 1000, 0)`,
    [ownerId],
  );

  // The 1,000 micro-USD already reserved represents a concurrent Manual Forge reservation.
  // AutoForge must see it and reserve against the same owner/month counters.
  const firstDecision = await insertDecision(1);
  const reservation = await repository.reserveForDecision(claim(firstDecision), rates);
  assert.equal(reservation.provider, 'openai');
  assert.equal(reservation.model, model);
  assert.equal(reservation.reservedMicrousd, '2000');
  assert.equal(reservation.directlyAddressed, false);
  let budget = await budgetSnapshot();
  assert.equal(budget.reserved_microusd, '3000');
  assert.equal(budget.spent_microusd, '0');

  assert.equal(await repository.markProviderCallStarted(reservation), true);
  assert.equal(await repository.settleAfterProviderCall(reservation, { inputTokens: 100, outputTokens: 50 }), true);
  budget = await budgetSnapshot();
  assert.equal(budget.reserved_microusd, '1000', 'the other Manual Forge reservation remains held');
  assert.equal(budget.spent_microusd, '200');
  const settledRow = await pool.query<{ status: string; actual_microusd: string; input_tokens: number; output_tokens: number }>(
    'SELECT status, actual_microusd::text, input_tokens, output_tokens FROM channel_decision_cost_reservations WHERE decision_id = $1',
    [firstDecision],
  );
  assert.equal(settledRow.rows[0]?.status, 'settled');
  assert.equal(settledRow.rows[0]?.actual_microusd, '200');
  assert.equal(Number(settledRow.rows[0]?.input_tokens), 100);
  assert.equal(Number(settledRow.rows[0]?.output_tokens), 50);

  await pool.query(
    `UPDATE ai_owner_monthly_budgets SET budget_microusd = 2000
      WHERE owner_id = $1 AND month_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date`,
    [ownerId],
  );
  const exceededDecision = await insertDecision(2);
  await assert.rejects(
    () => repository.reserveForDecision(claim(exceededDecision), rates),
    (error: unknown) => error instanceof ChannelDecisionCostError && error.code === 'monthly_budget_exceeded',
  );
  const exceededRows = await pool.query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM channel_decision_cost_reservations WHERE decision_id = $1',
    [exceededDecision],
  );
  assert.equal(exceededRows.rows[0]?.count, '0', 'over-budget decisions never create a reservation');

  await pool.query(
    `UPDATE ai_owner_monthly_budgets SET budget_microusd = 10000
      WHERE owner_id = $1 AND month_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date`,
    [ownerId],
  );
  await pool.query(`UPDATE ai_model_rate_cards SET active = FALSE WHERE provider = 'openai' AND model = $1`, [model]);
  const missingRateDecision = await insertDecision(3);
  await assert.rejects(
    () => repository.reserveForDecision(claim(missingRateDecision), rates),
    (error: unknown) => error instanceof ChannelDecisionCostError && error.code === 'model_rate_card_missing',
  );
  await pool.query(`UPDATE ai_model_rate_cards SET active = TRUE WHERE provider = 'openai' AND model = $1`, [model]);

  // STOP and quiet/direct-only changes between local decision and provider handoff are rechecked.
  const stoppedDecision = await insertDecision(4);
  await pool.query(`UPDATE channel_settings SET participation_config = '{"globalStop":true,"manualMode":"auto"}'::jsonb WHERE channel_id = $1`, [channelId]);
  await assert.rejects(
    () => repository.reserveForDecision(claim(stoppedDecision), rates),
    (error: unknown) => error instanceof ChannelDecisionCostError && error.code === 'decision_claim_unavailable',
  );
  await pool.query(`UPDATE channel_settings SET participation_config = '{"globalStop":false,"manualMode":"direct_only"}'::jsonb WHERE channel_id = $1`, [channelId]);
  const notAddressedDecision = await insertDecision(5);
  await assert.rejects(
    () => repository.reserveForDecision(claim(notAddressedDecision, false), rates),
    (error: unknown) => error instanceof ChannelDecisionCostError && error.code === 'decision_claim_unavailable',
  );
  const addressedDecision = await insertDecision(6);
  const addressedReservation = await repository.reserveForDecision(claim(addressedDecision, true), rates);
  assert.equal(addressedReservation.directlyAddressed, true);
  assert.equal(await repository.markProviderCallStarted(addressedReservation), true);
  await repository.markIndeterminate(addressedReservation);

  await pool.query(`UPDATE channel_settings SET participation_config = '{"globalStop":false,"manualMode":"auto"}'::jsonb WHERE channel_id = $1`, [channelId]);

  // Vision capability is rechecked at the durable paid handoff marker.
  await pool.query('UPDATE owner_generation_provider_configs SET vision_enabled = TRUE WHERE owner_id = $1', [ownerId]);
  const visionDecision = await insertDecision(9);
  const visionReservation = await repository.reserveForDecision(claim(visionDecision, false, true), rates);
  assert.equal(visionReservation.visionRequired, true);
  await pool.query('UPDATE owner_generation_provider_configs SET vision_enabled = FALSE WHERE owner_id = $1', [ownerId]);
  assert.equal(await repository.markProviderCallStarted(visionReservation), false);
  assert.equal(await repository.releaseBeforeProviderCall(visionReservation), true);
  await pool.query('UPDATE owner_generation_provider_configs SET vision_enabled = TRUE WHERE owner_id = $1', [ownerId]);

  // A pre-handoff crash releases the reservation; a post-handoff crash charges it conservatively.
  const preHandoffDecision = await insertDecision(7);
  const preHandoff = await repository.reserveForDecision(claim(preHandoffDecision), rates);
  await pool.query(`UPDATE channel_decisions SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = $1`, [preHandoffDecision]);
  const firstRecovery = await repository.reconcileExpiredReservations();
  assert.ok(firstRecovery.released >= 1);
  const preHandoffRow = await pool.query<{ status: string }>(
    'SELECT status FROM channel_decision_cost_reservations WHERE id = $1', [preHandoff.id],
  );
  assert.equal(preHandoffRow.rows[0]?.status, 'released');

  const postHandoffDecision = await insertDecision(8);
  const postHandoff = await repository.reserveForDecision(claim(postHandoffDecision), rates);
  assert.equal(await repository.markProviderCallStarted(postHandoff), true);
  await pool.query(`UPDATE channel_decisions SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = $1`, [postHandoffDecision]);
  const secondRecovery = await repository.reconcileExpiredReservations();
  assert.ok(secondRecovery.indeterminate >= 1);
  const postHandoffRow = await pool.query<{ status: string; actual_microusd: string }>(
    'SELECT status, actual_microusd::text FROM channel_decision_cost_reservations WHERE id = $1', [postHandoff.id],
  );
  assert.equal(postHandoffRow.rows[0]?.status, 'indeterminate');
  assert.equal(postHandoffRow.rows[0]?.actual_microusd, postHandoff.reservedMicrousd);

  budget = await budgetSnapshot();
  assert.equal(budget.reserved_microusd, '1000', 'only the simulated Manual Forge reservation remains');
  assert.ok(Number(budget.spent_microusd) >= 2_200, 'settled and uncertain autonomous costs are accounted as spent');
});
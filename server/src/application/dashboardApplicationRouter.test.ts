import assert from 'node:assert/strict';
import test from 'node:test';

import { parseDashboardApplicationPatch } from './dashboardApplicationRouter.js';

test('Dashboard application patch accepts only typed persona and participation fields', () => {
  assert.deepEqual(parseDashboardApplicationPatch({
    persona: {
      identityMode: 'custom',
      identityStory: 'A regular in the chat.',
      humorLevel: 72,
      activeProfiles: ['Hype', 'Analyst'],
    },
    participation: {
      manualMode: 'direct_only',
      globalStop: true,
      awarenessEnabled: false,
      profile: 'stream_companion',
    },
  }), {
    persona: {
      botIdentityMode: 'custom',
      botIdentityStory: 'A regular in the chat.',
      humorLevel: 72,
      activeProfiles: ['Hype', 'Analyst'],
    },
    participation: {
      manualMode: 'direct_only',
      globalStop: true,
      awarenessEnabled: false,
      profile: 'stream_companion',
    },
  });
});

test('Dashboard application patch rejects provider credentials, AI enablement and unknown keys', () => {
  assert.equal(parseDashboardApplicationPatch({ aiConfig: { enabled: true } }), null);
  assert.equal(parseDashboardApplicationPatch({ provider: 'openai', apiKey: 'secret' }), null);
  assert.equal(parseDashboardApplicationPatch({ persona: { apiKey: 'secret' } }), null);
  assert.equal(parseDashboardApplicationPatch({ participation: { botsGlobalStop: true } }), null);
});

test('Dashboard application patch rejects out-of-range persona and invalid participation values', () => {
  assert.equal(parseDashboardApplicationPatch({ persona: { humorLevel: 101 } }), null);
  assert.equal(parseDashboardApplicationPatch({ persona: { identityStory: 'x'.repeat(4_001) } }), null);
  assert.equal(parseDashboardApplicationPatch({ persona: { activeProfiles: Array(13).fill('Hype') } }), null);
  assert.equal(parseDashboardApplicationPatch({ participation: { manualMode: 'always' } }), null);
  assert.equal(parseDashboardApplicationPatch({ participation: { globalStop: 'true' } }), null);
  assert.equal(parseDashboardApplicationPatch({}), null);
  assert.equal(parseDashboardApplicationPatch({ persona: {} }), null);
});

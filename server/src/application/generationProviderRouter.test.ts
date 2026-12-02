import assert from 'node:assert/strict';
import test from 'node:test';

import { parseGenerationProviderInput } from './generationProviderRepository.js';

const allowedHosts = ['api.my-generation-provider.example'];

test('generation provider input accepts supported cloud providers and bounded credentials', () => {
  const parsed = parseGenerationProviderInput({
    schemaVersion: 1,
    provider: 'openai',
    model: 'gpt-4.1-mini',
    apiKey: 'secret-key',
    vision: true,
  }, allowedHosts);
  assert.deepEqual(parsed, {
    provider: 'openai',
    model: 'gpt-4.1-mini',
    apiKey: 'secret-key',
    vision: true,
    timeoutMs: 45_000,
  });
});

test('openai-compatible generation endpoints require HTTPS and a server-owned hostname allowlist', () => {
  assert.ok(parseGenerationProviderInput({
    schemaVersion: 1,
    provider: 'openai-compatible',
    model: 'vision-model',
    baseUrl: 'https://api.my-generation-provider.example/v1',
    apiKey: 'secret-key',
    vision: true,
    timeoutMs: 30_000,
  }, allowedHosts));

  for (const baseUrl of [
    'http://api.my-generation-provider.example/v1',
    'https://attacker.example/v1',
    'https://user:pass@api.my-generation-provider.example/v1',
    'https://api.my-generation-provider.example/v1?token=leak',
    'https://api.my-generation-provider.example:8443/v1',
    'file:///etc/passwd',
  ]) {
    assert.equal(parseGenerationProviderInput({
      schemaVersion: 1,
      provider: 'openai-compatible',
      model: 'vision-model',
      baseUrl,
      apiKey: 'secret-key',
      vision: true,
    }, allowedHosts), null);
  }
});

test('generation provider rejects unapproved providers, unknown fields, missing keys and invalid limits', () => {
  const valid = {
    schemaVersion: 1,
    provider: 'gemini',
    model: 'gemini-test',
    apiKey: 'secret-key',
    vision: false,
  };
  assert.equal(parseGenerationProviderInput({ ...valid, provider: 'ollama' }, allowedHosts), null);
  assert.equal(parseGenerationProviderInput({ ...valid, apiKey: '' }, allowedHosts), null);
  assert.equal(parseGenerationProviderInput({ ...valid, timeoutMs: 999 }, allowedHosts), null);
  assert.equal(parseGenerationProviderInput({ ...valid, timeoutMs: 180_001 }, allowedHosts), null);
  assert.equal(parseGenerationProviderInput({ ...valid, unexpected: true }, allowedHosts), null);
  assert.equal(parseGenerationProviderInput({ ...valid, baseUrl: 'https://provider.test/v1' }, allowedHosts), null);
});

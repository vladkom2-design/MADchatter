import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DECISION_OUTPUT_JSON_SCHEMA,
  DecisionModelGatewayError,
  OllamaDecisionModelGateway,
} from './decisionModelGateway.js';

function captureFetch(payload: unknown, capture: { url?: string; init?: RequestInit | undefined }, status = 200): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    capture.url = String(input);
    capture.init = init;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

const validResponse = {
  model: 'qwen3:1.7b',
  message: { content: JSON.stringify({
    action: 'deliberate_silence',
    confidence: 0.91,
    reason: 'The current exchange needs no interruption.',
    response_intent: null,
    next_evaluation_ms: 60_000,
    evidence_message_ids: [],
  }) },
};

test('local decision adapter calls the private Ollama chat endpoint using a strict JSON schema', async () => {
  const capture: { url?: string; init?: RequestInit | undefined } = { init: undefined };
  const gateway = new OllamaDecisionModelGateway({
    enabled: true,
    baseUrl: 'http://decision-model:11434/',
    model: 'qwen3:1.7b',
    timeoutMs: 2_000,
  }, { fetchImpl: captureFetch(validResponse, capture) });

  const result = await gateway.evaluate({
    system: 'Decide, do not write.',
    messages: [{ role: 'user', content: '{"chat":"hello"}' }],
    temperature: 0.2,
    maxOutputTokens: 512,
  });

  assert.equal(gateway.isConfigured, true);
  assert.equal(result.model, 'qwen3:1.7b');
  assert.equal((result.json as { action: string }).action, 'deliberate_silence');
  assert.equal(capture.url, 'http://decision-model:11434/api/chat');

  const body = JSON.parse(String(capture.init?.body));
  assert.equal(body.stream, false);
  assert.deepEqual(body.format, DECISION_OUTPUT_JSON_SCHEMA);
  assert.equal(body.model, 'qwen3:1.7b');
  assert.equal(body.keep_alive, '5m');
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].role, 'user');
  assert.equal('images' in body.messages[1], false);
  assert.equal('image' in body, false);
  assert.equal(JSON.stringify(body).includes('data:image'), false);
});

test('local decision adapter never accepts a screenshot or other untyped media field', async () => {
  const capture: { url?: string; init?: RequestInit | undefined } = {};
  const gateway = new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b',
  }, { fetchImpl: captureFetch(validResponse, capture) });
  await gateway.evaluate({
    messages: [{ role: 'user', content: 'Only bounded text.' }],
  });
  const body = JSON.parse(String(capture.init?.body));
  assert.equal(body.messages.every((message: Record<string, unknown>) => typeof message.content === 'string'), true);
  assert.equal('images' in body, false);
});

test('local decision adapter validates private URL policy and resource bounds', () => {
  for (const baseUrl of [
    'http://provider.example:11434',
    'http://127.0.0.1:11434?token=x',
    'http://user:pass@decision-model:11434',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => new OllamaDecisionModelGateway({
      enabled: true, baseUrl, model: 'qwen3:1.7b',
    }), (error: unknown) => error instanceof DecisionModelGatewayError && error.code === 'invalid_configuration');
  }
  assert.throws(() => new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b', timeoutMs: 61_000,
  }), /timeout/);
});

test('local decision adapter reports disabled, healthy and missing model states', async () => {
  const disabled = new OllamaDecisionModelGateway({
    enabled: false, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b',
  });
  assert.equal((await disabled.checkHealth()).state, 'disabled');

  const ready = new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b',
  }, { fetchImpl: captureFetch({ models: [{ name: 'qwen3:1.7b' }] }, {}) });
  assert.equal((await ready.checkHealth()).state, 'ready');

  const missing = new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b',
  }, { fetchImpl: captureFetch({ models: [] }, {}) });
  assert.equal((await missing.checkHealth()).state, 'model_missing');
});

test('local decision adapter distinguishes malformed JSON, external cancellation and timeout', async () => {
  const malformed = new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b',
  }, { fetchImpl: captureFetch({ model: 'qwen3:1.7b', message: { content: 'not-json' } }, {}) });
  await assert.rejects(malformed.evaluate({
    messages: [{ role: 'user', content: 'hello' }],
  }), (error: unknown) => error instanceof DecisionModelGatewayError && error.code === 'invalid_json');

  const controller = new AbortController();
  const cancelled = new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b',
  }, {
    fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })) as typeof fetch,
  });
  const pending = cancelled.evaluate({ messages: [{ role: 'user', content: 'hello' }] }, controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: unknown) =>
    error instanceof DecisionModelGatewayError && error.code === 'cancelled');

  const timeout = new OllamaDecisionModelGateway({
    enabled: true, baseUrl: 'http://decision-model:11434', model: 'qwen3:1.7b', timeoutMs: 1_000,
  }, {
    fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })) as typeof fetch,
  });
  await assert.rejects(
    timeout.evaluate({ messages: [{ role: 'user', content: 'hello' }] }),
    (error: unknown) => error instanceof DecisionModelGatewayError && error.code === 'timeout',
  );
});

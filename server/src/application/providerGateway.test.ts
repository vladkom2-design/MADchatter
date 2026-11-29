import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AIProviderGateway,
  AIProviderGatewayError,
  createAIProviderGatewayFromEnvironment,
  type AIProviderConfiguration,
} from './providerGateway.js';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createCaptureFetch(
  payload: unknown,
  capture: { url?: string; init?: RequestInit },
  status = 200,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    capture.url = String(input);
    if (init) capture.init = init;
    return jsonResponse(payload, status);
  }) as typeof fetch;
}

const openAiConfig: AIProviderConfiguration = {
  provider: 'openai',
  model: 'gpt-test',
  apiKey: 'secret-openai-key',
  timeoutMs: 2_000,
};

test('OpenAI-compatible chat completion is normalized into the common result contract', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: createCaptureFetch({
      choices: [{ message: { content: 'Hello from the model.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    }, capture),
  });

  const result = await gateway.generate({
    system: 'Be concise.',
    messages: [{ role: 'user', content: 'Say hello.' }],
  });

  assert.equal(result.provider, 'openai');
  assert.equal(result.model, 'gpt-test');
  assert.equal(result.text, 'Hello from the model.');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 7, totalTokens: 19 });
  assert.equal(capture.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(new Headers(capture.init?.headers).get('authorization'), 'Bearer secret-openai-key');
  const body = JSON.parse(String(capture.init?.body));
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].role, 'user');
});

test('JSON mode requests structured output and parses the returned JSON value', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: createCaptureFetch({
      choices: [{ message: { content: '{"decision":"reply","confidence":0.9}' }, finish_reason: 'stop' }],
    }, capture),
  });

  const result = await gateway.generate({
    messages: [{ role: 'user', content: 'Return a decision.' }],
    responseFormat: 'json',
  });

  assert.deepEqual(result.json, { decision: 'reply', confidence: 0.9 });
  const body = JSON.parse(String(capture.init?.body));
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /one valid JSON value only/i);
});

test('Gemini requests use the API-key header and normalize candidates and token usage', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'gemini',
    model: 'gemini-test',
    apiKey: 'secret-gemini-key',
  }, {
    fetchImpl: createCaptureFetch({
      candidates: [{
        content: { parts: [{ text: '{"message":"Gemini response."}' }] },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 20,
        candidatesTokenCount: 10,
        totalTokenCount: 30,
      },
    }, capture),
  });

  const result = await gateway.generate({
    system: 'Follow policy.',
    messages: [{ role: 'user', content: 'Test.' }],
    responseFormat: 'json',
  });

  assert.equal(result.provider, 'gemini');
  assert.equal(result.text, '{"message":"Gemini response."}');
  assert.deepEqual(result.json, { message: 'Gemini response.' });
  assert.equal(result.finishReason, 'STOP');
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30 });
  assert.equal(new Headers(capture.init?.headers).get('x-goog-api-key'), 'secret-gemini-key');
  assert.ok(capture.url?.startsWith('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent'));
  assert.equal(capture.url?.includes('secret-gemini-key'), false);
  const body = JSON.parse(String(capture.init?.body));
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(body.contents[0].role, 'user');
  assert.ok(body.systemInstruction);
});

test('Anthropic messages API is normalized without exposing provider-specific response shapes', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'anthropic',
    model: 'claude-test',
    apiKey: 'secret-anthropic-key',
  }, {
    fetchImpl: createCaptureFetch({
      content: [{ type: 'text', text: 'Anthropic response.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 9, output_tokens: 6 },
    }, capture),
  });

  const result = await gateway.generate({
    system: 'Be helpful.',
    messages: [{ role: 'user', content: 'Test.' }],
  });

  assert.equal(result.provider, 'anthropic');
  assert.equal(result.text, 'Anthropic response.');
  assert.equal(result.finishReason, 'end_turn');
  assert.deepEqual(result.usage, { inputTokens: 9, outputTokens: 6, totalTokens: 15 });
  assert.equal(capture.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(new Headers(capture.init?.headers).get('x-api-key'), 'secret-anthropic-key');
  assert.equal(new Headers(capture.init?.headers).get('anthropic-version'), '2023-06-01');
});

test('Ollama uses its native chat endpoint and JSON format without an API key', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'ollama',
    model: 'llama3.2',
    baseUrl: 'http://127.0.0.1:11434',
  }, {
    fetchImpl: createCaptureFetch({
      message: { content: '{"answer":"local"}' },
      done_reason: 'stop',
      prompt_eval_count: 5,
      eval_count: 3,
    }, capture),
  });

  const result = await gateway.generate({
    messages: [{ role: 'user', content: 'Return JSON.' }],
    responseFormat: 'json',
  });

  assert.equal(capture.url, 'http://127.0.0.1:11434/api/chat');
  assert.deepEqual(result.json, { answer: 'local' });
  assert.deepEqual(result.usage, { inputTokens: 5, outputTokens: 3, totalTokens: 8 });
  const body = JSON.parse(String(capture.init?.body));
  assert.equal(body.format, 'json');
  assert.equal(body.stream, false);
});

test('OpenAI-compatible local endpoints may omit authentication', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'openai-compatible',
    model: 'local-model',
    baseUrl: 'http://127.0.0.1:1234/v1',
  }, {
    fetchImpl: createCaptureFetch({
      choices: [{ message: { content: 'Local response.' } }],
    }, capture),
  });

  await gateway.generate({ messages: [{ role: 'user', content: 'Test.' }] });
  assert.equal(capture.url, 'http://127.0.0.1:1234/v1/chat/completions');
  assert.equal(new Headers(capture.init?.headers).has('authorization'), false);
});

test('disabled gateway rejects generation with a safe not-configured error', async () => {
  const gateway = new AIProviderGateway({ provider: 'disabled', model: '' });
  assert.equal(gateway.isConfigured, false);
  await assert.rejects(
    gateway.generate({ messages: [{ role: 'user', content: 'Test.' }] }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'not_configured',
  );
});

test('provider HTTP errors are classified without retaining response bodies', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: createCaptureFetch({ error: 'private error body and secret-openai-key' }, capture, 429),
  });

  await assert.rejects(
    gateway.generate({ messages: [{ role: 'user', content: 'Test.' }] }),
    (error: unknown) => {
      assert.ok(error instanceof AIProviderGatewayError);
      assert.equal(error.code, 'rate_limited');
      assert.equal(error.retryable, true);
      assert.equal(error.httpStatus, 429);
      assert.equal(error.message.includes('private error body'), false);
      assert.equal(error.message.includes('secret-openai-key'), false);
      return true;
    },
  );
});

test('network failures are normalized and never include the configured API key', async () => {
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: (async () => { throw new Error('socket failed for secret-openai-key'); }) as typeof fetch,
  });
  await assert.rejects(
    gateway.generate({ messages: [{ role: 'user', content: 'Test.' }] }),
    (error: unknown) => error instanceof AIProviderGatewayError &&
      error.code === 'network_error' &&
      !error.message.includes('secret-openai-key'),
  );
});

test('invalid JSON output and malformed provider envelopes fail with safe error codes', async () => {
  const jsonGateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: createCaptureFetch({ choices: [{ message: { content: 'not JSON' } }] }, {}),
  });
  await assert.rejects(
    jsonGateway.generate({
      messages: [{ role: 'user', content: 'Return JSON.' }],
      responseFormat: 'json',
    }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_json',
  );

  const malformedGateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: createCaptureFetch({ choices: [] }, {}),
  });
  await assert.rejects(
    malformedGateway.generate({ messages: [{ role: 'user', content: 'Test.' }] }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_response',
  );
});

test('request validation rejects oversized conversations and unsafe generation bounds', async () => {
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: (async () => { throw new Error('must not fetch'); }) as typeof fetch,
  });
  await assert.rejects(
    gateway.generate({ messages: [{ role: 'user', content: 'x'.repeat(256_001) }] }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_request',
  );
  await assert.rejects(
    gateway.generate({ messages: [{ role: 'user', content: 'Test.' }], temperature: 9 }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_request',
  );
});

test('external cancellation aborts the provider request and remains distinguishable from timeout', async () => {
  const controller = new AbortController();
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      setTimeout(() => reject(new Error('unexpected completion')), 100);
    })) as typeof fetch,
  });

  const pending = gateway.generate({
    messages: [{ role: 'user', content: 'Wait.' }],
  }, controller.signal);
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'cancelled',
  );
});

test('provider timeout aborts the in-flight transport', async () => {
  const gateway = new AIProviderGateway({
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'secret',
    timeoutMs: 1_000,
  }, {
    fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })) as typeof fetch,
  });

  await assert.rejects(
    gateway.generate({ messages: [{ role: 'user', content: 'Wait.' }] }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'timeout',
  );
});

test('gateway rejects unsafe base URLs and missing cloud credentials', () => {
  assert.throws(() => new AIProviderGateway({
    provider: 'openai',
    model: 'gpt-test',
    apiKey: '',
  }), (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_configuration');

  assert.throws(() => new AIProviderGateway({
    provider: 'openai-compatible',
    model: 'local-model',
    baseUrl: 'file:///etc/passwd',
  }), (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_configuration');

  assert.throws(() => new AIProviderGateway({
    provider: 'openai-compatible',
    model: 'local-model',
    baseUrl: 'https://user:password@example.test/v1',
  }), (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_configuration');
});


test('environment factory keeps disabled-by-default deployments unconfigured', () => {
  const gateway = createAIProviderGatewayFromEnvironment({
    AI_PROVIDER: 'disabled',
    AI_MODEL: '',
    AI_API_KEY: '',
    AI_BASE_URL: '',
    AI_TIMEOUT_MS: 45_000,
    OLLAMA_BASE_URL: 'http://localhost:11434',
  });
  assert.equal(gateway.isConfigured, false);
});

test('environment factory selects the Ollama URL without requiring an API key', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = createAIProviderGatewayFromEnvironment({
    AI_PROVIDER: 'ollama',
    AI_MODEL: 'llama3.2',
    AI_API_KEY: '',
    AI_BASE_URL: '',
    AI_TIMEOUT_MS: 2_000,
    OLLAMA_BASE_URL: 'http://127.0.0.1:11435',
  }, {
    fetchImpl: createCaptureFetch({
      message: { content: 'Ready.' },
      done_reason: 'stop',
    }, capture),
  });
  await gateway.generate({ messages: [{ role: 'user', content: 'Ping.' }] });
  assert.equal(capture.url, 'http://127.0.0.1:11435/api/chat');
});

test('environment factory applies explicit base URL override and timeout configuration', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = createAIProviderGatewayFromEnvironment({
    AI_PROVIDER: 'openai-compatible',
    AI_MODEL: 'model-a',
    AI_API_KEY: 'compatible-key',
    AI_BASE_URL: 'https://compat.example.test/v1',
    AI_TIMEOUT_MS: 12_000,
    OLLAMA_BASE_URL: 'http://localhost:11434',
  }, {
    fetchImpl: createCaptureFetch({
      choices: [{ message: { content: 'Configured.' } }],
    }, capture),
  });
  await gateway.generate({ messages: [{ role: 'user', content: 'Ping.' }] });
  assert.equal(capture.url, 'https://compat.example.test/v1/chat/completions');
});


test('gateway rejects unencrypted remote provider endpoints but permits loopback endpoints', () => {
  assert.throws(() => new AIProviderGateway({
    provider: 'openai-compatible',
    model: 'remote-model',
    baseUrl: 'http://provider.example.test/v1',
  }), (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_configuration');

  assert.doesNotThrow(() => new AIProviderGateway({
    provider: 'openai-compatible',
    model: 'local-model',
    baseUrl: 'http://localhost:1234/v1',
  }, {
    fetchImpl: createCaptureFetch({ choices: [{ message: { content: 'unused' } }] }, {}),
  }));
});


const sampleJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

test('OpenAI-compatible provider receives a single request-scoped JPEG image part', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: createCaptureFetch({
      choices: [{ message: { content: '{"answer":"seen"}' }, finish_reason: 'stop' }],
    }, capture),
  });
  await gateway.generate({
    messages: [{ role: 'user', content: 'Describe the current frame.' }],
    responseFormat: 'json',
    image: { mimeType: 'image/jpeg', dataBase64: sampleJpegBase64 },
  });
  const body = JSON.parse(String(capture.init?.body));
  const userMessage = body.messages.find((message: { role: string }) => message.role === 'user');
  const content = userMessage.content;
  assert.equal(content[0].text, 'Describe the current frame.');
  assert.equal(content[1].type, 'image_url');
  assert.equal(content[1].image_url.url, 'data:image/jpeg;base64,' + sampleJpegBase64);
});

test('Gemini receives the JPEG as inlineData without embedding it in prompt text', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'gemini', model: 'gemini-test', apiKey: 'secret-gemini-key',
  }, {
    fetchImpl: createCaptureFetch({
      candidates: [{ content: { parts: [{ text: '{"answer":"seen"}' }] } }],
    }, capture),
  });
  await gateway.generate({
    messages: [{ role: 'user', content: 'Describe the frame.' }],
    responseFormat: 'json',
    image: { mimeType: 'image/jpeg', dataBase64: sampleJpegBase64 },
  });
  const body = JSON.parse(String(capture.init?.body));
  assert.deepEqual(body.contents[0].parts[1].inlineData, {
    mimeType: 'image/jpeg', data: sampleJpegBase64,
  });
});

test('Anthropic receives the JPEG as a base64 image block', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'anthropic', model: 'claude-test', apiKey: 'secret-anthropic-key',
  }, {
    fetchImpl: createCaptureFetch({
      content: [{ type: 'text', text: '{"answer":"seen"}' }],
    }, capture),
  });
  await gateway.generate({
    messages: [{ role: 'user', content: 'Describe the frame.' }],
    responseFormat: 'json',
    image: { mimeType: 'image/jpeg', dataBase64: sampleJpegBase64 },
  });
  const body = JSON.parse(String(capture.init?.body));
  assert.deepEqual(body.messages[0].content[1].source, {
    type: 'base64', media_type: 'image/jpeg', data: sampleJpegBase64,
  });
});

test('Ollama receives the JPEG in the native images array', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const gateway = new AIProviderGateway({
    provider: 'ollama', model: 'llava', baseUrl: 'http://127.0.0.1:11434',
  }, {
    fetchImpl: createCaptureFetch({
      message: { content: '{"answer":"seen"}' },
    }, capture),
  });
  await gateway.generate({
    messages: [{ role: 'user', content: 'Describe the frame.' }],
    responseFormat: 'json',
    image: { mimeType: 'image/jpeg', dataBase64: sampleJpegBase64 },
  });
  const body = JSON.parse(String(capture.init?.body));
  const userMessage = body.messages.find((message: { role: string }) => message.role === 'user');
  assert.deepEqual(userMessage.images, [sampleJpegBase64]);
});

test('provider rejects invalid image payloads before making an HTTP request', async () => {
  let calls = 0;
  const gateway = new AIProviderGateway(openAiConfig, {
    fetchImpl: (async () => {
      calls += 1;
      return jsonResponse({ choices: [{ message: { content: 'unused' } }] });
    }) as typeof fetch,
  });
  await assert.rejects(
    gateway.generate({
      messages: [{ role: 'user', content: 'Describe this.' }],
      image: { mimeType: 'image/jpeg', dataBase64: 'not-a-jpeg' },
    }),
    (error: unknown) => error instanceof AIProviderGatewayError && error.code === 'invalid_request',
  );
  assert.equal(calls, 0);
});

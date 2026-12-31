import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from 'undici';
import { apiKeyAuth } from '../middleware/apiKeyAuth';
import { chain, firstMatch, whenModel, type Provider } from '../routing';
import { anthropic, cheaperInference, freeAI, ollama, router } from '../routing/config';
import { createApp } from '../server';

vi.mock('undici', () => ({ request: vi.fn() }));
const send = vi.mocked(request);

function upstream(body: string, statusCode = 200, type = 'application/json') {
  send.mockResolvedValueOnce({
    statusCode, headers: { 'content-type': type }, body: Readable.from([Buffer.from(body)]),
  } as never);
}

function post(target: Provider | Provider[], stream = false, authenticated = true) {
  const app = createApp({
    router: firstMatch([whenModel('chat', target)]),
    middlewares: authenticated ? [apiKeyAuth({ keys: new Map([['gateway', 'alice']]) })] : [],
  });
  return app.request('/v1/messages', {
    method: 'POST',
    headers: {
      'x-gateway-key': 'gateway', 'x-api-key': 'client', authorization: 'Bearer client',
      cookie: 'local=only', 'anthropic-version': '2023-06-01', 'x-trace': 'private',
    },
    body: JSON.stringify({
      model: 'chat', stream, max_tokens: 50, thinking: { type: 'disabled' },
      system: [{ type: 'text', text: 'Be brief' }],
      messages: [{ role: 'user', content: 'Hi' }],
    }),
  });
}

beforeEach(() => {
  vi.stubEnv('CHEAPER_INFERENCE_API_KEY', 'paid-test');
  vi.stubEnv('FREEAI_API_KEY', 'free-test');
  vi.stubEnv('OPENAI_API_KEY', 'other');
});

afterEach(() => {
  send.mockReset();
  vi.unstubAllEnvs();
});

it('keeps the default router unchanged even with both keys set', () => {
  expect(router({ model: 'ollama/local', stream: false })).toEqual([ollama]);
  expect(router({ model: 'claude-sonnet-4-6', stream: true })).toEqual([anthropic]);
  expect(router({ model: 'chat', stream: false })).toEqual([anthropic]);
});

describe.each([
  { provider: cheaperInference, url: 'https://api.cheaperinference.com/v1/chat/completions',
    env: 'CHEAPER_INFERENCE_API_KEY', key: 'paid-test', model: 'gpt-4.1-mini' },
  { provider: freeAI, url: 'https://www.freeai.com/api/v1/chat/completions',
    env: 'FREEAI_API_KEY', key: 'free-test', model: 'auto/chat:free' },
])('$env', ({ provider, url, env, key, model }) => {
  const target = { ...provider, modelOverride: model };

  it('sends only provider headers and translates text in both directions', async () => {
    upstream(JSON.stringify({ model, choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }] }));
    const res = await post(target);
    expect(await res.json()).toMatchObject({
      model, content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn',
    });
    const [endpoint, options] = send.mock.calls[0];
    expect(endpoint).toBe(url);
    expect(options?.headers).toEqual({
      authorization: `Bearer ${key}`, 'content-type': 'application/json',
      'accept-encoding': 'identity', 'content-length': String((options?.body as Buffer).length),
    });
    expect(JSON.parse(String(options?.body))).toEqual({
      model, stream: false, max_tokens: 50,
      messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'Hi' }],
    });
  });

  it('translates streamed content and trailing usage', async () => {
    upstream('data: {"choices":[{"delta":{"reasoning":"internal"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      200, 'text/event-stream');
    const text = await (await post(target, true)).text();
    expect(text).toContain('event: message_start');
    expect(text).toContain('"text":"Hi"');
    expect(text).not.toContain('internal');
    expect(text).toContain('"input_tokens":4,"output_tokens":1');
    expect(text).toContain('event: message_stop');
    const body = JSON.parse(String(send.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ model, stream: true });
    if (provider === cheaperInference) {
      expect(body.stream_options).toEqual({ include_usage: true });
    } else {
      expect(body).not.toHaveProperty('stream_options');
    }
  });

  it('does not report success after an in-stream error', async () => {
    upstream('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' +
      'data: {"error":{"message":"private"}}\n\ndata: [DONE]\n\n', 200, 'text/event-stream');
    const text = await (await post(target, true)).text();
    expect(text).toContain('event: error');
    expect(text).not.toContain('private');
    expect(text).not.toContain('message_stop');
  });

  it('stops before dispatch on missing auth, a different host or a blank key', async () => {
    expect((await post(target, false, false)).status).toBe(502);
    expect((await post({ ...target, baseUrl: 'https://other.example' })).status).toBe(502);
    vi.stubEnv(env, '  ');
    expect((await post(chain(target, anthropic))).status).toBe(502);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps upstream error details private even for a streaming request', async () => {
    upstream(JSON.stringify({ error: { message: key } }), 401);
    const res = await post(target, true);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      type: 'error', error: { type: 'api_error', message: 'upstream request failed' },
    });
  });

  it('discards invalid 200 responses instead of exposing their contents', async () => {
    upstream(JSON.stringify({ error: { message: key } }));
    const res = await post(target);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(key);
  });

  it('does not substitute reasoning for a missing answer', async () => {
    upstream(JSON.stringify({ choices: [{ message: { reasoning: 'internal' } }] }));
    const res = await post(target);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('internal');
  });
});

it('rebuilds authentication on an explicitly configured fallback', async () => {
  upstream('unavailable', 500);
  upstream('{"choices":[{"message":{"content":"Hello"}}]}');
  await post(chain(cheaperInference, freeAI));
  expect(send.mock.calls.map(([, opts]) => opts?.headers)).toMatchObject([
    { authorization: 'Bearer paid-test' }, { authorization: 'Bearer free-test' },
  ]);
});

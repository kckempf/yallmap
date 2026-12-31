import { text } from 'node:stream/consumers';
import { expect, it } from 'vitest';
import { freeAI } from '../routing';

it('preserves a model namespace and tool results without Ollama prompt tokens', () => {
  const body = freeAI.adapter.translateRequest({
    model: 'ollama/example', thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: 'ok' }] }],
  });
  expect(body).toEqual({
    model: 'ollama/example', messages: [{ role: 'tool', tool_call_id: 'id', content: 'ok' }],
  });
});

it('handles split UTF-8 characters and flags a stream cut off before finish_reason', async () => {
  const stream = freeAI.adapter.createStreamTranslator();
  const chunk = Buffer.from('data: {"choices":[{"delta":{"content":"é"}}]}\n\n');
  const split = chunk.indexOf('é') + 1;
  stream.write(chunk.subarray(0, split));
  stream.end(chunk.subarray(split));
  const result = await text(stream);
  expect(result).toContain('"text":"é"');
  expect(result).toContain('event: error');
  expect(result).not.toContain('message_stop');
});

const malformed = ['{broken', '{"choices":[{"delta":"malformed"}]}'];
it.each(malformed)('flags bad data before a stop event (%s)', async (bad) => {
  const stream = freeAI.adapter.createStreamTranslator();
  stream.end(`data: ${bad}\r\n\r\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`);
  const result = await text(stream);
  expect(result).toContain('event: error');
  expect(result).not.toContain('message_stop');
});

it('rejects a malformed tool call before it can run with empty input', () => {
  const bad = { id: 'id', function: { name: 'search', arguments: '{' } };
  expect(() => freeAI.adapter.translateResponse({
    choices: [{ message: { tool_calls: [bad] } }],
  })).toThrow();
});

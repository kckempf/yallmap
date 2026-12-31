import type { ProviderAdapter } from './types';
import { createStreamTranslator, translateChatRequest, translateResponse as translateChatResponse } from './ollama';

export function hostedChatAdapter(baseUrl: string, keyEnv: string, requestUsage = false): ProviderAdapter {
  const path = '/chat/completions';
  return {
    path,
    gatewayHeaders(url) {
      // A model override may be spread onto a provider. Never send its key to a new URL.
      if (url !== baseUrl + path) return;
      const key = process.env[keyEnv]?.trim();
      if (!key || /[^!-~]/.test(key)) return;
      return {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'accept-encoding': 'identity',
      };
    },
    translateRequest(body) {
      const system = Array.isArray(body.system)
        ? body.system.filter(b => b?.type === 'text').map(b => b.text).join('\n')
        : body.system;
      const request = translateChatRequest({ ...body, system });
      if (requestUsage && body.stream === true) request.stream_options = { include_usage: true };
      return request;
    },
    translateResponse(body) {
      const message = Array.isArray(body.choices) && body.choices[0]?.message;
      const hasText = typeof message?.content === 'string' && message.content.length > 0;
      const hasTools = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
      if (body.error || !(hasText || hasTools)) {
        throw new Error('invalid Chat Completions response');
      }
      return translateChatResponse(body, { hosted: true });
    },
    createStreamTranslator: () => createStreamTranslator({ hosted: true }),
  };
}

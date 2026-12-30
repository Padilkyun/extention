/**
 * Custom OpenAI-Compatible API Client
 * Works with OpenAI, OpenRouter, Ollama, LM Studio, vLLM, Groq, DeepSeek, or any /v1/chat/completions endpoint.
 */

export const DEFAULT_SETTINGS = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.3,
  maxTokens: 2048,
  maxSteps: 60,
  toolMode: 'native', // 'native' | 'json_fallback'
  systemPrompt:
    'You are TabPilot AI, an intelligent browser assistant. Be concise, accurate, and grounded in the provided tab knowledge or live page observations.'
};

/**
 * Normalize base URL by removing trailing slashes.
 * @param {string} baseUrl
 * @returns {string}
 */
export function normalizeBaseUrl(baseUrl) {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_SETTINGS.baseUrl;
}

/**
 * Build standard headers for OpenAI-compatible requests.
 * @param {string} apiKey
 * @returns {Record<string, string>}
 */
function buildHeaders(apiKey) {
  const headers = {
    'Content-Type': 'application/json'
  };
  const key = (apiKey || '').trim();
  if (key) {
    headers['Authorization'] = `Bearer ${key}`;
  }
  return headers;
}

/**
 * Parse error body from failed fetch responses.
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function extractErrorMessage(response) {
  let bodyText = '';
  try {
    bodyText = await response.text();
    const parsed = JSON.parse(bodyText);
    if (parsed?.error?.message) {
      return `HTTP ${response.status}: ${parsed.error.message}`;
    }
    if (parsed?.message) {
      return `HTTP ${response.status}: ${parsed.message}`;
    }
  } catch {
    // Fallback to raw text
  }
  return `HTTP ${response.status} ${response.statusText}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`;
}

/**
 * Safely parse JSON, SSE (`data: ...`), or concatenated/NDJSON responses from custom OpenAI proxies.
 * @param {Response} response
 * @returns {Promise<any>}
 */
async function parseApiResponse(response) {
  const rawText = (await response.text()).trim();
  if (!rawText) {
    throw new Error(`Empty response body (HTTP ${response.status}).`);
  }

  // 1. Standard JSON
  try {
    return JSON.parse(rawText);
  } catch {
    // Continue to fallbacks
  }

  // 2. SSE streaming format (data: {...})
  if (rawText.includes('data:')) {
    const lines = rawText.split(/\r?\n/);
    let content = '';
    let finishReason = null;
    const toolCallMap = new Map();
    let parsedAny = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      try {
        const chunk = JSON.parse(payload);
        parsedAny = true;
        const choice = chunk?.choices?.[0];
        if (!choice) continue;

        if (choice.finish_reason) finishReason = choice.finish_reason;
        if (choice.message?.content) {
          content += choice.message.content;
        }
        if (choice.delta?.content) {
          content += choice.delta.content;
        }
        if (Array.isArray(choice.delta?.tool_calls)) {
          for (const tc of choice.delta.tool_calls) {
            const idx = tc.index ?? 0;
            const existing = toolCallMap.get(idx) || {
              id: tc.id || `call_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' }
            };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.function.name += tc.function.name;
            if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
            toolCallMap.set(idx, existing);
          }
        }
      } catch {
        // Skip malformed SSE line
      }
    }

    if (parsedAny) {
      return {
        choices: [
          {
            finish_reason: finishReason || 'stop',
            message: {
              role: 'assistant',
              content,
              tool_calls: Array.from(toolCallMap.values())
            }
          }
        ]
      };
    }
  }

  // 3. Concatenated JSON / trailing non-whitespace after first JSON object
  const firstStart = rawText.search(/[\{\[]/);
  if (firstStart !== -1) {
    const openChar = rawText[firstStart];
    const closeChar = openChar === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = firstStart; i < rawText.length; i++) {
      const ch = rawText[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === openChar) depth++;
        else if (ch === closeChar) {
          depth--;
          if (depth === 0) {
            const slice = rawText.slice(firstStart, i + 1);
            try {
              return JSON.parse(slice);
            } catch {
              break;
            }
          }
        }
      }
    }
  }

  const contentType = response.headers.get('content-type') || 'unknown';
  throw new Error(
    `Invalid JSON from API (${contentType}): ${rawText.slice(0, 180)}${rawText.length > 180 ? '…' : ''}`
  );
}

/**
 * Call POST {baseUrl}/chat/completions
 * @param {Object} params
 * @param {Object} params.settings
 * @param {Array} params.messages
 * @param {Array} [params.tools]
 * @param {AbortSignal} [params.signal]
 */
export async function chatCompletion({ settings, messages, tools = null, signal = undefined }) {
  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  const endpoint = baseUrl.endsWith('/chat/completions')
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  const payload = {
    model: (settings.model || DEFAULT_SETTINGS.model).trim(),
    messages,
    stream: false,
    temperature: Number.isFinite(Number(settings.temperature)) ? Number(settings.temperature) : 0.3,
    max_tokens: Number.isFinite(Number(settings.maxTokens)) ? Number(settings.maxTokens) : 2048
  };

  if (tools && tools.length > 0 && settings.toolMode !== 'json_fallback') {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: buildHeaders(settings.apiKey),
    body: JSON.stringify(payload),
    signal
  });

  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }

  const data = await parseApiResponse(response);
  const choice = data?.choices?.[0];
  if (!choice) {
    throw new Error('Invalid API response: missing choices[0].');
  }

  const message = choice.message || {};
  const content = typeof message.content === 'string' ? message.content : '';
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  return {
    content,
    toolCalls,
    finishReason: choice.finish_reason || null,
    usage: data.usage || null,
    raw: data
  };
}

/**
 * Parse a JSON tool call from plain text when using json_fallback mode
 * or when a custom model outputs JSON instead of native tool_calls.
 * Expected shape: {"tool": "click_element", "arguments": {"id": 3}}
 * @param {string} text
 * @returns {{ id: string, name: string, arguments: Object } | null}
 */
export function parseFallbackToolCall(text) {
  if (!text) return null;

  const candidates = [];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRegex.exec(text)) !== null) {
    candidates.push(match[1].trim());
  }

  // Also try extracting outermost JSON object if no fenced block worked
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1).trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.tool === 'string') {
        return {
          id: `fallback_${Date.now()}`,
          name: parsed.tool.trim(),
          arguments: parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {}
        };
      }
      if (parsed && typeof parsed.name === 'string' && parsed.arguments) {
        return {
          id: `fallback_${Date.now()}`,
          name: parsed.name.trim(),
          arguments: parsed.arguments
        };
      }
    } catch {
      // Ignore invalid JSON candidate
    }
  }
  return null;
}

/**
 * Fetch available models from GET {baseUrl}/models
 * @param {Object} params
 * @param {string} params.baseUrl
 * @param {string} params.apiKey
 * @returns {Promise<string[]>}
 */
export async function fetchModels({ baseUrl, apiKey }) {
  const normalized = normalizeBaseUrl(baseUrl).replace(/\/chat\/completions$/, '');
  const endpoint = `${normalized}/models`;

  const response = await fetch(endpoint, {
    method: 'GET',
    headers: buildHeaders(apiKey)
  });

  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }

  const data = await parseApiResponse(response);
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return list
    .map((item) => (typeof item === 'string' ? item : item?.id || item?.name))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Test API connection and model availability.
 * @param {Object} settings
 * @returns {Promise<{ ok: boolean, latencyMs: number, reply: string }>}
 */
export async function testConnection(settings) {
  const started = Date.now();
  const res = await chatCompletion({
    settings: { ...settings, maxTokens: 32, temperature: 0 },
    messages: [
      { role: 'user', content: 'Reply with OK.' }
    ]
  });
  return {
    ok: true,
    latencyMs: Date.now() - started,
    reply: res.content || '(empty reply)'
  };
}

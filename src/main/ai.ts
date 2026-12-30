import type { EvaSettings, TestResult, ToolCall, ToolDef } from '../shared/types';

/**
 * Unified LLM interface over OpenAI, Anthropic, Ollama (local) and any
 * OpenAI-compatible endpoint. Handles streaming + tool calling and
 * normalizes everything to a single shape for the agent loop.
 */

export interface InternalMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  image?: string; // data URL
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface ChatRequest {
  messages: InternalMsg[];
  tools: ToolDef[];
  signal?: AbortSignal;
  onToken?: (text: string) => void;
}

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function chat(settings: EvaSettings, req: ChatRequest): Promise<ChatResponse> {
  switch (settings.provider) {
    case 'anthropic':
      return anthropicChat(settings, req);
    case 'ollama':
      return ollamaChat(settings, req);
    case 'openai':
    case 'custom':
    default:
      return openAiChat(settings, req);
  }
}

export async function testConnection(settings: EvaSettings): Promise<TestResult> {
  try {
    const res = await chat(settings, {
      messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      tools: [],
    });
    return { ok: true, message: `Connected. Model replied: “${res.text.slice(0, 60)}”` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function baseUrl(settings: EvaSettings): string {
  return settings.baseUrl.replace(/\/+$/, '');
}

function dataUrlToBase64(dataUrl: string): { mediaType: string; data: string } {
  const m = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m) return { mediaType: 'image/png', data: dataUrl };
  return { mediaType: m[1] || 'image/png', data: m[3] };
}

async function readSse(
  res: Response,
  onEvent: (event: string, data: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!res.body) throw new Error('Empty response body from provider.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  const flush = () => {
    if (buffer.trim()) onEvent(event, buffer.trim());
    buffer = '';
    event = '';
  };
  for (;;) {
    if (signal?.aborted) throw new Error('Aborted.');
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) {
        flush();
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        buffer += line + '\n';
      }
    }
  }
  flush();
}

async function readNdjson(
  res: Response,
  onLine: (obj: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!res.body) throw new Error('Empty response body from provider.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    if (signal?.aborted) throw new Error('Aborted.');
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) onLine(JSON.parse(line));
    }
  }
  if (buffer.trim()) onLine(JSON.parse(buffer.trim()));
}

// ---------------------------------------------------------------------------
// OpenAI-compatible (OpenAI + custom)
// ---------------------------------------------------------------------------

function openAiTools(tools: ToolDef[]) {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function openAiMessages(messages: InternalMsg[]): Record<string, unknown>[] {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      };
    }
    if (m.image) {
      return {
        role: m.role,
        content: [
          { type: 'text', text: m.content },
          { type: 'image_url', image_url: { url: m.image } },
        ],
      };
    }
    return { role: m.role, content: m.content };
  });
}

async function openAiChat(settings: EvaSettings, req: ChatRequest): Promise<ChatResponse> {
  const res = await fetch(`${baseUrl(settings)}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: settings.model,
      messages: openAiMessages(req.messages),
      tools: req.tools.length ? openAiTools(req.tools) : undefined,
      tool_choice: req.tools.length ? 'auto' : undefined,
      stream: true,
    }),
    signal: req.signal,
  });
  if (!res.ok) throw new Error(`Provider error (${res.status}): ${(await res.text()).slice(0, 500)}`);

  let text = '';
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();

  await readSse(
    res,
    (_event, data) => {
      if (data === '[DONE]') return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(data);
      } catch {
        return;
      }
      const choice = (obj.choices as Record<string, unknown>[] | undefined)?.[0];
      const delta = (choice?.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        req.onToken?.(delta.content);
      }
      const tcs = delta.tool_calls as Record<string, unknown>[] | undefined;
      if (tcs) {
        for (const tc of tcs) {
          const idx = (tc.index as number) ?? 0;
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          const cur = toolAcc.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = String(tc.id);
          if (fn.name) cur.name = String(fn.name);
          if (fn.arguments) cur.args += String(fn.arguments);
          toolAcc.set(idx, cur);
        }
      }
    },
    req.signal,
  );

  const toolCalls: ToolCall[] = [...toolAcc.values()]
    .filter((t) => t.name)
    .map((t, i) => {
      let args: Record<string, unknown> = {};
      try {
        args = t.args ? JSON.parse(t.args) : {};
      } catch {
        args = {};
      }
      return { id: t.id || `call_${i}`, name: t.name, args };
    });
  return { text, toolCalls };
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

function anthropicTools(tools: ToolDef[]) {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

function anthropicMessages(messages: InternalMsg[]): { system?: string; msgs: Record<string, unknown>[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const msgs: Record<string, unknown>[] = [];

  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      msgs.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }],
      });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const content: Record<string, unknown>[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
      }
      msgs.push({ role: 'assistant', content });
      continue;
    }
    if (m.image) {
      const { mediaType, data } = dataUrlToBase64(m.image);
      msgs.push({
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
          { type: 'text', text: m.content },
        ],
      });
      continue;
    }
    msgs.push({ role: m.role, content: m.content });
  }
  return { system: system || undefined, msgs };
}

async function anthropicChat(settings: EvaSettings, req: ChatRequest): Promise<ChatResponse> {
  const { system, msgs } = anthropicMessages(req.messages);
  const res = await fetch(`${baseUrl(settings)}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': settings.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: settings.model,
      max_tokens: 4096,
      system,
      messages: msgs,
      tools: req.tools.length ? anthropicTools(req.tools) : undefined,
      stream: true,
    }),
    signal: req.signal,
  });
  if (!res.ok) throw new Error(`Provider error (${res.status}): ${(await res.text()).slice(0, 500)}`);

  let text = '';
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();

  await readSse(
    res,
    (event, data) => {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(data);
      } catch {
        return;
      }
      if (event === 'content_block_start') {
        const block = (obj.content_block ?? {}) as Record<string, unknown>;
        if (block.type === 'tool_use') {
          toolAcc.set(obj.index as number, {
            id: String(block.id ?? ''),
            name: String(block.name ?? ''),
            args: '',
          });
        }
      } else if (event === 'content_block_delta') {
        const delta = (obj.delta ?? {}) as Record<string, unknown>;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          text += delta.text;
          req.onToken?.(delta.text);
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const cur = toolAcc.get(obj.index as number);
          if (cur) cur.args += delta.partial_json;
        }
      }
    },
    req.signal,
  );

  const toolCalls: ToolCall[] = [...toolAcc.values()]
    .filter((t) => t.name)
    .map((t, i) => {
      let args: Record<string, unknown> = {};
      try {
        args = t.args ? JSON.parse(t.args) : {};
      } catch {
        args = {};
      }
      return { id: t.id || `toolu_${i}`, name: t.name, args };
    });
  return { text, toolCalls };
}

// ---------------------------------------------------------------------------
// Ollama (local)
// ---------------------------------------------------------------------------

function ollamaMessages(messages: InternalMsg[]): Record<string, unknown>[] {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', content: m.content, tool_name: m.toolName };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content,
        tool_calls: m.toolCalls.map((tc) => ({ function: { name: tc.name, arguments: tc.args } })),
      };
    }
    const msg: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.image) msg.images = [dataUrlToBase64(m.image).data];
    return msg;
  });
}

async function ollamaChat(settings: EvaSettings, req: ChatRequest): Promise<ChatResponse> {
  const res = await fetch(`${baseUrl(settings)}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.model,
      messages: ollamaMessages(req.messages),
      tools: req.tools.length ? openAiTools(req.tools) : undefined,
      stream: true,
    }),
    signal: req.signal,
  });
  if (!res.ok) throw new Error(`Ollama error (${res.status}): ${(await res.text()).slice(0, 500)}`);

  let text = '';
  const toolCalls: ToolCall[] = [];

  await readNdjson(
    res,
    (obj) => {
      const message = (obj.message ?? {}) as Record<string, unknown>;
      if (typeof message.content === 'string' && message.content) {
        text += message.content;
        req.onToken?.(message.content);
      }
      const tcs = message.tool_calls as Record<string, unknown>[] | undefined;
      if (tcs) {
        for (const tc of tcs) {
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          toolCalls.push({
            id: `ollama_${toolCalls.length}`,
            name: String(fn.name ?? ''),
            args: (fn.arguments as Record<string, unknown>) ?? {},
          });
        }
      }
    },
    req.signal,
  );
  return { text, toolCalls: toolCalls.filter((t) => t.name) };
}

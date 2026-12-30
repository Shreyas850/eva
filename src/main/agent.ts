import type { AgentEvent, EvaSettings, ToolCall } from '../shared/types';
import { chat, type InternalMsg } from './ai';
import { memory } from './memory';
import { captureScreen } from './screen';
import { executeTool, toolsFor } from './tools';

const MAX_STEPS = 12;

export interface AgentDeps {
  settings: () => EvaSettings;
  emit: (event: AgentEvent) => void;
  confirm: (call: ToolCall, description: string) => Promise<boolean>;
  speak: (text: string) => Promise<void>;
}

function systemPrompt(settings: EvaSettings, notesContext: string, hasScreenshot: boolean): string {
  const lines = [
    'You are Eva, a helpful desktop assistant. You talk to the user while they work.',
    '',
    '## Ground rules',
    '- The user\'s notes are the SOURCE OF TRUTH. When notes context is provided below, prefer it over your general knowledge. If notes contradict what you would otherwise say, follow the notes and mention which note you used.',
    '- Be concise and conversational. The user hears you out loud, so keep spoken replies short (1–3 sentences) unless they ask for detail.',
    '- You can see the user\'s screen and act on it with tools. When asked to do something visual ("click that", "where is X"), take a screenshot first, then point/draw/click.',
    '- Coordinates for screen tools are normalized 0–1000 (0,0 = top-left, 1000,1000 = bottom-right of the primary display).',
    '- Never take destructive or irreversible actions without the user\'s explicit confirmation (the system will ask them).',
    '- If a tool result says the user denied an action, do not retry it. Explain what you were trying to do and ask how to proceed.',
    '- If you cannot do something, say so plainly and suggest an alternative.',
  ];

  if (notesContext) {
    lines.push('', '## User\'s notes (source of truth)', notesContext);
  } else if (settings.memoryEnabled) {
    lines.push('', '## User\'s notes', '(No relevant notes were found for this request. Answer from general knowledge, but say so if the answer might depend on the user\'s own context.)');
  }

  if (hasScreenshot) {
    lines.push('', 'A screenshot of the user\'s current screen is attached to this message.');
  }

  return lines.join('\n');
}

/**
 * Run one user turn: build context (notes + screenshot), call the model,
 * execute any tool calls (with confirmation), and stream events back.
 */
export async function runTurn(
  userText: string,
  history: InternalMsg[],
  deps: AgentDeps,
  signal: AbortSignal,
): Promise<{ reply: string; history: InternalMsg[] }> {
  const settings = deps.settings();
  const { emit } = deps;

  // 1. Gather context: notes (source of truth) + screenshot.
  let notesContext = '';
  if (settings.memoryEnabled) {
    const chunks = memory.search(userText, settings.memoryTopK);
    notesContext = memory.formatContext(chunks);
  }

  let screenshot: string | undefined;
  if (settings.screenVision) {
    try {
      emit({ type: 'status', status: 'Looking at your screen…' });
      screenshot = (await captureScreen()).dataUrl;
    } catch (err) {
      console.error('[agent] screenshot failed', err);
    }
  }

  const messages: InternalMsg[] = [
    ...history,
    { role: 'system', content: systemPrompt(settings, notesContext, !!screenshot) },
    { role: 'user', content: userText, image: screenshot },
  ];

  const tools = toolsFor(settings);
  let reply = '';

  for (let step = 0; step < MAX_STEPS; step++) {
    if (signal.aborted) throw new Error('Aborted.');

    emit({ type: 'status', status: step === 0 ? 'Thinking…' : `Working… (step ${step + 1})` });

    const res = await chat(settings, {
      messages,
      tools,
      signal,
      onToken: (t) => emit({ type: 'token', text: t }),
    });

    if (res.text) reply = res.text;

    if (res.toolCalls.length === 0) break;

    // Record the assistant turn with its tool calls, then run them.
    messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls });

    for (const call of res.toolCalls) {
      if (signal.aborted) throw new Error('Aborted.');
      emit({ type: 'tool', name: call.name, args: call.args, phase: 'start' });
      const result = await executeTool(call, settings, deps.confirm, deps.speak);
      const denied = result.startsWith('The user denied');
      emit({ type: 'tool', name: call.name, args: call.args, phase: denied ? 'denied' : 'done', result });
      messages.push({ role: 'tool', content: result, toolCallId: call.id, toolName: call.name });

      // If the model took a screenshot, the next call can see it — but our
      // screenshot tool returns text only. Re-attach a fresh screenshot so
      // the model can actually see the result of its actions.
      if (call.name === 'screenshot' && settings.screenVision) {
        try {
          const fresh = (await captureScreen()).dataUrl;
          messages.push({ role: 'user', content: 'Here is the screenshot you requested:', image: fresh });
        } catch {
          // ignore
        }
      }
    }
  }

  emit({ type: 'final', text: reply });
  return { reply, history: messages.slice(0, -2) };
}

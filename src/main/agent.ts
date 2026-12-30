import type { AgentEvent, EvaSettings, ToolCall } from '../shared/types';
import { chat, type InternalMsg } from './ai';
import { memory } from './memory';
import { captureScreen } from './screen';
import { describeTool, executeTool, toolsFor } from './tools';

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
    if (settings.semanticMemory) await memory.prepareQuery(userText);
    const chunks = memory.search(userText, settings.memoryTopK);
    notesContext = memory.formatContext(chunks);
  }

  // Workflow shortcut: exact trigger phrase runs the workflow directly.
  const wf = settings.workflows.find(
    (w) => w.trigger && userText.trim().toLowerCase() === w.trigger.toLowerCase(),
  );
  if (wf) {
    emit({ type: 'status', status: `Running workflow "${wf.name}"…` });
    const result = await executeTool(
      { id: `wf-${Date.now()}`, name: 'run_workflow', args: { name: wf.name } },
      settings,
      deps.confirm,
      deps.speak,
    );
    emit({ type: 'final', text: result });
    return { reply: result, history };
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

    // Plan mode: approve the whole batch of state-changing actions once.
    if (settings.planMode && settings.requireConfirmation && res.toolCalls.length > 1) {
      const plan = res.toolCalls.map((c, i) => `${i + 1}. ${describeTool(c)}`).join('\n');
      const approved = await deps.confirm(
        { id: `plan-${Date.now()}`, name: 'plan', args: {} },
        `Eva wants to do ${res.toolCalls.length} things:\n${plan}`,
      );
      if (!approved) {
        messages.push({
          role: 'tool',
          content: 'The user denied the whole plan. Do not execute any of it; ask how they would like to proceed.',
          toolCallId: res.toolCalls[0].id,
          toolName: res.toolCalls[0].name,
        });
        continue;
      }
      // Plan approved — run steps without re-asking each one.
      for (const call of res.toolCalls) {
        if (signal.aborted) throw new Error('Aborted.');
        emit({ type: 'tool', name: call.name, args: call.args, phase: 'start' });
        const result = await executeTool(
          call,
          { ...settings, requireConfirmation: false },
          deps.confirm,
          deps.speak,
        );
        emit({ type: 'tool', name: call.name, args: call.args, phase: 'done', result });
        messages.push({ role: 'tool', content: result, toolCallId: call.id, toolName: call.name });
      }
      continue;
    }

    for (const call of res.toolCalls) {
      if (signal.aborted) throw new Error('Aborted.');
      emit({ type: 'tool', name: call.name, args: call.args, phase: 'start' });
      const result = await executeTool(call, settings, deps.confirm, deps.speak);
      const denied = result.startsWith('The user denied');
      emit({ type: 'tool', name: call.name, args: call.args, phase: denied ? 'denied' : 'done', result });
      messages.push({ role: 'tool', content: result, toolCallId: call.id, toolName: call.name });

      // Re-attach a fresh screenshot after screenshots AND after actions
      // (click/type/key/scroll/command) so the model can verify the result
      // of what it just did and self-correct if needed.
      const VERIFY_AFTER = new Set(['screenshot', 'click', 'type_text', 'press_key', 'scroll', 'run_command', 'open_app', 'run_workflow']);
      if (VERIFY_AFTER.has(call.name) && settings.screenVision) {
        try {
          const fresh = (await captureScreen()).dataUrl;
          messages.push({
            role: 'user',
            content:
              call.name === 'screenshot'
                ? 'Here is the screenshot you requested:'
                : `Here is the screen after "${call.name}" — verify it had the intended effect before continuing:`,
            image: fresh,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  emit({ type: 'final', text: reply });
  return { reply, history: messages.slice(0, -2) };
}

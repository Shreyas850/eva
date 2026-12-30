import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { clipboard, shell } from 'electron';
import type { EvaSettings, ToolCall, ToolDef } from '../shared/types';
import { logAudit } from './audit';
import { memory } from './memory';
import { captureScreen, listDisplays } from './screen';
import { click, moveMouse, pressKey, scroll, typeText } from './input';
import { draw, clearOverlay } from './overlay';

/**
 * Tools Eva can call. Every tool has a risk level:
 *  - "safe"    → runs immediately (read-only, drawing, speaking)
 *  - "confirm" → asks the user first when `requireConfirmation` is on
 *                (anything that changes state: clicking, typing, opening things)
 *
 * Coordinates are normalized 0–1000 across the primary display.
 */

const coord = { type: 'number', minimum: 0, maximum: 1000 };

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'screenshot',
    description:
      'Take a screenshot of the current screen so you can see what the user is looking at. Call this when you need visual context before acting. Optional "display" index for multi-monitor setups (see list_displays).',
    parameters: {
      type: 'object',
      properties: { display: { type: 'number', description: 'Display index (0 = first). Omit for primary.' } },
    },
    risk: 'safe',
    feature: 'screenVision',
  },
  {
    name: 'search_notes',
    description:
      'Search the user\'s notes folder (their source of truth) for relevant information. Always search before answering questions about the user\'s projects, preferences, or past decisions.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What to search for' } },
      required: ['query'],
    },
    risk: 'safe',
    feature: 'memoryEnabled',
  },
  {
    name: 'point_at',
    description:
      'Show a pulsing marker on screen at a location to draw the user\'s attention to it. Coordinates 0–1000.',
    parameters: {
      type: 'object',
      properties: {
        x: { ...coord, description: 'Horizontal position 0–1000' },
        y: { ...coord, description: 'Vertical position 0–1000' },
      },
      required: ['x', 'y'],
    },
    risk: 'safe',
    feature: 'drawing',
  },
  {
    name: 'draw_arrow',
    description: 'Draw an arrow on screen between two points. Coordinates 0–1000.',
    parameters: {
      type: 'object',
      properties: {
        x1: { ...coord }, y1: { ...coord }, x2: { ...coord }, y2: { ...coord },
        color: { type: 'string', description: 'CSS color, e.g. "#ff5c5c"' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
    risk: 'safe',
    feature: 'drawing',
  },
  {
    name: 'draw_circle',
    description: 'Draw a circle on screen around a point. Coordinates 0–1000.',
    parameters: {
      type: 'object',
      properties: {
        x: { ...coord }, y: { ...coord },
        radius: { type: 'number', description: 'Radius in normalized units (0–1000)' },
        color: { type: 'string' },
      },
      required: ['x', 'y', 'radius'],
    },
    risk: 'safe',
    feature: 'drawing',
  },
  {
    name: 'highlight',
    description: 'Highlight an area on screen with a translucent glow. Coordinates 0–1000.',
    parameters: {
      type: 'object',
      properties: {
        x: { ...coord }, y: { ...coord },
        radius: { type: 'number' },
        color: { type: 'string' },
      },
      required: ['x', 'y', 'radius'],
    },
    risk: 'safe',
    feature: 'drawing',
  },
  {
    name: 'clear_overlay',
    description: 'Clear all drawings and markers from the screen.',
    parameters: { type: 'object', properties: {} },
    risk: 'safe',
    feature: 'drawing',
  },
  {
    name: 'speak',
    description: 'Speak text out loud using text-to-speech. Use for short spoken summaries.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    risk: 'safe',
  },
  {
    name: 'move_mouse',
    description: 'Move the mouse cursor to a position. Coordinates 0–1000.',
    parameters: {
      type: 'object',
      properties: { x: { ...coord }, y: { ...coord } },
      required: ['x', 'y'],
    },
    risk: 'confirm',
    feature: 'screenControl',
  },
  {
    name: 'click',
    description: 'Click at a position (or at the current cursor position if no coordinates given). Coordinates 0–1000.',
    parameters: {
      type: 'object',
      properties: {
        x: { ...coord }, y: { ...coord },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
      },
    },
    risk: 'confirm',
    feature: 'screenControl',
  },
  {
    name: 'type_text',
    description: 'Type text as if from the keyboard, into the currently focused field.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    risk: 'confirm',
    feature: 'screenControl',
  },
  {
    name: 'press_key',
    description: 'Press a single key, e.g. "Enter", "Escape", "Tab", "Space", "Backspace", "F5".',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
    risk: 'confirm',
    feature: 'screenControl',
  },
  {
    name: 'scroll',
    description: 'Scroll the view up/down/left/right by a number of steps.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number', description: 'Number of scroll steps (default 5)' },
      },
      required: ['direction'],
    },
    risk: 'confirm',
    feature: 'screenControl',
  },
  {
    name: 'open_url',
    description: 'Open a URL in the default browser.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    risk: 'confirm',
  },
  {
    name: 'open_app',
    description: 'Open an application by name (e.g. "Spotify", "Visual Studio Code", "Calculator").',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
    risk: 'confirm',
  },
  {
    name: 'remember',
    description:
      'Permanently remember a fact by appending it to eva-memory.md in the user\'s notes folder. Use when the user says "remember that…".',
    parameters: {
      type: 'object',
      properties: { fact: { type: 'string', description: 'The fact to remember, in one sentence' } },
      required: ['fact'],
    },
    risk: 'confirm',
    feature: 'memoryEnabled',
  },
  {
    name: 'read_file',
    description:
      'Read a text/markdown file from the user\'s notes folder (path relative to the notes folder). Use to read a whole note when search snippets are not enough.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path inside the notes folder, e.g. "projects/aurora.md"' } },
      required: ['path'],
    },
    risk: 'safe',
    feature: 'memoryEnabled',
  },
  {
    name: 'clipboard_read',
    description: 'Read the current clipboard text.',
    parameters: { type: 'object', properties: {} },
    risk: 'safe',
  },
  {
    name: 'clipboard_write',
    description: 'Write text to the clipboard.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    risk: 'confirm',
  },
  {
    name: 'web_fetch',
    description: 'Fetch a web page (http/https) and return its readable text. Use for looking something up online.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    risk: 'safe',
  },
  {
    name: 'run_command',
    description:
      'Run a short shell command and return its output. For simple, non-destructive tasks (e.g. "git status", "ls"). Destructive commands are refused.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    risk: 'confirm',
  },
  {
    name: 'list_displays',
    description: 'List connected displays (index, size, which is primary) before capturing a non-primary screen.',
    parameters: { type: 'object', properties: {} },
    risk: 'safe',
    feature: 'screenVision',
  },
  {
    name: 'list_workflows',
    description: 'List the user\'s saved workflows (named multi-step routines) and their trigger phrases.',
    parameters: { type: 'object', properties: {} },
    risk: 'safe',
  },
  {
    name: 'run_workflow',
    description: 'Run a saved workflow by name or trigger phrase. Each state-changing step still asks for confirmation unless pre-approved.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Workflow name or trigger phrase' } },
      required: ['name'],
    },
    risk: 'confirm',
  },
];

export function toolsFor(settings: EvaSettings): ToolDef[] {
  return TOOL_DEFS.filter((t) => !t.feature || settings[t.feature]);
}

export function describeTool(call: ToolCall): string {
  const a = call.args;
  switch (call.name) {
    case 'click':
      return a.x !== undefined ? `Click at (${a.x}, ${a.y})` : `Click (${a.button ?? 'left'})`;
    case 'move_mouse':
      return `Move mouse to (${a.x}, ${a.y})`;
    case 'type_text':
      return `Type “${String(a.text ?? '').slice(0, 80)}”`;
    case 'press_key':
      return `Press ${a.key}`;
    case 'scroll':
      return `Scroll ${a.direction} ×${a.amount ?? 5}`;
    case 'open_url':
      return `Open ${a.url}`;
    case 'open_app':
      return `Open app “${a.name}”`;
    case 'remember':
      return `Remember: “${String(a.fact ?? '').slice(0, 80)}”`;
    case 'clipboard_write':
      return `Copy to clipboard: “${String(a.text ?? '').slice(0, 60)}”`;
    case 'run_command':
      return `Run command: ${String(a.command ?? '').slice(0, 100)}`;
    case 'run_workflow':
      return `Run workflow “${a.name}”`;
    default:
      return call.name;
  }
}

/** Commands Eva will never run, even with confirmation. */
const COMMAND_DENYLIST = [
  /\brm\s+(-[a-z]*f[a-z]*\s+)?\/(\s|$)/i,
  /\brm\s+-[a-z]*r[a-z]*f/i,
  /\bmkfs\b/i,
  /\bdd\s+.*of=\/dev\//i,
  /:\(\)\s*\{/, // fork bomb
  /\bshutdown\b|\breboot\b|\bpoweroff\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdel\s+\/[sq]/i,
  /\brmdir\s+\/s/i,
  />\s*\/dev\/sd/i,
  /\bchmod\s+-R\s+777\s+\//i,
  /\bcurl\b[^|]*\|\s*(sh|bash)/i,
  /\bwget\b[^|]*\|\s*(sh|bash)/i,
];

/**
 * Execute a tool. Returns a string result fed back to the model.
 * `confirm` is invoked for "confirm"-risk tools when confirmation is on;
 * it must resolve true for the action to run.
 */
export async function executeTool(
  call: ToolCall,
  settings: EvaSettings,
  confirm: (call: ToolCall, description: string) => Promise<boolean>,
  speak: (text: string) => Promise<void>,
): Promise<string> {
  const def = TOOL_DEFS.find((t) => t.name === call.name);
  if (!def) return `Error: unknown tool "${call.name}".`;

  let confirmed = false;
  const alwaysAllowed = settings.alwaysAllowTools.includes(call.name);
  if (def.risk === 'confirm' && settings.requireConfirmation && !alwaysAllowed) {
    confirmed = true;
    const ok = await confirm(call, describeTool(call));
    if (!ok) {
      const msg = `The user denied the action "${describeTool(call)}". Do not retry it; tell the user what you were trying to do.`;
      logAudit({ ts: Date.now(), tool: call.name, args: call.args, result: 'denied by user', confirmed });
      return msg;
    }
  }

  const a = call.args as Record<string, unknown>;
  try {
    const result = await executeInner(call, settings, confirm, speak, a);
    logAudit({ ts: Date.now(), tool: call.name, args: call.args, result: result.slice(0, 500), confirmed });
    return result;
  } catch (err) {
    const msg = `Error executing ${call.name}: ${err instanceof Error ? err.message : String(err)}`;
    logAudit({ ts: Date.now(), tool: call.name, args: call.args, result: msg, confirmed });
    return msg;
  }
}

async function executeInner(
  call: ToolCall,
  settings: EvaSettings,
  confirm: (call: ToolCall, description: string) => Promise<boolean>,
  speak: (text: string) => Promise<void>,
  a: Record<string, unknown>,
): Promise<string> {
  switch (call.name) {
      case 'screenshot': {
        const shot = await captureScreen(a.display !== undefined ? Number(a.display) : 0);
        return `Screenshot captured (${shot.width}×${shot.height}). You can now see the screen.`;
      }
      case 'search_notes': {
        if (settings.semanticMemory) await memory.prepareQuery(String(a.query ?? ''));
        const chunks = memory.search(String(a.query ?? ''), settings.memoryTopK);
        if (!chunks.length) return 'No relevant notes found.';
        return memory.formatContext(chunks);
      }
      case 'point_at':
        draw({ kind: 'point', x: Number(a.x), y: Number(a.y) });
        return 'Marker shown on screen.';
      case 'draw_arrow':
        draw({ kind: 'arrow', x1: Number(a.x1), y1: Number(a.y1), x2: Number(a.x2), y2: Number(a.y2), color: a.color as string | undefined });
        return 'Arrow drawn on screen.';
      case 'draw_circle':
        draw({ kind: 'circle', x: Number(a.x), y: Number(a.y), r: Number(a.radius), color: a.color as string | undefined });
        return 'Circle drawn on screen.';
      case 'highlight':
        draw({ kind: 'highlight', x: Number(a.x), y: Number(a.y), r: Number(a.radius), color: a.color as string | undefined });
        return 'Area highlighted on screen.';
      case 'clear_overlay':
        clearOverlay();
        return 'Overlay cleared.';
      case 'speak':
        await speak(String(a.text ?? ''));
        return 'Spoken aloud.';
      case 'move_mouse':
        await moveMouse(Number(a.x), Number(a.y));
        return 'Mouse moved.';
      case 'click':
        await click(
          a.x !== undefined ? Number(a.x) : undefined,
          a.y !== undefined ? Number(a.y) : undefined,
          (a.button as 'left' | 'right' | 'middle') ?? 'left',
        );
        return 'Clicked.';
      case 'type_text':
        await typeText(String(a.text ?? ''));
        return 'Text typed.';
      case 'press_key':
        await pressKey(String(a.key ?? ''));
        return `Pressed ${a.key}.`;
      case 'scroll':
        await scroll((a.direction as 'up' | 'down' | 'left' | 'right') ?? 'down', Number(a.amount ?? 5));
        return 'Scrolled.';
      case 'open_url': {
        const url = String(a.url ?? '');
        if (!/^https?:\/\//i.test(url)) return 'Error: only http(s) URLs can be opened.';
        await shell.openExternal(url);
        return `Opened ${url} in the browser.`;
      }
      case 'open_app': {
        const name = String(a.name ?? '').trim();
        if (!name) return 'Error: no app name given.';
        const blocked = settings.blockedApps.find(
          (b) => b && name.toLowerCase().includes(b.toLowerCase()),
        );
        if (blocked) return `Error: "${name}" is on the user's blocked-apps list and must not be opened.`;
        await openApp(name);
        return `Opening ${name}.`;
      }
      case 'remember': {
        const file = memory.remember(String(a.fact ?? ''));
        return `Remembered in ${file}. It is now part of the user's notes (source of truth).`;
      }
      case 'read_file': {
        const folder = memory.folderPath();
        if (!folder) return 'Error: no notes folder configured.';
        const rel = String(a.path ?? '');
        if (isAbsolute(rel)) return 'Error: path must be relative to the notes folder.';
        const full = resolve(join(folder, rel));
        if (!full.startsWith(resolve(folder))) return 'Error: path escapes the notes folder.';
        if (!['.md', '.markdown', '.txt'].includes(extname(full).toLowerCase())) {
          return 'Error: only .md/.txt files can be read.';
        }
        if (!existsSync(full)) return `Error: file not found: ${rel}`;
        const text = readFileSync(full, 'utf8');
        return text.slice(0, 12000);
      }
      case 'clipboard_read':
        return clipboard.readText() || '(clipboard is empty)';
      case 'clipboard_write':
        clipboard.writeText(String(a.text ?? ''));
        return 'Copied to clipboard.';
      case 'web_fetch': {
        const url = String(a.url ?? '');
        if (!/^https?:\/\//i.test(url)) return 'Error: only http(s) URLs can be fetched.';
        const res = await fetch(url, { headers: { 'User-Agent': 'Eva/0.2' } });
        if (!res.ok) return `Error: fetch failed (${res.status}).`;
        const html = await res.text();
        const text = html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        return text.slice(0, 8000);
      }
      case 'run_command': {
        const command = String(a.command ?? '').trim();
        if (!command) return 'Error: no command given.';
        if (COMMAND_DENYLIST.some((re) => re.test(command))) {
          return 'Error: that command is on Eva\'s denylist (destructive) and was refused.';
        }
        const out = await new Promise<string>((resolvePromise, rejectPromise) => {
          exec(command, { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
            if (err && !stdout && !stderr) rejectPromise(err);
            else resolvePromise(`${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`.trim() || '(no output)');
          });
        });
        return out.slice(0, 6000);
      }
      case 'list_displays':
        return JSON.stringify(listDisplays(), null, 2);
      case 'list_workflows': {
        if (!settings.workflows.length) return 'No workflows saved yet. The user can add them in Settings → Features & safety.';
        return settings.workflows
          .map((w) => `- "${w.name}" (trigger: "${w.trigger}") — ${w.steps.length} step(s)`)
          .join('\n');
      }
      case 'run_workflow': {
        const query = String(a.name ?? '').toLowerCase().trim();
        const wf = settings.workflows.find(
          (w) => w.name.toLowerCase() === query || w.trigger.toLowerCase() === query,
        );
        if (!wf) return `Error: no workflow matches "${a.name}". Use list_workflows to see what's available.`;
        const log: string[] = [`Running workflow "${wf.name}" (${wf.steps.length} steps):`];
        for (const [i, step] of wf.steps.entries()) {
          const stepCall: ToolCall = { id: `${call.id}-step-${i}`, name: step.tool, args: step.args ?? {} };
          const r = await executeTool(stepCall, settings, confirm, speak);
          log.push(`${i + 1}. ${step.tool}: ${r.slice(0, 200)}`);
          if (r.startsWith('The user denied')) {
            log.push('Workflow stopped (user denied a step).');
            break;
          }
        }
        return log.join('\n');
      }
      default:
        return `Error: unhandled tool "${call.name}".`;
  }
}

function openApp(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cmd =
      process.platform === 'darwin'
        ? `open -a ${JSON.stringify(name)}`
        : process.platform === 'win32'
          ? `start "" ${JSON.stringify(name)}`
          : `xdg-open ${JSON.stringify(name)}`;
    exec(cmd, (err) => (err ? reject(err) : resolve()));
  });
}

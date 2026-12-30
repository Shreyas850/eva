import { exec } from 'node:child_process';
import { shell } from 'electron';
import type { EvaSettings, ToolCall, ToolDef } from '../shared/types';
import { memory } from './memory';
import { captureScreen } from './screen';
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
      'Take a screenshot of the current screen so you can see what the user is looking at. Call this when you need visual context before acting.',
    parameters: { type: 'object', properties: {} },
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
    default:
      return call.name;
  }
}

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

  if (def.risk === 'confirm' && settings.requireConfirmation) {
    const ok = await confirm(call, describeTool(call));
    if (!ok) return `The user denied the action "${describeTool(call)}". Do not retry it; tell the user what you were trying to do.`;
  }

  const a = call.args as Record<string, unknown>;
  try {
    switch (call.name) {
      case 'screenshot': {
        const shot = await captureScreen();
        return `Screenshot captured (${shot.width}×${shot.height}). You can now see the screen.`;
      }
      case 'search_notes': {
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
        await openApp(name);
        return `Opening ${name}.`;
      }
      default:
        return `Error: unhandled tool "${call.name}".`;
    }
  } catch (err) {
    return `Error executing ${call.name}: ${err instanceof Error ? err.message : String(err)}`;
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

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { toPixels } from './screen';

/**
 * Mouse & keyboard control using only built-in OS tools — no native modules,
 * so `npm install` and packaging always work:
 *  - macOS:  osascript (System Events) for click/type/key,
 *            Python Quartz (ships with macOS) for mouse-move/scroll.
 *            Requires Accessibility permission for Eva.
 *  - Windows: PowerShell + user32 P/Invoke (built in).
 *  - Linux:  xdotool (install via your package manager).
 */

const run = promisify(execFile);

function exec(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return run(cmd, args, { timeout: 15000 });
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

function osaEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function macClick(x: number, y: number, button: string): Promise<void> {
  const btn = button === 'right' ? 'right button' : button === 'middle' ? 'middle button' : 'left button';
  await exec('osascript', [
    '-e',
    `tell application "System Events" to click ${btn} at {${x}, ${y}}`,
  ]);
}

async function macType(text: string): Promise<void> {
  await exec('osascript', [
    '-e',
    `tell application "System Events" to keystroke "${osaEscape(text)}"`,
  ]);
}

const MAC_KEYCODES: Record<string, number> = {
  ENTER: 36, RETURN: 36, ESCAPE: 53, ESC: 53, TAB: 48, SPACE: 49,
  BACKSPACE: 51, DELETE: 117, LEFT: 123, RIGHT: 124, DOWN: 125, UP: 126,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100,
  F9: 101, F10: 109, F11: 103, F12: 111, HOME: 115, END: 119,
  PAGEUP: 116, PAGEDOWN: 121,
};

async function macKey(key: string): Promise<void> {
  const k = key.toUpperCase();
  if (k.length === 1) {
    await exec('osascript', ['-e', `tell application "System Events" to keystroke "${osaEscape(key)}"`]);
    return;
  }
  const code = MAC_KEYCODES[k];
  if (code === undefined) throw new Error(`Unknown key: ${key}`);
  await exec('osascript', ['-e', `tell application "System Events" to key code ${code}`]);
}

async function macMove(x: number, y: number): Promise<void> {
  // Python Quartz ships with macOS and can move the cursor directly.
  const script = [
    'import Quartz',
    `e = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (${x}, ${y}), Quartz.kCGMouseButtonLeft)`,
    'Quartz.CGEventPost(Quartz.kCGHIDEventTap, e)',
  ].join('; ');
  await exec('/usr/bin/python3', ['-c', script]);
}

async function macScroll(direction: 'up' | 'down' | 'left' | 'right', amount: number): Promise<void> {
  const dy = direction === 'down' ? amount * 3 : direction === 'up' ? -amount * 3 : 0;
  const dx = direction === 'right' ? amount * 3 : direction === 'left' ? -amount * 3 : 0;
  const script = [
    'import Quartz',
    `e = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitLine, 2, ${dy}, ${dx})`,
    'Quartz.CGEventPost(Quartz.kCGHIDEventTap, e)',
  ].join('; ');
  await exec('/usr/bin/python3', ['-c', script]);
}

// ---------------------------------------------------------------------------
// Windows (PowerShell + user32)
// ---------------------------------------------------------------------------

const WIN_PS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EvaInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public U u; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public UIntPtr dwExtraInfo; }
}
"@
`;

async function winExec(body: string): Promise<void> {
  await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS + body]);
}

async function winMove(x: number, y: number): Promise<void> {
  await winExec(`[EvaInput]::SetCursorPos(${x}, ${y})`);
}

async function winClick(x: number | undefined, y: number | undefined, button: string): Promise<void> {
  const down = button === 'right' ? 0x0008 : button === 'middle' ? 0x0020 : 0x0002;
  const up = button === 'right' ? 0x0010 : button === 'middle' ? 0x0040 : 0x0004;
  const move = x !== undefined && y !== undefined ? `[EvaInput]::SetCursorPos(${x}, ${y}); ` : '';
  await winExec(`${move}[EvaInput]::mouse_event(${down}, 0, 0, 0, [UIntPtr]::Zero); [EvaInput]::mouse_event(${up}, 0, 0, 0, [UIntPtr]::Zero)`);
}

async function winType(text: string): Promise<void> {
  // SendInput with KEYEVENTF_UNICODE for reliable unicode typing.
  const escaped = text.replace(/'/g, "''");
  const body = `
$text = '${escaped}'
$inputs = @()
foreach ($ch in $text.ToCharArray()) {
  $code = [int]$ch
  $down = New-Object EvaInput+INPUT
  $down.type = 0
  $down.u.ki.wVk = 0
  $down.u.ki.wScan = $code
  $down.u.ki.dwFlags = 0x0004
  $up = New-Object EvaInput+INPUT
  $up.type = 0
  $up.u.ki.wVk = 0
  $up.u.ki.wScan = $code
  $up.u.ki.dwFlags = 0x0006
  $inputs += $down, $up
}
[EvaInput]::SendInput([uint32]$inputs.Count, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
`;
  await winExec(body);
}

const WIN_VK: Record<string, number> = {
  ENTER: 0x0d, RETURN: 0x0d, ESCAPE: 0x1b, ESC: 0x1b, TAB: 0x09, SPACE: 0x20,
  BACKSPACE: 0x08, DELETE: 0x2e, LEFT: 0x25, RIGHT: 0x27, DOWN: 0x28, UP: 0x26,
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75, F7: 0x76,
  F8: 0x77, F9: 0x78, F10: 0x79, F11: 0x7a, F12: 0x7b, HOME: 0x24, END: 0x23,
  PAGEUP: 0x21, PAGEDOWN: 0x22,
};

async function winKey(key: string): Promise<void> {
  const k = key.toUpperCase();
  if (k.length === 1) {
    await winType(key);
    return;
  }
  const vk = WIN_VK[k];
  if (vk === undefined) throw new Error(`Unknown key: ${key}`);
  await winExec(`[EvaInput]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero); [EvaInput]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)`);
}

async function winScroll(direction: 'up' | 'down' | 'left' | 'right', amount: number): Promise<void> {
  const delta = direction === 'down' ? -120 * amount : direction === 'up' ? 120 * amount : 0;
  const hdelta = direction === 'right' ? 120 * amount : direction === 'left' ? -120 * amount : 0;
  const flag = hdelta !== 0 ? 0x0800 : 0x0800; // MOUSEEVENTF_HWHEEL / WHEEL
  await winExec(`[EvaInput]::mouse_event(${flag}, 0, 0, ${hdelta !== 0 ? hdelta : delta}, [UIntPtr]::Zero)`);
}

// ---------------------------------------------------------------------------
// Linux (xdotool)
// ---------------------------------------------------------------------------

const LINUX_KEYS: Record<string, string> = {
  ENTER: 'Return', RETURN: 'Return', ESCAPE: 'Escape', ESC: 'Escape', TAB: 'Tab',
  SPACE: 'space', BACKSPACE: 'BackSpace', DELETE: 'Delete', LEFT: 'Left', RIGHT: 'Right',
  DOWN: 'Down', UP: 'Up', HOME: 'Home', END: 'End', PAGEUP: 'Prior', PAGEDOWN: 'Next',
};

async function linuxKey(key: string): Promise<void> {
  const k = key.toUpperCase();
  if (k.length === 1) {
    await exec('xdotool', ['type', '--delay', '0', key]);
    return;
  }
  const name = LINUX_KEYS[k] ?? (/^F\d{1,2}$/.test(k) ? k : null);
  if (!name) throw new Error(`Unknown key: ${key}`);
  await exec('xdotool', ['key', name]);
}

async function linuxClick(x: number | undefined, y: number | undefined, button: string): Promise<void> {
  const btn = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
  const args = x !== undefined && y !== undefined ? ['mousemove', String(x), String(y), 'click', btn] : ['click', btn];
  await exec('xdotool', args);
}

async function linuxScroll(direction: 'up' | 'down' | 'left' | 'right', amount: number): Promise<void> {
  const btn = direction === 'up' ? '4' : direction === 'down' ? '5' : direction === 'left' ? '6' : '7';
  await exec('xdotool', ['click', '--repeat', String(Math.max(1, amount)), btn]);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function inputAvailable(): Promise<boolean> {
  return true; // platform-native: always available (Linux needs xdotool installed)
}

export async function moveMouse(nx: number, ny: number): Promise<void> {
  const { x, y } = toPixels(nx, ny);
  switch (process.platform) {
    case 'darwin':
      await macMove(x, y);
      return;
    case 'win32':
      await winMove(x, y);
      return;
    default:
      await exec('xdotool', ['mousemove', '--sync', String(x), String(y)]);
  }
}

export async function click(nx?: number, ny?: number, button: 'left' | 'right' | 'middle' = 'left'): Promise<void> {
  const p = nx !== undefined && ny !== undefined ? toPixels(nx, ny) : null;
  switch (process.platform) {
    case 'darwin':
      if (p) await macClick(p.x, p.y, button);
      else await exec('osascript', ['-e', 'tell application "System Events" to click']);
      return;
    case 'win32':
      await winClick(p?.x, p?.y, button);
      return;
    default:
      await linuxClick(p?.x, p?.y, button);
  }
}

export async function typeText(text: string): Promise<void> {
  switch (process.platform) {
    case 'darwin':
      await macType(text);
      return;
    case 'win32':
      await winType(text);
      return;
    default:
      await exec('xdotool', ['type', '--delay', '0', text]);
  }
}

export async function pressKey(key: string): Promise<void> {
  switch (process.platform) {
    case 'darwin':
      await macKey(key);
      return;
    case 'win32':
      await winKey(key);
      return;
    default:
      await linuxKey(key);
  }
}

export async function scroll(direction: 'up' | 'down' | 'left' | 'right', amount = 5): Promise<void> {
  switch (process.platform) {
    case 'darwin':
      await macScroll(direction, amount);
      return;
    case 'win32':
      await winScroll(direction, amount);
      return;
    default:
      await linuxScroll(direction, amount);
  }
}

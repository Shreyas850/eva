use std::process::Command;

/// Mouse & keyboard control using only built-in OS tools — no native
/// input crates, so builds stay simple on every platform:
///  - macOS:  osascript (System Events) + Python Quartz (ships with macOS)
///  - Windows: PowerShell + user32 P/Invoke
///  - Linux:  xdotool
/// Coordinates arrive as normalized 0–1000 and are mapped by screen.rs.

fn run(cmd: &str, args: &[&str]) -> Result<(), String> {
    let out = Command::new(cmd)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to run {cmd}: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("{cmd} failed: {}", String::from_utf8_lossy(&out.stderr).trim()))
    }
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
fn osa(script: &str) -> Result<(), String> {
    run("osascript", &["-e", script])
}

#[cfg(target_os = "macos")]
fn osa_escape(text: &str) -> String {
    text.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(target_os = "macos")]
pub fn move_mouse(x: i32, y: i32) -> Result<(), String> {
    let script = format!(
        "import Quartz; e = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, ({x}, {y}), Quartz.kCGMouseButtonLeft); Quartz.CGEventPost(Quartz.kCGHIDEventTap, e)"
    );
    run("/usr/bin/python3", &["-c", &script])
}

#[cfg(target_os = "macos")]
pub fn click(x: Option<i32>, y: Option<i32>, button: &str) -> Result<(), String> {
    let btn = match button { "right" => "right button", "middle" => "middle button", _ => "left button" };
    match (x, y) {
        (Some(x), Some(y)) => osa(&format!("tell application \"System Events\" to click {btn} at {{{x}, {y}}}")),
        _ => osa("tell application \"System Events\" to click"),
    }
}

#[cfg(target_os = "macos")]
pub fn type_text(text: &str) -> Result<(), String> {
    osa(&format!("tell application \"System Events\" to keystroke \"{}\"", osa_escape(text)))
}

#[cfg(target_os = "macos")]
pub fn press_key(key: &str) -> Result<(), String> {
    let k = key.to_uppercase();
    if k.chars().count() == 1 {
        return osa(&format!("tell application \"System Events\" to keystroke \"{}\"", osa_escape(key)));
    }
    let code = match k.as_str() {
        "ENTER" | "RETURN" => 36,
        "ESCAPE" | "ESC" => 53,
        "TAB" => 48,
        "SPACE" => 49,
        "BACKSPACE" => 51,
        "DELETE" => 117,
        "LEFT" => 123,
        "RIGHT" => 124,
        "DOWN" => 125,
        "UP" => 126,
        "F1" => 122, "F2" => 120, "F3" => 99, "F4" => 118, "F5" => 96, "F6" => 97,
        "F7" => 98, "F8" => 100, "F9" => 101, "F10" => 109, "F11" => 103, "F12" => 111,
        "HOME" => 115, "END" => 119, "PAGEUP" => 116, "PAGEDOWN" => 121,
        _ => return Err(format!("Unknown key: {key}")),
    };
    osa(&format!("tell application \"System Events\" to key code {code}"))
}

#[cfg(target_os = "macos")]
pub fn scroll(direction: &str, amount: i32) -> Result<(), String> {
    let dy = match direction { "down" => amount * 3, "up" => -amount * 3, _ => 0 };
    let dx = match direction { "right" => amount * 3, "left" => -amount * 3, _ => 0 };
    let script = format!(
        "import Quartz; e = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitLine, 2, {dy}, {dx}); Quartz.CGEventPost(Quartz.kCGHIDEventTap, e)"
    );
    run("/usr/bin/python3", &["-c", &script])
}

// ---------------------------------------------------------------------------
// Windows (PowerShell + user32)
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
const WIN_PS: &str = r#"
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EvaInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
"#;

#[cfg(target_os = "windows")]
fn ps(body: &str) -> Result<(), String> {
    run("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", &format!("{WIN_PS}{body}")])
}

#[cfg(target_os = "windows")]
pub fn move_mouse(x: i32, y: i32) -> Result<(), String> {
    ps(&format!("[EvaInput]::SetCursorPos({x}, {y})"))
}

#[cfg(target_os = "windows")]
pub fn click(x: Option<i32>, y: Option<i32>, button: &str) -> Result<(), String> {
    let (down, up) = match button { "right" => (0x0008, 0x0010), "middle" => (0x0020, 0x0040), _ => (0x0002, 0x0004) };
    let mv = match (x, y) { (Some(x), Some(y)) => format!("[EvaInput]::SetCursorPos({x}, {y}); "), _ => String::new() };
    ps(&format!("{mv}[EvaInput]::mouse_event({down}, 0, 0, 0, [UIntPtr]::Zero); [EvaInput]::mouse_event({up}, 0, 0, 0, [UIntPtr]::Zero)"))
}

#[cfg(target_os = "windows")]
pub fn type_text(text: &str) -> Result<(), String> {
    // SendKeys is not unicode-safe for everything, but covers common text.
    let escaped = text.replace('\'', "''");
    ps(&format!("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{escaped}')"))
}

#[cfg(target_os = "windows")]
pub fn press_key(key: &str) -> Result<(), String> {
    let k = key.to_uppercase();
    if k.chars().count() == 1 {
        return type_text(key);
    }
    let vk = match k.as_str() {
        "ENTER" | "RETURN" => 0x0d,
        "ESCAPE" | "ESC" => 0x1b,
        "TAB" => 0x09,
        "SPACE" => 0x20,
        "BACKSPACE" => 0x08,
        "DELETE" => 0x2e,
        "LEFT" => 0x25,
        "RIGHT" => 0x27,
        "DOWN" => 0x28,
        "UP" => 0x26,
        "F1" => 0x70, "F2" => 0x71, "F3" => 0x72, "F4" => 0x73, "F5" => 0x74, "F6" => 0x75,
        "F7" => 0x76, "F8" => 0x77, "F9" => 0x78, "F10" => 0x79, "F11" => 0x7a, "F12" => 0x7b,
        "HOME" => 0x24, "END" => 0x23, "PAGEUP" => 0x21, "PAGEDOWN" => 0x22,
        _ => return Err(format!("Unknown key: {key}")),
    };
    ps(&format!("[EvaInput]::keybd_event({vk}, 0, 0, [UIntPtr]::Zero); [EvaInput]::keybd_event({vk}, 0, 2, [UIntPtr]::Zero)"))
}

#[cfg(target_os = "windows")]
pub fn scroll(direction: &str, amount: i32) -> Result<(), String> {
    let delta = match direction { "down" => -120 * amount, "up" => 120 * amount, _ => 0 };
    ps(&format!("[EvaInput]::mouse_event(0x0800, 0, 0, {delta}, [UIntPtr]::Zero)"))
}

// ---------------------------------------------------------------------------
// Linux (xdotool)
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
pub fn move_mouse(x: i32, y: i32) -> Result<(), String> {
    run("xdotool", &["mousemove", "--sync", &x.to_string(), &y.to_string()])
}

#[cfg(target_os = "linux")]
pub fn click(x: Option<i32>, y: Option<i32>, button: &str) -> Result<(), String> {
    let btn = match button { "right" => "3", "middle" => "2", _ => "1" };
    match (x, y) {
        (Some(x), Some(y)) => run("xdotool", &["mousemove", &x.to_string(), &y.to_string(), "click", btn]),
        _ => run("xdotool", &["click", btn]),
    }
}

#[cfg(target_os = "linux")]
pub fn type_text(text: &str) -> Result<(), String> {
    run("xdotool", &["type", "--delay", "0", text])
}

#[cfg(target_os = "linux")]
pub fn press_key(key: &str) -> Result<(), String> {
    let k = key.to_uppercase();
    if k.chars().count() == 1 {
        return type_text(key);
    }
    let name = match k.as_str() {
        "ENTER" | "RETURN" => "Return".to_string(),
        "ESCAPE" | "ESC" => "Escape".to_string(),
        "TAB" => "Tab".to_string(),
        "SPACE" => "space".to_string(),
        "BACKSPACE" => "BackSpace".to_string(),
        "DELETE" => "Delete".to_string(),
        "LEFT" => "Left".to_string(),
        "RIGHT" => "Right".to_string(),
        "DOWN" => "Down".to_string(),
        "UP" => "Up".to_string(),
        "HOME" => "Home".to_string(),
        "END" => "End".to_string(),
        "PAGEUP" => "Prior".to_string(),
        "PAGEDOWN" => "Next".to_string(),
        other if other.starts_with('F') => other.to_string(),
        _ => return Err(format!("Unknown key: {key}")),
    };
    run("xdotool", &["key", &name])
}

#[cfg(target_os = "linux")]
pub fn scroll(direction: &str, amount: i32) -> Result<(), String> {
    let btn = match direction { "up" => "4", "down" => "5", "left" => "6", _ => "7" };
    run("xdotool", &["click", "--repeat", &amount.max(1).to_string(), btn])
}

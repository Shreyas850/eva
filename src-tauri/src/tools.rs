use crate::input;
use crate::screen;
use crate::state::{ask_confirmation, emit_to, speak, AppState};
use crate::store::log_audit;
use crate::types::{AuditEntry, EvaSettings, MemoryChunk, ToolCall, ToolDef};
use serde_json::json;
use std::collections::HashMap;
use tauri::AppHandle;

/// Tools Eva can call. Risk levels:
///  - "safe"    → runs immediately (read-only, drawing, speaking)
///  - "confirm" → asks the user first when requireConfirmation is on
/// Coordinates are normalized 0–1000 across the primary display.

fn coord() -> serde_json::Value {
    json!({ "type": "number", "minimum": 0, "maximum": 1000 })
}

pub fn tool_defs() -> Vec<ToolDef> {
    vec![
        ToolDef { name: "screenshot".into(), description: "Take a screenshot of the current screen so you can see what the user is looking at. Call this when you need visual context before acting. Optional \"display\" index (see list_displays).".into(), parameters: json!({ "type": "object", "properties": { "display": { "type": "number" } } }), risk: "safe".into(), feature: Some("screenVision".into()) },
        ToolDef { name: "search_notes".into(), description: "Search the user's notes folder (their source of truth) for relevant information. Always search before answering questions about the user's projects, preferences, or past decisions.".into(), parameters: json!({ "type": "object", "properties": { "query": { "type": "string" } }, "required": ["query"] }), risk: "safe".into(), feature: Some("memoryEnabled".into()) },
        ToolDef { name: "point_at".into(), description: "Show a pulsing marker on screen at a location. Coordinates 0–1000.".into(), parameters: json!({ "type": "object", "properties": { "x": coord(), "y": coord() }, "required": ["x", "y"] }), risk: "safe".into(), feature: Some("drawing".into()) },
        ToolDef { name: "draw_arrow".into(), description: "Draw an arrow on screen between two points. Coordinates 0–1000.".into(), parameters: json!({ "type": "object", "properties": { "x1": coord(), "y1": coord(), "x2": coord(), "y2": coord(), "color": { "type": "string" } }, "required": ["x1", "y1", "x2", "y2"] }), risk: "safe".into(), feature: Some("drawing".into()) },
        ToolDef { name: "draw_circle".into(), description: "Draw a circle on screen around a point. Coordinates 0–1000.".into(), parameters: json!({ "type": "object", "properties": { "x": coord(), "y": coord(), "radius": { "type": "number" }, "color": { "type": "string" } }, "required": ["x", "y", "radius"] }), risk: "safe".into(), feature: Some("drawing".into()) },
        ToolDef { name: "highlight".into(), description: "Highlight an area on screen with a translucent glow. Coordinates 0–1000.".into(), parameters: json!({ "type": "object", "properties": { "x": coord(), "y": coord(), "radius": { "type": "number" }, "color": { "type": "string" } }, "required": ["x", "y", "radius"] }), risk: "safe".into(), feature: Some("drawing".into()) },
        ToolDef { name: "clear_overlay".into(), description: "Clear all drawings and markers from the screen.".into(), parameters: json!({ "type": "object", "properties": {} }), risk: "safe".into(), feature: Some("drawing".into()) },
        ToolDef { name: "speak".into(), description: "Speak text out loud using text-to-speech. Use for short spoken summaries.".into(), parameters: json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }), risk: "safe".into(), feature: None },
        ToolDef { name: "move_mouse".into(), description: "Move the mouse cursor to a position. Coordinates 0–1000.".into(), parameters: json!({ "type": "object", "properties": { "x": coord(), "y": coord() }, "required": ["x", "y"] }), risk: "confirm".into(), feature: Some("screenControl".into()) },
        ToolDef { name: "click".into(), description: "Click at a position (or at the current cursor if no coordinates). Coordinates 0–1000.".into(), parameters: json!({ "type": "object", "properties": { "x": coord(), "y": coord(), "button": { "type": "string", "enum": ["left", "right", "middle"] } } }), risk: "confirm".into(), feature: Some("screenControl".into()) },
        ToolDef { name: "type_text".into(), description: "Type text as if from the keyboard, into the currently focused field.".into(), parameters: json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }), risk: "confirm".into(), feature: Some("screenControl".into()) },
        ToolDef { name: "press_key".into(), description: "Press a single key, e.g. \"Enter\", \"Escape\", \"Tab\", \"Space\", \"Backspace\", \"F5\".".into(), parameters: json!({ "type": "object", "properties": { "key": { "type": "string" } }, "required": ["key"] }), risk: "confirm".into(), feature: Some("screenControl".into()) },
        ToolDef { name: "scroll".into(), description: "Scroll up/down/left/right by a number of steps.".into(), parameters: json!({ "type": "object", "properties": { "direction": { "type": "string", "enum": ["up", "down", "left", "right"] }, "amount": { "type": "number" } }, "required": ["direction"] }), risk: "confirm".into(), feature: Some("screenControl".into()) },
        ToolDef { name: "open_url".into(), description: "Open a URL in the default browser.".into(), parameters: json!({ "type": "object", "properties": { "url": { "type": "string" } }, "required": ["url"] }), risk: "confirm".into(), feature: None },
        ToolDef { name: "open_app".into(), description: "Open an application by name (e.g. \"Spotify\", \"Visual Studio Code\", \"Calculator\").".into(), parameters: json!({ "type": "object", "properties": { "name": { "type": "string" } }, "required": ["name"] }), risk: "confirm".into(), feature: None },
        ToolDef { name: "remember".into(), description: "Permanently remember a fact by appending it to eva-memory.md in the user's notes folder. Use when the user says \"remember that…\".".into(), parameters: json!({ "type": "object", "properties": { "fact": { "type": "string" } }, "required": ["fact"] }), risk: "confirm".into(), feature: Some("memoryEnabled".into()) },
        ToolDef { name: "read_file".into(), description: "Read a text/markdown file from the user's notes folder (path relative to the notes folder).".into(), parameters: json!({ "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] }), risk: "safe".into(), feature: Some("memoryEnabled".into()) },
        ToolDef { name: "clipboard_read".into(), description: "Read the current clipboard text.".into(), parameters: json!({ "type": "object", "properties": {} }), risk: "safe".into(), feature: None },
        ToolDef { name: "clipboard_write".into(), description: "Write text to the clipboard.".into(), parameters: json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }), risk: "confirm".into(), feature: None },
        ToolDef { name: "web_fetch".into(), description: "Fetch a web page (http/https) and return its readable text.".into(), parameters: json!({ "type": "object", "properties": { "url": { "type": "string" } }, "required": ["url"] }), risk: "safe".into(), feature: None },
        ToolDef { name: "run_command".into(), description: "Run a short shell command and return its output. For simple, non-destructive tasks (e.g. \"git status\"). Destructive commands are refused.".into(), parameters: json!({ "type": "object", "properties": { "command": { "type": "string" } }, "required": ["command"] }), risk: "confirm".into(), feature: None },
        ToolDef { name: "list_displays".into(), description: "List connected displays before capturing a non-primary screen.".into(), parameters: json!({ "type": "object", "properties": {} }), risk: "safe".into(), feature: Some("screenVision".into()) },
        ToolDef { name: "list_workflows".into(), description: "List the user's saved workflows (named multi-step routines) and their trigger phrases.".into(), parameters: json!({ "type": "object", "properties": {} }), risk: "safe".into(), feature: None },
        ToolDef { name: "run_workflow".into(), description: "Run a saved workflow by name or trigger phrase. Each state-changing step still asks for confirmation unless pre-approved.".into(), parameters: json!({ "type": "object", "properties": { "name": { "type": "string" } }, "required": ["name"] }), risk: "confirm".into(), feature: None },
    ]
}

pub fn tools_for(settings: &EvaSettings) -> Vec<ToolDef> {
    tool_defs()
        .into_iter()
        .filter(|t| match &t.feature {
            None => true,
            Some(f) => match f.as_str() {
                "screenVision" => settings.screen_vision,
                "screenControl" => settings.screen_control,
                "drawing" => settings.drawing,
                "memoryEnabled" => settings.memory_enabled,
                _ => true,
            },
        })
        .collect()
}

pub fn describe_tool(call: &ToolCall) -> String {
    let a = &call.args;
    let s = |k: &str| a.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let n = |k: &str| a.get(k).and_then(|v| v.as_f64()).map(|f| f as i64);
    match call.name.as_str() {
        "click" => match (n("x"), n("y")) {
            (Some(x), Some(y)) => format!("Click at ({x}, {y})"),
            _ => format!("Click ({})", if s("button").is_empty() { "left".into() } else { s("button") }),
        },
        "move_mouse" => format!("Move mouse to ({}, {})", n("x").unwrap_or(0), n("y").unwrap_or(0)),
        "type_text" => format!("Type \"{}\"", s("text").chars().take(80).collect::<String>()),
        "press_key" => format!("Press {}", s("key")),
        "scroll" => format!("Scroll {} ×{}", s("direction"), n("amount").unwrap_or(5)),
        "open_url" => format!("Open {}", s("url")),
        "open_app" => format!("Open app \"{}\"", s("name")),
        "remember" => format!("Remember: \"{}\"", s("fact").chars().take(80).collect::<String>()),
        "clipboard_write" => format!("Copy to clipboard: \"{}\"", s("text").chars().take(60).collect::<String>()),
        "run_command" => format!("Run command: {}", s("command").chars().take(100).collect::<String>()),
        "run_workflow" => format!("Run workflow \"{}\"", s("name")),
        _ => call.name.clone(),
    }
}

/// Commands Eva will never run, even with confirmation (substring checks on
/// a normalized form of the command).
fn command_denied(command: &str) -> bool {
    let c = command.to_lowercase();
    let needles = [
        "rm -rf /", "rm -fr /", "mkfs", "dd of=/dev/", "shutdown", "reboot", "poweroff",
        "format c:", "del /s", "del /q", "rmdir /s", "> /dev/sd", "chmod -r 777 /",
        "| sh", "| bash", "|sh", "|bash", ":(){",
    ];
    needles.iter().any(|n| c.contains(n))
}

fn arg_str(a: &HashMap<String, serde_json::Value>, k: &str) -> String {
    a.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string()
}

fn arg_f64(a: &HashMap<String, serde_json::Value>, k: &str) -> Option<f64> {
    a.get(k).and_then(|v| v.as_f64())
}

pub async fn execute_tool(app: &AppHandle, state: &AppState, call: &ToolCall) -> String {
    let settings = state.settings();
    let defs = tool_defs();
    let Some(def) = defs.iter().find(|t| t.name == call.name) else {
        return format!("Error: unknown tool \"{}\".", call.name);
    };

    let mut confirmed = false;
    let always_allowed = settings.always_allow_tools.iter().any(|t| t == &call.name);
    if def.risk == "confirm" && settings.require_confirmation && !always_allowed {
        confirmed = true;
        if !ask_confirmation(app, state, call, &describe_tool(call)).await {
            let msg = format!(
                "The user denied the action \"{}\". Do not retry it; tell the user what you were trying to do.",
                describe_tool(call)
            );
            log_audit(&state.dir, &AuditEntry { ts: now_ms(), tool: call.name.clone(), args: call.args.clone(), result: "denied by user".into(), confirmed });
            return msg;
        }
    }

    let result = execute_inner(app, state, call, &settings).await;
    log_audit(&state.dir, &AuditEntry {
        ts: now_ms(),
        tool: call.name.clone(),
        args: call.args.clone(),
        result: result.chars().take(500).collect(),
        confirmed,
    });
    result
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn execute_inner(app: &AppHandle, state: &AppState, call: &ToolCall, settings: &EvaSettings) -> String {
    let a = &call.args;
    match call.name.as_str() {
        "screenshot" => match screen::capture_screen() {
            Ok(shot) => format!("Screenshot captured ({}×{}). You can now see the screen.", shot.width, shot.height),
            Err(e) => format!("Error: {e}"),
        },
        "search_notes" => {
            let query = arg_str(a, "query");
            let qv = if settings.semantic_memory {
                crate::agent::prepare_query_vector(state, &query).await
            } else {
                None
            };
            let chunks: Vec<MemoryChunk> = state.memory.lock().unwrap().search(&query, settings.memory_top_k, qv.as_deref());
            if chunks.is_empty() {
                "No relevant notes found.".into()
            } else {
                crate::memory::NotesMemory::format_context(&chunks)
            }
        }
        "point_at" => {
            draw(app, json!({ "kind": "point", "x": arg_f64(a, "x").unwrap_or(0.0), "y": arg_f64(a, "y").unwrap_or(0.0) }));
            "Marker shown on screen.".into()
        }
        "draw_arrow" => {
            draw(app, json!({ "kind": "arrow", "x1": arg_f64(a, "x1").unwrap_or(0.0), "y1": arg_f64(a, "y1").unwrap_or(0.0), "x2": arg_f64(a, "x2").unwrap_or(0.0), "y2": arg_f64(a, "y2").unwrap_or(0.0), "color": a.get("color") }));
            "Arrow drawn on screen.".into()
        }
        "draw_circle" => {
            draw(app, json!({ "kind": "circle", "x": arg_f64(a, "x").unwrap_or(0.0), "y": arg_f64(a, "y").unwrap_or(0.0), "r": arg_f64(a, "radius").unwrap_or(40.0), "color": a.get("color") }));
            "Circle drawn on screen.".into()
        }
        "highlight" => {
            draw(app, json!({ "kind": "highlight", "x": arg_f64(a, "x").unwrap_or(0.0), "y": arg_f64(a, "y").unwrap_or(0.0), "r": arg_f64(a, "radius").unwrap_or(60.0), "color": a.get("color") }));
            "Area highlighted on screen.".into()
        }
        "clear_overlay" => {
            draw(app, json!({ "kind": "clear" }));
            "Overlay cleared.".into()
        }
        "speak" => {
            speak(app, state, &arg_str(a, "text")).await;
            "Spoken aloud.".into()
        }
        "move_mouse" => {
            let (x, y) = screen::to_pixels(arg_f64(a, "x").unwrap_or(0.0), arg_f64(a, "y").unwrap_or(0.0));
            result_str(input::move_mouse(x, y), "Mouse moved.")
        }
        "click" => {
            let pos = match (arg_f64(a, "x"), arg_f64(a, "y")) {
                (Some(nx), Some(ny)) => {
                    let (x, y) = screen::to_pixels(nx, ny);
                    Some((x, y))
                }
                _ => None,
            };
            let button = arg_str(a, "button");
            result_str(input::click(pos.map(|p| p.0), pos.map(|p| p.1), if button.is_empty() { "left" } else { &button }), "Clicked.")
        }
        "type_text" => result_str(input::type_text(&arg_str(a, "text")), "Text typed."),
        "press_key" => {
            let key = arg_str(a, "key");
            match input::press_key(&key) {
                Ok(()) => format!("Pressed {key}."),
                Err(e) => format!("Error: {e}"),
            }
        }
        "scroll" => {
            let dir = arg_str(a, "direction");
            result_str(input::scroll(if dir.is_empty() { "down" } else { &dir }, arg_f64(a, "amount").unwrap_or(5.0) as i32), "Scrolled.")
        }
        "open_url" => {
            let url = arg_str(a, "url");
            if !url.to_lowercase().starts_with("http://") && !url.to_lowercase().starts_with("https://") {
                return "Error: only http(s) URLs can be opened.".into();
            }
            match open_external(&url) {
                Ok(()) => format!("Opened {url} in the browser."),
                Err(e) => format!("Error: {e}"),
            }
        }
        "open_app" => {
            let name = arg_str(a, "name");
            if name.trim().is_empty() {
                return "Error: no app name given.".into();
            }
            if settings.blocked_apps.iter().any(|b| !b.is_empty() && name.to_lowercase().contains(&b.to_lowercase())) {
                return format!("Error: \"{name}\" is on the user's blocked-apps list and must not be opened.");
            }
            match open_app(&name) {
                Ok(()) => format!("Opening {name}."),
                Err(e) => format!("Error: {e}"),
            }
        }
        "remember" => {
            let fact = arg_str(a, "fact");
            match state.memory.lock().unwrap().remember(&fact) {
                Ok(file) => format!("Remembered in {file}. It is now part of the user's notes (source of truth)."),
                Err(e) => format!("Error: {e}"),
            }
        }
        "read_file" => {
            let folder = state.memory.lock().unwrap().folder_path().to_string();
            if folder.is_empty() {
                return "Error: no notes folder configured.".into();
            }
            let rel = arg_str(a, "path");
            let folder_path = std::path::Path::new(&folder).canonicalize().unwrap_or_else(|_| std::path::PathBuf::from(&folder));
            let full = folder_path.join(&rel).canonicalize();
            match full {
                Ok(full) if full.starts_with(&folder_path) => {
                    let ext = full.extension().and_then(|e| e.to_str()).unwrap_or_default().to_lowercase();
                    if !["md", "markdown", "txt"].contains(&ext.as_str()) {
                        return "Error: only .md/.txt files can be read.".into();
                    }
                    match std::fs::read_to_string(&full) {
                        Ok(text) => text.chars().take(12000).collect(),
                        Err(e) => format!("Error: {e}"),
                    }
                }
                _ => "Error: path escapes the notes folder or file not found.".into(),
            }
        }
        "clipboard_read" => match arboard::Clipboard::new().and_then(|mut c| c.get_text()) {
            Ok(t) if !t.is_empty() => t,
            _ => "(clipboard is empty)".into(),
        },
        "clipboard_write" => match arboard::Clipboard::new().and_then(|mut c| c.set_text(arg_str(a, "text"))) {
            Ok(()) => "Copied to clipboard.".into(),
            Err(e) => format!("Error: {e}"),
        },
        "web_fetch" => {
            let url = arg_str(a, "url");
            if !url.to_lowercase().starts_with("http://") && !url.to_lowercase().starts_with("https://") {
                return "Error: only http(s) URLs can be fetched.".into();
            }
            match reqwest::Client::new().get(&url).header("User-Agent", "Eva/0.2").send().await {
                Ok(res) if res.status().is_success() => match res.text().await {
                    Ok(html) => strip_html(&html).chars().take(8000).collect(),
                    Err(e) => format!("Error: {e}"),
                },
                Ok(res) => format!("Error: fetch failed ({}).", res.status()),
                Err(e) => format!("Error: {e}"),
            }
        }
        "run_command" => {
            let command = arg_str(a, "command");
            if command.trim().is_empty() {
                return "Error: no command given.".into();
            }
            if command_denied(&command) {
                return "Error: that command is on Eva's denylist (destructive) and was refused.".into();
            }
            run_shell(&command).await
        }
        "list_displays" => serde_json::to_string_pretty(&screen::list_displays()).unwrap_or_default(),
        "list_workflows" => {
            if settings.workflows.is_empty() {
                "No workflows saved yet. The user can add them in Settings → Features & safety.".into()
            } else {
                settings.workflows.iter()
                    .map(|w| format!("- \"{}\" (trigger: \"{}\") — {} step(s)", w.name, w.trigger, w.steps.len()))
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
        "run_workflow" => {
            let query = arg_str(a, "name").to_lowercase();
            let wf = settings.workflows.iter().find(|w| w.name.to_lowercase() == query || w.trigger.to_lowercase() == query).cloned();
            match wf {
                None => format!("Error: no workflow matches \"{}\". Use list_workflows to see what's available.", arg_str(a, "name")),
                Some(wf) => {
                    let mut log = vec![format!("Running workflow \"{}\" ({} steps):", wf.name, wf.steps.len())];
                    for (i, step) in wf.steps.iter().enumerate() {
                        let step_call = ToolCall { id: format!("{}-step-{}", call.id, i), name: step.tool.clone(), args: step.args.clone() };
                        let r = Box::pin(execute_tool(app, state, &step_call)).await;
                        log.push(format!("{}. {}: {}", i + 1, step.tool, r.chars().take(200).collect::<String>()));
                        if r.starts_with("The user denied") {
                            log.push("Workflow stopped (user denied a step).".into());
                            break;
                        }
                    }
                    log.join("\n")
                }
            }
        }
        _ => format!("Error: unhandled tool \"{}\".", call.name),
    }
}

fn result_str(r: Result<(), String>, ok: &str) -> String {
    match r {
        Ok(()) => ok.to_string(),
        Err(e) => format!("Error: {e}"),
    }
}

fn draw(app: &AppHandle, cmd: serde_json::Value) {
    emit_to(app, "overlay", "overlay:draw", cmd);
}

fn open_external(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", url]);
        c
    };
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn open_app(name: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.args(["-a", name]);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", name]);
        c
    };
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(name);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

async fn run_shell(command: &str) -> String {
    let (prog, args) = if cfg!(target_os = "windows") {
        ("cmd", vec!["/C", command])
    } else {
        ("sh", vec!["-c", command])
    };
    match tokio::time::timeout(
        std::time::Duration::from_secs(30),
        tokio::process::Command::new(prog).args(&args).output(),
    )
    .await
    {
        Ok(Ok(out)) => {
            let mut text = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr = String::from_utf8_lossy(&out.stderr);
            if !stderr.trim().is_empty() {
                text.push_str(&format!("\n[stderr]\n{stderr}"));
            }
            let text = text.trim();
            if text.is_empty() { "(no output)".into() } else { text.chars().take(6000).collect() }
        }
        Ok(Err(e)) => format!("Error: {e}"),
        Err(_) => "Error: command timed out after 30s.".into(),
    }
}

fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut lower = html.to_lowercase();
    // remove script/style blocks (rough)
    for tag in ["script", "style"] {
        loop {
            let Some(start) = lower.find(&format!("<{tag}")) else { break };
            let Some(end_rel) = lower[start..].find(&format!("</{tag}>")) else { break };
            let end = start + end_rel + tag.len() + 3;
            lower.replace_range(start..end, " ");
        }
    }
    for ch in lower.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

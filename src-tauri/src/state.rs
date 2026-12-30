use crate::memory::NotesMemory;
use crate::store::Store;
use crate::types::{EvaSettings, InternalMsg, ToolCall};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

pub struct AppState {
    pub dir: PathBuf,
    pub store: Mutex<Store>,
    pub memory: Mutex<NotesMemory>,
    pub history: Mutex<Vec<InternalMsg>>,
    pub confirms: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    pub shortcut: Mutex<String>,
    pub abort: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
}

impl AppState {
    pub fn settings(&self) -> EvaSettings {
        self.store.lock().unwrap().get()
    }
}

/// Emit an event to a specific window (falls back to broadcast).
pub fn emit_to(app: &AppHandle, window: &str, event: &str, payload: serde_json::Value) {
    if let Some(win) = app.get_webview_window(window) {
        let _ = win.emit(event, payload);
    } else {
        let _ = app.emit(event, payload);
    }
}

/// Ask the user (via the main window) before a "confirm"-risk tool runs.
/// Timeout or no-window = deny (safe default).
pub async fn ask_confirmation(
    app: &AppHandle,
    state: &AppState,
    call: &ToolCall,
    description: &str,
) -> bool {
    let settings = state.settings();
    let id = format!("{}-{}", chrono_like_id(), call.name);
    let (tx, rx) = oneshot::channel::<bool>();
    state.confirms.lock().unwrap().insert(id.clone(), tx);

    let req = serde_json::json!({
        "id": id,
        "toolName": call.name,
        "description": description,
        "args": call.args,
        "risk": "confirm",
    });
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.emit("tool:confirm-request", req);
    } else {
        state.confirms.lock().unwrap().remove(&id);
        return false;
    }

    let timeout = std::time::Duration::from_secs(settings.confirm_timeout_sec.max(5));
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(approved)) => approved,
        _ => {
            state.confirms.lock().unwrap().remove(&id);
            false
        }
    }
}

fn chrono_like_id() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Speak text aloud: OpenAI TTS → 'speech:play', else 'speech:speak-system'.
pub async fn speak(app: &AppHandle, state: &AppState, text: &str) {
    let settings = state.settings();
    if !settings.voice_enabled || text.trim().is_empty() {
        return;
    }
    if settings.tts_provider == "openai" && !settings.api_key.is_empty() {
        match crate::speech::synthesize_openai(&settings, text).await {
            Ok(res) => {
                emit_to(app, "main", "speech:play", serde_json::to_value(&res).unwrap());
                return;
            }
            Err(e) => eprintln!("[eva] OpenAI TTS failed, falling back: {e}"),
        }
    }
    emit_to(app, "main", "speech:speak-system", serde_json::json!(text));
}

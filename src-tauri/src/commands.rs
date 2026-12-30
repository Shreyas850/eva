use crate::state::{emit_to, AppState};
use crate::store;
use crate::types::*;
use base64::Engine;
use tauri::{AppHandle, Manager, State};

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> EvaSettings {
    state.settings()
}

#[tauri::command]
pub fn settings_set(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: serde_json::Value,
) -> EvaSettings {
    let notes_changed = patch.get("notesFolder").is_some();
    let shortcut_changed = patch.get("shortcut").is_some();
    let next = state.store.lock().unwrap().set(patch);
    if notes_changed {
        let status = state.memory.lock().unwrap().load(&next.notes_folder);
        emit_to(&app, "main", "memory:changed", serde_json::to_value(&status).unwrap());
        crate::watch_notes(&app);
    }
    if shortcut_changed {
        crate::register_shortcut(&app, &next.shortcut);
    }
    for label in ["main", "settings"] {
        emit_to(&app, label, "settings:changed", serde_json::to_value(&next).unwrap());
    }
    next
}

#[tauri::command]
pub fn settings_reset(app: AppHandle, state: State<'_, AppState>) -> EvaSettings {
    let next = state.store.lock().unwrap().reset();
    state.memory.lock().unwrap().load(&next.notes_folder);
    crate::register_shortcut(&app, &next.shortcut);
    next
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn memory_status(state: State<'_, AppState>) -> MemoryStatus {
    state.memory.lock().unwrap().status()
}

#[tauri::command]
pub fn memory_reload(app: AppHandle, state: State<'_, AppState>) -> MemoryStatus {
    let status = state.memory.lock().unwrap().reload();
    crate::watch_notes(&app);
    status
}

#[tauri::command]
pub async fn memory_pick_folder() -> Result<Option<String>, String> {
    // Native folder picker (blocking dialog on a worker thread).
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Choose your notes folder")
            .pick_folder()
            .map(|p| p.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(picked)
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn agent_send(app: AppHandle, state: State<'_, AppState>, text: String) -> Result<(), String> {
    // Abort any in-flight turn.
    if let Some(tx) = state.abort.lock().unwrap().take() {
        let _ = tx.send(true);
    }
    let (tx, mut rx) = tokio::sync::watch::channel(false);
    *state.abort.lock().unwrap() = Some(tx);

    let history = state.history.lock().unwrap().clone();
    let state_ref = &*state;
    match crate::agent::run_turn(app.clone(), state_ref, &text, history, &mut rx).await {
        Ok((_reply, next_history)) => {
            *state.history.lock().unwrap() = next_history.clone();
            if state.settings().persist_history {
                store::save_history(&state.dir, &next_history);
            }
            // Speak the final reply.
            let settings = state.settings();
            if settings.auto_speak && settings.voice_enabled {
                let app2 = app.clone();
                // Re-read the last assistant message text.
                let last = next_history.iter().rev().find(|m| m.role == "assistant" && !m.content.is_empty()).map(|m| m.content.clone());
                if let Some(text) = last {
                    // state is borrowed; use a fresh State lookup via app.
                    let st = app2.state::<AppState>();
                    crate::state::speak(&app2, &st, &text).await;
                }
            }
        }
        Err(e) => {
            if e == "Aborted." {
                emit_to(&app, "main", "agent:event", serde_json::json!({ "type": "status", "status": "Stopped." }));
            } else {
                emit_to(&app, "main", "agent:event", serde_json::json!({ "type": "error", "message": e }));
            }
        }
    }
    *state.abort.lock().unwrap() = None;
    Ok(())
}

#[tauri::command]
pub fn agent_stop(state: State<'_, AppState>) {
    if let Some(tx) = state.abort.lock().unwrap().take() {
        let _ = tx.send(true);
    }
}

#[tauri::command]
pub fn agent_clear(state: State<'_, AppState>) {
    *state.history.lock().unwrap() = Vec::new();
    store::clear_history_file(&state.dir);
}

#[tauri::command]
pub fn agent_history(state: State<'_, AppState>) -> Vec<serde_json::Value> {
    state.history.lock().unwrap()
        .iter()
        .filter(|m| (m.role == "user" || m.role == "assistant") && !m.content.is_empty())
        .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
        .collect()
}

// ---------------------------------------------------------------------------
// Confirmation
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn tool_confirm_response(state: State<'_, AppState>, id: String, approved: bool) {
    if let Some(tx) = state.confirms.lock().unwrap().remove(&id) {
        let _ = tx.send(approved);
    }
}

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn speech_transcribe(
    state: State<'_, AppState>,
    audio_base64: String,
    mime: String,
) -> Result<TranscribeResult, String> {
    let audio = base64::engine::general_purpose::STANDARD
        .decode(&audio_base64)
        .map_err(|e| e.to_string())?;
    crate::speech::transcribe_whisper(&state.settings(), audio, &mime).await
}

#[tauri::command]
pub async fn speech_synthesize(state: State<'_, AppState>, text: String) -> Result<TtsResult, String> {
    crate::speech::synthesize_openai(&state.settings(), &text).await
}

// ---------------------------------------------------------------------------
// Overlay / app
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn overlay_clear(app: AppHandle) {
    emit_to(&app, "overlay", "overlay:draw", serde_json::json!({ "kind": "clear" }));
}

#[tauri::command]
pub fn app_open_settings(app: AppHandle) {
    crate::show_settings(&app);
}

#[tauri::command]
pub async fn app_test_connection(state: State<'_, AppState>) -> Result<TestResult, String> {
    Ok(crate::ai::test_connection(&state.settings()).await)
}

#[tauri::command]
pub fn app_permissions() -> PermissionStatus {
    // macOS exposes media statuses natively in the Electron build; in the
    // Rust build we report the platform and let the OS prompt on first use.
    PermissionStatus {
        screen_recording: "unknown".into(),
        accessibility: "unknown".into(),
        microphone: "unknown".into(),
        platform: std::env::consts::OS.into(),
    }
}

#[tauri::command]
pub fn app_open_permission_settings(kind: String) {
    #[cfg(target_os = "macos")]
    {
        let pane = match kind.as_str() {
            "accessibility" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            "microphone" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            _ => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        };
        let _ = std::process::Command::new("open").arg(pane).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("cmd").args(["/C", "start", "", "ms-settings:privacy-microphone"]).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = kind;
    }
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub fn app_set_shortcut(app: AppHandle, state: State<'_, AppState>, shortcut: String) -> bool {
    let ok = crate::register_shortcut(&app, &shortcut);
    if ok {
        *state.shortcut.lock().unwrap() = shortcut;
    }
    ok
}

#[tauri::command]
pub fn app_audit(state: State<'_, AppState>) -> Vec<AuditEntry> {
    store::read_audit(&state.dir, 100)
}

#[tauri::command]
pub fn app_audit_clear(state: State<'_, AppState>) -> bool {
    store::clear_audit(&state.dir);
    true
}

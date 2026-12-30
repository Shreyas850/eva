mod agent;
mod ai;
mod commands;
mod input;
mod memory;
mod screen;
mod speech;
mod state;
mod store;
mod tools;
mod types;

use state::AppState;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// Convert an Electron-style accelerator ("CommandOrControl+Shift+Space")
/// into a Tauri Shortcut.
fn parse_shortcut(raw: &str) -> Option<Shortcut> {
    let mut modifiers = Modifiers::empty();
    let mut code: Option<Code> = None;
    for part in raw.split('+') {
        let p = part.trim();
        match p.to_lowercase().as_str() {
            "commandorcontrol" | "cmdorctrl" => {
                if cfg!(target_os = "macos") {
                    modifiers |= Modifiers::SUPER;
                } else {
                    modifiers |= Modifiers::CONTROL;
                }
            }
            "command" | "cmd" | "super" | "meta" => modifiers |= Modifiers::SUPER,
            "control" | "ctrl" => modifiers |= Modifiers::CONTROL,
            "alt" | "option" => modifiers |= Modifiers::ALT,
            "shift" => modifiers |= Modifiers::SHIFT,
            key => {
                code = key_code(&key.to_uppercase());
            }
        }
    }
    code.map(|c| Shortcut::new(Some(modifiers), c))
}

fn key_code(key: &str) -> Option<Code> {
    match key {
        "SPACE" => Some(Code::Space),
        "ENTER" | "RETURN" => Some(Code::Enter),
        "ESCAPE" | "ESC" => Some(Code::Escape),
        "TAB" => Some(Code::Tab),
        "BACKSPACE" => Some(Code::Backspace),
        "DELETE" => Some(Code::Delete),
        "LEFT" => Some(Code::ArrowLeft),
        "RIGHT" => Some(Code::ArrowRight),
        "UP" => Some(Code::ArrowUp),
        "DOWN" => Some(Code::ArrowDown),
        "F1" => Some(Code::F1),
        "F2" => Some(Code::F2),
        "F3" => Some(Code::F3),
        "F4" => Some(Code::F4),
        "F5" => Some(Code::F5),
        "F6" => Some(Code::F6),
        "F7" => Some(Code::F7),
        "F8" => Some(Code::F8),
        "F9" => Some(Code::F9),
        "F10" => Some(Code::F10),
        "F11" => Some(Code::F11),
        "F12" => Some(Code::F12),
        single if single.chars().count() == 1 => {
            let ch = single.chars().next().unwrap();
            match ch {
                'A' => Some(Code::KeyA), 'B' => Some(Code::KeyB), 'C' => Some(Code::KeyC),
                'D' => Some(Code::KeyD), 'E' => Some(Code::KeyE), 'F' => Some(Code::KeyF),
                'G' => Some(Code::KeyG), 'H' => Some(Code::KeyH), 'I' => Some(Code::KeyI),
                'J' => Some(Code::KeyJ), 'K' => Some(Code::KeyK), 'L' => Some(Code::KeyL),
                'M' => Some(Code::KeyM), 'N' => Some(Code::KeyN), 'O' => Some(Code::KeyO),
                'P' => Some(Code::KeyP), 'Q' => Some(Code::KeyQ), 'R' => Some(Code::KeyR),
                'S' => Some(Code::KeyS), 'T' => Some(Code::KeyT), 'U' => Some(Code::KeyU),
                'V' => Some(Code::KeyV), 'W' => Some(Code::KeyW), 'X' => Some(Code::KeyX),
                'Y' => Some(Code::KeyY), 'Z' => Some(Code::KeyZ),
                '0' => Some(Code::Digit0), '1' => Some(Code::Digit1), '2' => Some(Code::Digit2),
                '3' => Some(Code::Digit3), '4' => Some(Code::Digit4), '5' => Some(Code::Digit5),
                '6' => Some(Code::Digit6), '7' => Some(Code::Digit7), '8' => Some(Code::Digit8),
                '9' => Some(Code::Digit9),
                _ => None,
            }
        }
        _ => None,
    }
}

/// Register (or re-register) the global talk shortcut.
pub fn register_shortcut(app: &AppHandle, raw: &str) -> bool {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    if raw.is_empty() {
        return true;
    }
    match parse_shortcut(raw) {
        Some(shortcut) => gs.register(shortcut).is_ok(),
        None => false,
    }
}

pub fn show_settings(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("settings") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

// ---------------------------------------------------------------------------
// Notes folder watcher (polling — zero extra deps, works everywhere)
// ---------------------------------------------------------------------------

static WATCH_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn watch_notes(app: &AppHandle) {
    let generation = WATCH_GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        let fingerprint = |folder: &str| -> u64 {
            let mut hash: u64 = 0;
            let mut stack = vec![std::path::PathBuf::from(folder)];
            while let Some(dir) = stack.pop() {
                if let Ok(entries) = std::fs::read_dir(&dir) {
                    for e in entries.flatten() {
                        let p = e.path();
                        if p.is_dir() {
                            stack.push(p);
                        } else if let Ok(meta) = e.metadata() {
                            let mtime = meta.modified().ok()
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_secs())
                                .unwrap_or(0);
                            hash = hash.wrapping_add(mtime ^ meta.len());
                        }
                    }
                }
            }
            hash
        };

        let folder = app.state::<AppState>().settings().notes_folder;
        if folder.is_empty() {
            return;
        }
        let mut last = fingerprint(&folder);
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3));
            if WATCH_GENERATION.load(std::sync::atomic::Ordering::SeqCst) != generation {
                return; // superseded by a newer watcher
            }
            let current = fingerprint(&folder);
            if current != last {
                last = current;
                let status = app.state::<AppState>().memory.lock().unwrap().reload();
                state::emit_to(&app, "main", "memory:changed", serde_json::to_value(&status).unwrap());
            }
        }
    });
}

// ---------------------------------------------------------------------------
// App entry
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        show_main(app);
                        state::emit_to(app, "main", "app:shortcut", serde_json::json!(null));
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::settings_get,
            commands::settings_set,
            commands::settings_reset,
            commands::memory_status,
            commands::memory_reload,
            commands::memory_pick_folder,
            commands::agent_send,
            commands::agent_stop,
            commands::agent_clear,
            commands::agent_history,
            commands::tool_confirm_response,
            commands::speech_transcribe,
            commands::speech_synthesize,
            commands::overlay_clear,
            commands::app_open_settings,
            commands::app_test_connection,
            commands::app_permissions,
            commands::app_open_permission_settings,
            commands::app_quit,
            commands::app_set_shortcut,
            commands::app_audit,
            commands::app_audit_clear,
        ])
        .setup(|app| {
            let dir = app.path().app_data_dir().expect("app data dir");
            std::fs::create_dir_all(&dir).ok();

            let store_obj = store::Store::new(dir.clone());
            let settings = store_obj.get();
            let mut mem = memory::NotesMemory::default();
            mem.load(&settings.notes_folder);
            let history = if settings.persist_history {
                store::load_history(&dir)
            } else {
                Vec::new()
            };

            app.manage(AppState {
                dir: dir.clone(),
                store: Mutex::new(store_obj),
                memory: Mutex::new(mem),
                history: Mutex::new(history),
                confirms: Mutex::new(HashMap::new()),
                shortcut: Mutex::new(settings.shortcut.clone()),
                abort: Mutex::new(None),
            });

            let handle = app.handle().clone();

            // Overlay: click-through so it never blocks the user's apps.
            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.set_ignore_cursor_events(true);
            }

            // Tray menu.
            let show_i = MenuItem::with_id(app, "show", "Show Eva", true, None::<&str>)?;
            let settings_i = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit Eva", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &settings_i, &quit_i])?;
            let _tray = TrayIconBuilder::new()
                .icon(handle.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main(app),
                    "settings" => show_settings(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(&handle)?;

            register_shortcut(&handle, &settings.shortcut);
            watch_notes(&handle);

            if settings.start_minimized {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing a window hides it — Eva lives in the tray.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" || window.label() == "settings" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Eva");
}

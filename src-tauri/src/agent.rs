use crate::ai::{chat, embed};
use crate::screen::capture_screen;
use crate::state::{emit_to, AppState};
use crate::tools::{describe_tool, execute_tool, tools_for};
use crate::types::{EvaSettings, InternalMsg, ToolCall};
use std::collections::HashMap;
use tauri::AppHandle;

const MAX_STEPS: usize = 12;
const VERIFY_AFTER: [&str; 8] = ["screenshot", "click", "type_text", "press_key", "scroll", "run_command", "open_app", "run_workflow"];

fn emit_event(app: &AppHandle, event: serde_json::Value) {
    emit_to(app, "main", "agent:event", event.clone());
    emit_to(app, "settings", "agent:event", event);
}

fn system_prompt(settings: &EvaSettings, notes_context: &str, has_screenshot: bool) -> String {
    let mut lines = vec![
        "You are Eva, a helpful desktop assistant. You talk to the user while they work.".to_string(),
        String::new(),
        "## Ground rules".into(),
        "- The user's notes are the SOURCE OF TRUTH. When notes context is provided below, prefer it over your general knowledge. If notes contradict what you would otherwise say, follow the notes and mention which note you used.".into(),
        "- Be concise and conversational. The user hears you out loud, so keep spoken replies short (1–3 sentences) unless they ask for detail.".into(),
        "- You can see the user's screen and act on it with tools. When asked to do something visual (\"click that\", \"where is X\"), take a screenshot first, then point/draw/click.".into(),
        "- Coordinates for screen tools are normalized 0–1000 (0,0 = top-left, 1000,1000 = bottom-right of the primary display).".into(),
        "- Never take destructive or irreversible actions without the user's explicit confirmation (the system will ask them).".into(),
        "- If a tool result says the user denied an action, do not retry it. Explain what you were trying to do and ask how to proceed.".into(),
        "- If you cannot do something, say so plainly and suggest an alternative.".into(),
    ];
    if !notes_context.is_empty() {
        lines.push(String::new());
        lines.push("## User's notes (source of truth)".into());
        lines.push(notes_context.to_string());
    } else if settings.memory_enabled {
        lines.push(String::new());
        lines.push("## User's notes".into());
        lines.push("(No relevant notes were found for this request. Answer from general knowledge, but say so if the answer might depend on the user's own context.)".into());
    }
    if has_screenshot {
        lines.push(String::new());
        lines.push("A screenshot of the user's current screen is attached to this message.".into());
    }
    lines.join("\n")
}

/// Compute (and cache) chunk embeddings, then the query vector, for hybrid search.
pub async fn prepare_query_vector(state: &AppState, query: &str) -> Option<Vec<f64>> {
    let settings = state.settings();
    if !settings.semantic_memory {
        return None;
    }
    // Ensure chunk embeddings exist.
    let missing: Vec<(String, String)> = state.memory.lock().unwrap().chunks_for_embedding();
    if !missing.is_empty() {
        let texts: Vec<String> = missing.iter().map(|(_, t)| t.clone()).collect();
        if let Some(vecs) = embed(&settings, &texts).await {
            let mut map: HashMap<String, Vec<f64>> = HashMap::new();
            for ((id, _), v) in missing.into_iter().zip(vecs.into_iter()) {
                map.insert(id, v);
            }
            // Merge with any existing vectors.
            let mut mem = state.memory.lock().unwrap();
            for (k, v) in map {
                mem.set_vector(k, v);
            }
        }
    }
    let vecs = embed(&settings, &[query.to_string()]).await?;
    vecs.into_iter().next()
}

/// Run one user turn: gather context, call the model, run tools (with
/// confirmation), stream events back to the renderer.
pub async fn run_turn(
    app: AppHandle,
    state: &AppState,
    user_text: &str,
    history: Vec<InternalMsg>,
    abort_rx: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(String, Vec<InternalMsg>), String> {
    let settings = state.settings();

    // Workflow shortcut: exact trigger phrase runs the workflow directly.
    if let Some(wf) = settings.workflows.iter().find(|w| !w.trigger.is_empty() && user_text.trim().eq_ignore_ascii_case(&w.trigger)) {
        emit_event(&app, serde_json::json!({ "type": "status", "status": format!("Running workflow \"{}\"…", wf.name) }));
        let call = ToolCall { id: format!("wf-{}", now_ms()), name: "run_workflow".into(), args: HashMap::from([("name".to_string(), serde_json::json!(wf.name))]) };
        let result = execute_tool(&app, state, &call).await;
        emit_event(&app, serde_json::json!({ "type": "final", "text": result }));
        return Ok((result, history));
    }

    // 1. Context: notes + screenshot.
    let mut notes_context = String::new();
    if settings.memory_enabled {
        let qv = if settings.semantic_memory { prepare_query_vector(state, user_text).await } else { None };
        let chunks = state.memory.lock().unwrap().search(user_text, settings.memory_top_k, qv.as_deref());
        notes_context = crate::memory::NotesMemory::format_context(&chunks);
    }

    let mut screenshot: Option<String> = None;
    if settings.screen_vision {
        emit_event(&app, serde_json::json!({ "type": "status", "status": "Looking at your screen…" }));
        match capture_screen() {
            Ok(shot) => screenshot = Some(shot.data_url),
            Err(e) => eprintln!("[eva] screenshot failed: {e}"),
        }
    }

    let mut messages: Vec<InternalMsg> = history.clone();
    messages.push(InternalMsg { role: "system".into(), content: system_prompt(&settings, &notes_context, screenshot.is_some()), ..Default::default() });
    messages.push(InternalMsg { role: "user".into(), content: user_text.to_string(), image: screenshot, ..Default::default() });

    let tools = tools_for(&settings);
    let mut reply = String::new();

    for step in 0..MAX_STEPS {
        if *abort_rx.borrow() {
            return Err("Aborted.".into());
        }
        emit_event(&app, serde_json::json!({ "type": "status", "status": if step == 0 { "Thinking…".to_string() } else { format!("Working… (step {})", step + 1) } }));

        let app_clone = app.clone();
        let res = chat(&settings, &messages, &tools, |t| {
            emit_event(&app_clone, serde_json::json!({ "type": "token", "text": t }));
        })
        .await?;

        if !res.text.is_empty() {
            reply = res.text.clone();
        }
        if res.tool_calls.is_empty() {
            break;
        }

        messages.push(InternalMsg {
            role: "assistant".into(),
            content: res.text.clone(),
            tool_calls: Some(res.tool_calls.clone()),
            ..Default::default()
        });

        // Plan mode: approve the whole batch once, then run without re-asking.
        let plan_approved = if settings.plan_mode && settings.require_confirmation && res.tool_calls.len() > 1 {
            let plan = res.tool_calls.iter().enumerate().map(|(i, c)| format!("{}. {}", i + 1, describe_tool(c))).collect::<Vec<_>>().join("\n");
            let plan_call = ToolCall { id: format!("plan-{}", now_ms()), name: "plan".into(), args: HashMap::new() };
            let desc = format!("Eva wants to do {} things:\n{plan}", res.tool_calls.len());
            let approved = crate::state::ask_confirmation(&app, state, &plan_call, &desc).await;
            if !approved {
                messages.push(InternalMsg {
                    role: "tool".into(),
                    content: "The user denied the whole plan. Do not execute any of it; ask how they would like to proceed.".into(),
                    tool_call_id: Some(res.tool_calls[0].id.clone()),
                    tool_name: Some(res.tool_calls[0].name.clone()),
                    ..Default::default()
                });
                continue;
            }
            true
        } else {
            false
        };

        for call in &res.tool_calls {
            if *abort_rx.borrow() {
                return Err("Aborted.".into());
            }
            emit_event(&app, serde_json::json!({ "type": "tool", "name": call.name, "args": call.args, "phase": "start" }));

            let result = if plan_approved {
                // Run under settings with confirmation disabled (already approved as a plan).
                let prev = state.settings();
                let mut patched = prev.clone();
                patched.require_confirmation = false;
                // Temporarily swap via store merge, run, restore.
                state.store.lock().unwrap().set(serde_json::json!({ "requireConfirmation": false }));
                let r = execute_tool(&app, state, call).await;
                state.store.lock().unwrap().set(serde_json::to_value(&prev).unwrap_or(serde_json::json!({})));
                r
            } else {
                execute_tool(&app, state, call).await
            };

            let denied = result.starts_with("The user denied");
            emit_event(&app, serde_json::json!({ "type": "tool", "name": call.name, "args": call.args, "phase": if denied { "denied" } else { "done" }, "result": result }));
            messages.push(InternalMsg {
                role: "tool".into(),
                content: result,
                tool_call_id: Some(call.id.clone()),
                tool_name: Some(call.name.clone()),
                ..Default::default()
            });

            // Verify-after-action: re-screenshot so the model can check the effect.
            if VERIFY_AFTER.contains(&call.name.as_str()) && settings.screen_vision {
                if let Ok(fresh) = capture_screen() {
                    messages.push(InternalMsg {
                        role: "user".into(),
                        content: if call.name == "screenshot" {
                            "Here is the screenshot you requested:".into()
                        } else {
                            format!("Here is the screen after \"{}\" — verify it had the intended effect before continuing:", call.name)
                        },
                        image: Some(fresh.data_url),
                        ..Default::default()
                    });
                }
            }
        }
    }

    emit_event(&app, serde_json::json!({ "type": "final", "text": reply }));
    // Drop the system prompt + trailing user/context pair back out of history:
    // keep everything except the system message we injected.
    let kept: Vec<InternalMsg> = messages
        .into_iter()
        .filter(|m| m.role != "system")
        .collect();
    Ok((reply, kept))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

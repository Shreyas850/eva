use crate::types::{EvaSettings, InternalMsg, TestResult, ToolCall, ToolDef};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::HashMap;

/// Unified LLM interface over OpenAI, Anthropic, Ollama (local) and any
/// OpenAI-compatible endpoint. Handles streaming + tool calling and
/// normalizes everything for the agent loop.

pub struct ChatOutcome {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
}

fn provider_base(s: &EvaSettings) -> String {
    let base = if s.base_url.is_empty() {
        match s.provider.as_str() {
            "anthropic" => "https://api.anthropic.com/v1",
            "ollama" => "http://localhost:11434",
            "custom" => "http://localhost:1234/v1",
            _ => "https://api.openai.com/v1",
        }
    } else {
        s.base_url.as_str()
    };
    base.trim_end_matches('/').to_string()
}

pub async fn chat<F: FnMut(&str)>(
    s: &EvaSettings,
    messages: &[InternalMsg],
    tools: &[ToolDef],
    mut on_token: F,
) -> Result<ChatOutcome, String> {
    match s.provider.as_str() {
        "anthropic" => chat_anthropic(s, messages, tools, &mut on_token).await,
        "ollama" => chat_ollama(s, messages, tools, &mut on_token).await,
        _ => chat_openai_compatible(s, messages, tools, &mut on_token).await,
    }
}

// ---------------------------------------------------------------------------
// OpenAI / OpenAI-compatible (streaming SSE)
// ---------------------------------------------------------------------------

fn openai_messages(messages: &[InternalMsg]) -> Value {
    let mut out = Vec::new();
    for m in messages {
        match m.role.as_str() {
            "tool" => out.push(json!({
                "role": "tool",
                "tool_call_id": m.tool_call_id.clone().unwrap_or_default(),
                "content": m.content,
            })),
            "assistant" if m.tool_calls.is_some() => {
                let calls: Vec<Value> = m.tool_calls.as_ref().unwrap().iter().map(|c| json!({
                    "id": c.id,
                    "type": "function",
                    "function": { "name": c.name, "arguments": serde_json::to_string(&c.args).unwrap_or("{}".into()) }
                })).collect();
                out.push(json!({ "role": "assistant", "content": m.content, "tool_calls": calls }));
            }
            "user" if m.image.is_some() => out.push(json!({
                "role": "user",
                "content": [
                    { "type": "text", "text": m.content },
                    { "type": "image_url", "image_url": { "url": m.image.clone().unwrap() } }
                ]
            })),
            _ => out.push(json!({ "role": m.role, "content": m.content })),
        }
    }
    Value::Array(out)
}

async fn chat_openai_compatible<F: FnMut(&str)>(
    s: &EvaSettings,
    messages: &[InternalMsg],
    tools: &[ToolDef],
    on_token: &mut F,
) -> Result<ChatOutcome, String> {
    let client = reqwest::Client::new();
    let tools_json: Vec<Value> = tools.iter().map(|t| json!({
        "type": "function",
        "function": { "name": t.name, "description": t.description, "parameters": t.parameters }
    })).collect();

    let body = json!({
        "model": s.model,
        "messages": openai_messages(messages),
        "tools": tools_json,
        "stream": true,
    });

    let mut req = client.post(format!("{}/chat/completions", provider_base(s))).json(&body);
    if !s.api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {}", s.api_key));
    }
    let res = req.send().await.map_err(|e| format!("Network error: {e}"))?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("Provider error ({status}): {}", &text.chars().take(300).collect::<String>()));
    }

    let mut text = String::new();
    // index -> (id, name, args_json)
    let mut calls: HashMap<usize, (String, String, String)> = HashMap::new();
    let mut stream = res.bytes_stream();
    let mut buf = String::new();

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim().to_string();
            buf.drain(..=pos);
            let Some(data) = line.strip_prefix("data:") else { continue };
            let data = data.trim();
            if data == "[DONE]" || data.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
            let delta = &v["choices"][0]["delta"];
            if let Some(t) = delta["content"].as_str() {
                if !t.is_empty() {
                    text.push_str(t);
                    on_token(t);
                }
            }
            if let Some(tcs) = delta["tool_calls"].as_array() {
                for tc in tcs {
                    let idx = tc["index"].as_u64().unwrap_or(0) as usize;
                    let entry = calls.entry(idx).or_default();
                    if let Some(id) = tc["id"].as_str() {
                        entry.0 = id.to_string();
                    }
                    if let Some(name) = tc["function"]["name"].as_str() {
                        entry.1.push_str(name);
                    }
                    if let Some(args) = tc["function"]["arguments"].as_str() {
                        entry.2.push_str(args);
                    }
                }
            }
        }
    }

    let mut tool_calls: Vec<ToolCall> = calls
        .into_iter()
        .map(|(_, (id, name, args))| ToolCall {
            id: if id.is_empty() { format!("call_{name}") } else { id },
            name,
            args: serde_json::from_str(&args).unwrap_or_default(),
        })
        .collect();
    tool_calls.sort_by_key(|c| c.id.clone());
    Ok(ChatOutcome { text, tool_calls })
}

// ---------------------------------------------------------------------------
// Ollama (NDJSON stream)
// ---------------------------------------------------------------------------

async fn chat_ollama<F: FnMut(&str)>(
    s: &EvaSettings,
    messages: &[InternalMsg],
    tools: &[ToolDef],
    on_token: &mut F,
) -> Result<ChatOutcome, String> {
    let client = reqwest::Client::new();
    let msgs: Vec<Value> = messages.iter().map(|m| {
        let mut v = json!({ "role": m.role, "content": m.content });
        if let Some(img) = &m.image {
            let b64 = img.split(',').nth(1).unwrap_or(img);
            v["images"] = json!([b64]);
        }
        if let Some(calls) = &m.tool_calls {
            v["tool_calls"] = Value::Array(calls.iter().map(|c| json!({
                "function": { "name": c.name, "arguments": c.args }
            })).collect());
        }
        v
    }).collect();
    let tools_json: Vec<Value> = tools.iter().map(|t| json!({
        "type": "function",
        "function": { "name": t.name, "description": t.description, "parameters": t.parameters }
    })).collect();

    let res = client
        .post(format!("{}/api/chat", provider_base(s)))
        .json(&json!({ "model": s.model, "messages": msgs, "tools": tools_json, "stream": true }))
        .send()
        .await
        .map_err(|e| format!("Cannot reach Ollama: {e}. Is it running?"))?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("Ollama error ({status}): {}", &text.chars().take(300).collect::<String>()));
    }

    let mut text = String::new();
    let mut tool_calls = Vec::new();
    let mut stream = res.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim().to_string();
            buf.drain(..=pos);
            if line.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(t) = v["message"]["content"].as_str() {
                if !t.is_empty() {
                    text.push_str(t);
                    on_token(t);
                }
            }
            if let Some(tcs) = v["message"]["tool_calls"].as_array() {
                for tc in tcs {
                    tool_calls.push(ToolCall {
                        id: format!("call_{}", tc["function"]["name"].as_str().unwrap_or("tool")),
                        name: tc["function"]["name"].as_str().unwrap_or_default().to_string(),
                        args: tc["function"]["arguments"].as_object()
                            .map(|o| o.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                            .unwrap_or_default(),
                    });
                }
            }
        }
    }
    Ok(ChatOutcome { text, tool_calls })
}

// ---------------------------------------------------------------------------
// Anthropic (SSE)
// ---------------------------------------------------------------------------

async fn chat_anthropic<F: FnMut(&str)>(
    s: &EvaSettings,
    messages: &[InternalMsg],
    tools: &[ToolDef],
    on_token: &mut F,
) -> Result<ChatOutcome, String> {
    let client = reqwest::Client::new();
    let system = messages.iter().find(|m| m.role == "system").map(|m| m.content.clone()).unwrap_or_default();

    let mut msgs: Vec<Value> = Vec::new();
    for m in messages.iter().filter(|m| m.role != "system") {
        match m.role.as_str() {
            "user" => {
                if let Some(img) = &m.image {
                    let b64 = img.split(',').nth(1).unwrap_or(img);
                    msgs.push(json!({ "role": "user", "content": [
                        { "type": "text", "text": m.content },
                        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64 } }
                    ]}));
                } else {
                    msgs.push(json!({ "role": "user", "content": m.content }));
                }
            }
            "assistant" => {
                let mut content = Vec::new();
                if !m.content.is_empty() {
                    content.push(json!({ "type": "text", "text": m.content }));
                }
                if let Some(calls) = &m.tool_calls {
                    for c in calls {
                        content.push(json!({ "type": "tool_use", "id": c.id, "name": c.name, "input": c.args }));
                    }
                }
                msgs.push(json!({ "role": "assistant", "content": content }));
            }
            "tool" => msgs.push(json!({ "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": m.tool_call_id.clone().unwrap_or_default(), "content": m.content }
            ]})),
            _ => {}
        }
    }

    let tools_json: Vec<Value> = tools.iter().map(|t| json!({
        "name": t.name, "description": t.description, "input_schema": t.parameters
    })).collect();

    let res = client
        .post(format!("{}/messages", provider_base(s)))
        .header("x-api-key", &s.api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&json!({
            "model": s.model, "max_tokens": 4096, "system": system,
            "messages": msgs, "tools": tools_json, "stream": true
        }))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("Anthropic error ({status}): {}", &text.chars().take(300).collect::<String>()));
    }

    let mut text = String::new();
    let mut tool_calls: Vec<ToolCall> = Vec::new();
    let mut current: Option<(String, String, String)> = None; // (id, name, args_json)
    let mut stream = res.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim().to_string();
            buf.drain(..=pos);
            let Some(data) = line.strip_prefix("data:") else { continue };
            let Ok(v) = serde_json::from_str::<Value>(data.trim()) else { continue };
            match v["type"].as_str() {
                Some("content_block_start") => {
                    let block = &v["content_block"];
                    if block["type"] == "tool_use" {
                        current = Some((
                            block["id"].as_str().unwrap_or_default().to_string(),
                            block["name"].as_str().unwrap_or_default().to_string(),
                            String::new(),
                        ));
                    }
                }
                Some("content_block_delta") => {
                    let delta = &v["delta"];
                    if let Some(t) = delta["text"].as_str() {
                        text.push_str(t);
                        on_token(t);
                    }
                    if let Some(p) = delta["partial_json"].as_str() {
                        if let Some(cur) = &mut current {
                            cur.2.push_str(p);
                        }
                    }
                }
                Some("content_block_stop") => {
                    if let Some((id, name, args)) = current.take() {
                        tool_calls.push(ToolCall {
                            id,
                            name,
                            args: serde_json::from_str(&args).unwrap_or_default(),
                        });
                    }
                }
                _ => {}
            }
        }
    }
    Ok(ChatOutcome { text, tool_calls })
}

// ---------------------------------------------------------------------------
// Test + embeddings
// ---------------------------------------------------------------------------

pub async fn test_connection(s: &EvaSettings) -> TestResult {
    let msgs = vec![InternalMsg { role: "user".into(), content: "Reply with the single word: ready".into(), ..Default::default() }];
    match chat(s, &msgs, &[], |_| {}).await {
        Ok(out) => TestResult {
            ok: true,
            message: format!("Connected. Model replied: {}", out.text.chars().take(80).collect::<String>()),
        },
        Err(e) => TestResult { ok: false, message: e },
    }
}

/// Embed texts with Ollama or OpenAI-compatible endpoints. None → BM25-only.
pub async fn embed(s: &EvaSettings, texts: &[String]) -> Option<Vec<Vec<f64>>> {
    let client = reqwest::Client::new();
    let model = if s.embedding_model.is_empty() { "nomic-embed-text" } else { &s.embedding_model };
    if s.provider == "ollama" {
        let mut out = Vec::new();
        for t in texts {
            let prompt: String = t.chars().take(4000).collect();
            let res = client
                .post(format!("{}/api/embeddings", provider_base(s)))
                .json(&json!({ "model": model, "prompt": prompt }))
                .send()
                .await
                .ok()?;
            let v: Value = res.json().await.ok()?;
            let vec: Vec<f64> = v["embedding"].as_array()?.iter().filter_map(|x| x.as_f64()).collect();
            out.push(vec);
        }
        Some(out)
    } else if s.provider == "openai" || s.provider == "custom" {
        if s.api_key.is_empty() && s.provider == "openai" {
            return None;
        }
        let inputs: Vec<String> = texts.iter().map(|t| t.chars().take(4000).collect()).collect();
        let mut req = client
            .post(format!("{}/embeddings", provider_base(s)))
            .json(&json!({ "model": model, "input": inputs }));
        if !s.api_key.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", s.api_key));
        }
        let v: Value = req.send().await.ok()?.json().await.ok()?;
        let out: Vec<Vec<f64>> = v["data"].as_array()?.iter()
            .map(|d| d["embedding"].as_array().map(|a| a.iter().filter_map(|x| x.as_f64()).collect()).unwrap_or_default())
            .collect();
        Some(out)
    } else {
        None
    }
}

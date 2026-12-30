use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Eva settings — mirrors src/shared/types.ts (the renderer contract).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EvaSettings {
    pub provider: String,
    pub model: String,
    pub api_key: String,
    pub base_url: String,

    pub voice_enabled: bool,
    pub stt_provider: String,
    pub tts_provider: String,
    pub tts_voice: String,
    pub auto_speak: bool,
    pub wake_word: bool,
    pub voice_rate: f64,
    pub voice_pitch: f64,
    pub push_to_talk_toggle: bool,

    pub notes_folder: String,
    pub memory_enabled: bool,
    pub memory_top_k: usize,
    pub semantic_memory: bool,
    pub embedding_model: String,
    pub persist_history: bool,

    pub screen_vision: bool,
    pub screen_control: bool,
    pub drawing: bool,

    pub require_confirmation: bool,
    pub confirm_timeout_sec: u64,
    pub plan_mode: bool,
    pub blocked_apps: Vec<String>,
    pub always_allow_tools: Vec<String>,
    pub workflows: Vec<Workflow>,

    pub shortcut: String,
    pub theme: String,
    pub start_minimized: bool,
}

impl Default for EvaSettings {
    fn default() -> Self {
        Self {
            provider: "openai".into(),
            model: "gpt-4o-mini".into(),
            api_key: String::new(),
            base_url: "https://api.openai.com/v1".into(),

            voice_enabled: true,
            stt_provider: "webspeech".into(),
            tts_provider: "system".into(),
            tts_voice: "default".into(),
            auto_speak: true,
            wake_word: false,
            voice_rate: 1.0,
            voice_pitch: 1.0,
            push_to_talk_toggle: false,

            notes_folder: String::new(),
            memory_enabled: true,
            memory_top_k: 6,
            semantic_memory: false,
            embedding_model: "nomic-embed-text".into(),
            persist_history: true,

            screen_vision: true,
            screen_control: true,
            drawing: true,

            require_confirmation: true,
            confirm_timeout_sec: 20,
            plan_mode: false,
            blocked_apps: Vec::new(),
            always_allow_tools: Vec::new(),
            workflows: Vec::new(),

            shortcut: "CommandOrControl+Shift+Space".into(),
            theme: "dark".into(),
            start_minimized: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Workflow {
    pub id: String,
    pub name: String,
    pub trigger: String,
    pub steps: Vec<WorkflowStep>,
}

impl Default for Workflow {
    fn default() -> Self {
        Self { id: String::new(), name: String::new(), trigger: String::new(), steps: Vec::new() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkflowStep {
    pub tool: String,
    #[serde(default)]
    pub args: HashMap<String, serde_json::Value>,
}

impl Default for WorkflowStep {
    fn default() -> Self {
        Self { tool: String::new(), args: HashMap::new() }
    }
}

// ---------------------------------------------------------------------------
// Chat / agent
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub args: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct InternalMsg {
    pub role: String, // system | user | assistant | tool
    #[serde(default)]
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>, // data URL
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDef {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
    pub risk: String, // safe | confirm
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryChunk {
    pub id: String,
    pub path: String,
    pub title: String,
    pub text: String,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryStatus {
    pub folder: String,
    pub files: usize,
    pub chunks: usize,
    pub ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub ts: u64,
    pub tool: String,
    pub args: HashMap<String, serde_json::Value>,
    pub result: String,
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionStatus {
    #[serde(rename = "screenRecording")]
    pub screen_recording: String,
    pub accessibility: String,
    pub microphone: String,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscribeResult {
    pub text: String,
    pub provider: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtsResult {
    #[serde(rename = "audioBase64")]
    pub audio_base64: String,
    pub mime: String,
}

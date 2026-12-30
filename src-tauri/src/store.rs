use crate::types::EvaSettings;
use std::path::PathBuf;

/// JSON settings store in the app data dir (API key lives only here and is
/// sent only to the provider the user configured).
pub struct Store {
    file: PathBuf,
    pub settings: EvaSettings,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        let file = dir.join("settings.json");
        let settings = Self::load(&file);
        Self { file, settings }
    }

    fn load(file: &PathBuf) -> EvaSettings {
        if let Ok(raw) = std::fs::read_to_string(file) {
            if let Ok(s) = serde_json::from_str::<EvaSettings>(&raw) {
                return s;
            }
        }
        EvaSettings::default()
    }

    pub fn get(&self) -> EvaSettings {
        self.settings.clone()
    }

    pub fn set(&mut self, patch: serde_json::Value) -> EvaSettings {
        // Merge patch (camelCase JSON from the renderer) into current settings.
        let mut current = serde_json::to_value(&self.settings).unwrap_or(serde_json::json!({}));
        if let (Some(obj), Some(p)) = (current.as_object_mut(), patch.as_object()) {
            for (k, v) in p {
                obj.insert(k.clone(), v.clone());
            }
        }
        if let Ok(next) = serde_json::from_value::<EvaSettings>(current) {
            self.settings = next;
        }
        self.save();
        self.settings.clone()
    }

    pub fn reset(&mut self) -> EvaSettings {
        self.settings = EvaSettings::default();
        self.save();
        self.settings.clone()
    }

    fn save(&self) {
        if let Ok(json) = serde_json::to_string_pretty(&self.settings) {
            let _ = std::fs::write(&self.file, json);
        }
    }
}

/// Append-only JSONL audit log of every tool execution.
pub fn audit_path(dir: &PathBuf) -> PathBuf {
    dir.join("audit.jsonl")
}

pub fn log_audit(dir: &PathBuf, entry: &crate::types::AuditEntry) {
    if let Ok(line) = serde_json::to_string(entry) {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(audit_path(dir)) {
            let _ = writeln!(f, "{line}");
        }
    }
}

pub fn read_audit(dir: &PathBuf, limit: usize) -> Vec<crate::types::AuditEntry> {
    let Ok(raw) = std::fs::read_to_string(audit_path(dir)) else { return Vec::new() };
    let mut entries: Vec<crate::types::AuditEntry> = raw
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    entries.reverse();
    entries.truncate(limit);
    entries
}

pub fn clear_audit(dir: &PathBuf) {
    let _ = std::fs::write(audit_path(dir), "");
}

// ---------------------------------------------------------------------------
// Conversation history persistence
// ---------------------------------------------------------------------------

pub fn history_path(dir: &PathBuf) -> PathBuf {
    dir.join("history.json")
}

pub fn load_history(dir: &PathBuf) -> Vec<crate::types::InternalMsg> {
    let Ok(raw) = std::fs::read_to_string(history_path(dir)) else { return Vec::new() };
    let Ok(msgs) = serde_json::from_str::<Vec<crate::types::InternalMsg>>(&raw) else { return Vec::new() };
    let mut kept: Vec<crate::types::InternalMsg> = msgs
        .into_iter()
        .filter(|m| (m.role == "user" || m.role == "assistant") && !m.content.is_empty())
        .collect();
    if kept.len() > 60 {
        kept.drain(..kept.len() - 60);
    }
    kept
}

pub fn save_history(dir: &PathBuf, history: &[crate::types::InternalMsg]) {
    let mut clean: Vec<crate::types::InternalMsg> = history
        .iter()
        .filter(|m| (m.role == "user" || m.role == "assistant") && !m.content.is_empty())
        .map(|m| crate::types::InternalMsg { role: m.role.clone(), content: m.content.clone(), ..Default::default() })
        .collect();
    if clean.len() > 60 {
        clean.drain(..clean.len() - 60);
    }
    if let Ok(json) = serde_json::to_string_pretty(&clean) {
        let _ = std::fs::write(history_path(dir), json);
    }
}

pub fn clear_history_file(dir: &PathBuf) {
    let _ = std::fs::write(history_path(dir), "[]");
}

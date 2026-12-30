use crate::types::{EvaSettings, TranscribeResult, TtsResult};
use base64::Engine;

/// Server-side speech in the Rust backend (API key never reaches the webview):
/// Whisper transcription + OpenAI TTS.

fn openai_base(s: &EvaSettings) -> String {
    let base = if s.provider == "openai" || s.base_url.contains("openai.com") {
        "https://api.openai.com/v1"
    } else {
        s.base_url.trim_end_matches('/')
    };
    base.to_string()
}

pub async fn transcribe_whisper(s: &EvaSettings, audio: Vec<u8>, mime: &str) -> Result<TranscribeResult, String> {
    if s.api_key.is_empty() {
        return Err("Whisper transcription needs an OpenAI API key. Add one in Settings → Model, or switch speech-to-text to \"Browser (free)\".".into());
    }
    let ext = if mime.contains("wav") {
        "wav"
    } else if mime.contains("mp4") || mime.contains("m4a") {
        "m4a"
    } else if mime.contains("ogg") {
        "ogg"
    } else {
        "webm"
    };
    let part = reqwest::multipart::Part::bytes(audio)
        .file_name(format!("recording.{ext}"))
        .mime_str(mime)
        .map_err(|e| e.to_string())?;
    let form = reqwest::multipart::Form::new()
        .part("file", part)
        .text("model", "whisper-1");

    let client = reqwest::Client::new();
    let res = client
        .post(format!("{}/audio/transcriptions", openai_base(s)))
        .header("Authorization", format!("Bearer {}", s.api_key))
        .multipart(form)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("Whisper error ({status}): {}", &text.chars().take(300).collect::<String>()));
    }
    let v: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
    Ok(TranscribeResult {
        text: v["text"].as_str().unwrap_or_default().to_string(),
        provider: "whisper".into(),
    })
}

pub async fn synthesize_openai(s: &EvaSettings, text: &str) -> Result<TtsResult, String> {
    if s.api_key.is_empty() {
        return Err("OpenAI TTS needs an API key.".into());
    }
    let client = reqwest::Client::new();
    let res = client
        .post(format!("{}/audio/speech", openai_base(s)))
        .header("Authorization", format!("Bearer {}", s.api_key))
        .json(&serde_json::json!({
            "model": "tts-1",
            "voice": if s.tts_voice.is_empty() || s.tts_voice == "default" { "alloy" } else { &s.tts_voice },
            "input": text,
            "response_format": "mp3"
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("TTS error ({status}): {}", &text.chars().take(300).collect::<String>()));
    }
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    Ok(TtsResult {
        audio_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        mime: "audio/mpeg".into(),
    })
}

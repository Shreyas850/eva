import type { EvaSettings, TranscribeResult, TtsResult } from '../shared/types';

/**
 * Server-side speech helpers (main process, so API keys stay out of the renderer).
 *  - STT: OpenAI Whisper API (used when the user picks "whisper" in settings)
 *  - TTS: OpenAI TTS API (used when the user picks "openai" in settings)
 * The free defaults (Web Speech API / system voices) run in the renderer.
 */

function openAiBase(settings: EvaSettings): string {
  // Whisper/TTS always go to OpenAI proper, even if chat uses another provider.
  return 'https://api.openai.com/v1';
}

export async function transcribeWithWhisper(
  settings: EvaSettings,
  audio: Buffer,
  mime = 'audio/webm',
): Promise<TranscribeResult> {
  if (!settings.apiKey) {
    throw new Error('Whisper transcription needs an OpenAI API key. Add one in Settings → Model, or switch speech-to-text to "Browser (free)".');
  }
  const ext = mime.includes('wav') ? 'wav' : mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), `recording.${ext}`);
  form.append('model', 'whisper-1');

  const res = await fetch(`${openAiBase(settings)}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${settings.apiKey}` },
    body: form,
  });
  if (!res.ok) throw new Error(`Whisper error (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const json = (await res.json()) as { text?: string };
  return { text: (json.text ?? '').trim(), provider: 'whisper' };
}

export async function synthesizeWithOpenAi(settings: EvaSettings, text: string): Promise<TtsResult> {
  if (!settings.apiKey) {
    throw new Error('OpenAI TTS needs an API key. Add one in Settings → Model, or switch text-to-speech to "System voices (free)".');
  }
  const res = await fetch(`${openAiBase(settings)}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'tts-1',
      voice: settings.ttsVoice === 'default' ? 'alloy' : settings.ttsVoice,
      input: text.slice(0, 4000),
      response_format: 'mp3',
    }),
  });
  if (!res.ok) throw new Error(`TTS error (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return { audioBase64: buf.toString('base64'), mime: 'audio/mpeg' };
}

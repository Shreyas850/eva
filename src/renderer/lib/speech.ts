import { api } from './api';

/**
 * Speech in the renderer:
 *  - STT: Web Speech API (free, live partials) with a Whisper-API fallback
 *         via MediaRecorder when Web Speech is unavailable.
 *  - TTS: SpeechSynthesis (free system voices) or OpenAI TTS audio from main.
 */

export interface ListenHandlers {
  onPartial?: (text: string) => void;
  onFinal: (text: string) => void;
  onError?: (message: string) => void;
}

type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>>; resultIndex: number }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

function makeRecognition(): Recognition | null {
  const w = window as unknown as Record<string, unknown>;
  const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as (new () => Recognition) | undefined;
  if (!Ctor) return null;
  const r = new Ctor();
  r.continuous = false;
  r.interimResults = true;
  r.lang = navigator.language || 'en-US';
  return r;
}

export function supportsWebSpeech(): boolean {
  return makeRecognition() !== null;
}

let activeRecognition: Recognition | null = null;
let mediaRecorder: MediaRecorder | null = null;
let chunks: Blob[] = [];
let useWhisper = false;

export async function startListening(handlers: ListenHandlers, preferWhisper: boolean): Promise<void> {
  stopListening();
  useWhisper = preferWhisper;

  if (!preferWhisper) {
    const rec = makeRecognition();
    if (rec) {
      activeRecognition = rec;
      rec.onresult = (e) => {
        let final = '';
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const alt = e.results[i][0];
          // SpeechRecognitionResult has isFinal; approximate via index check.
          const isFinal = (e.results[i] as unknown as { isFinal?: boolean }).isFinal ?? i === e.results.length - 1;
          if (isFinal) final += alt.transcript;
          else interim += alt.transcript;
        }
        if (interim) handlers.onPartial?.(interim);
        if (final.trim()) handlers.onFinal(final.trim());
      };
      rec.onerror = (e) => {
        if (e.error === 'aborted') return;
        handlers.onError?.(`Microphone error: ${e.error}. Check microphone permission in Settings → Permissions.`);
      };
      rec.onend = () => {
        activeRecognition = null;
      };
      rec.start();
      return;
    }
  }

  // Whisper fallback: record audio, transcribe in main.
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    chunks = [];
    mediaRecorder = new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: mediaRecorder?.mimeType || 'audio/webm' });
      const buf = await blob.arrayBuffer();
      const base64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      try {
        const res = await api.transcribe(base64, blob.type);
        if (res.text) handlers.onFinal(res.text);
        else handlers.onError?.('Could not understand the audio. Try again.');
      } catch (err) {
        handlers.onError?.(err instanceof Error ? err.message : String(err));
      }
      mediaRecorder = null;
    };
    mediaRecorder.start();
  } catch {
    handlers.onError?.('Microphone access was denied. Enable it in Settings → Permissions.');
  }
}

export function stopListening(): void {
  if (activeRecognition) {
    try {
      activeRecognition.stop();
    } catch {
      // ignore
    }
    activeRecognition = null;
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try {
      mediaRecorder.stop();
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// TTS
// ---------------------------------------------------------------------------

let currentAudio: HTMLAudioElement | null = null;

export function speakSystem(
  text: string,
  voiceName?: string,
  rate = 1,
  pitch = 1,
): void {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const clean = text.replace(/[#*`_>\[\]]/g, '').slice(0, 2000);
  // Speak sentence-by-sentence so speech starts sooner and can be
  // interrupted cleanly (barge-in) between sentences.
  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]*|\S[^.!?]*$/g) ?? [clean];
  for (const sentence of sentences) {
    const utter = new SpeechSynthesisUtterance(sentence.trim());
    utter.rate = Math.min(2, Math.max(0.5, rate)) * 1.02;
    utter.pitch = Math.min(2, Math.max(0, pitch));
    if (voiceName && voiceName !== 'default') {
      const voice = window.speechSynthesis.getVoices().find((v) => v.name === voiceName);
      if (voice) utter.voice = voice;
    }
    window.speechSynthesis.speak(utter);
  }
}

// ---------------------------------------------------------------------------
// Wake word ("Hey Eva") — continuous low-cost Web Speech listening.
// ---------------------------------------------------------------------------

let wakeRecognition: Recognition | null = null;
let wakeWanted = false;

export function startWakeWord(onWake: () => void): void {
  wakeWanted = true;
  if (wakeRecognition) return;
  const rec = makeRecognition();
  if (!rec) return;
  wakeRecognition = rec;
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const transcript = e.results[i][0].transcript.toLowerCase();
      if (/\b(hey|ok|okay)\s+eva\b/.test(transcript)) {
        stopWakeWord();
        onWake();
        // Resume wake listening after a short cooldown.
        setTimeout(() => {
          if (wakeWanted) startWakeWord(onWake);
        }, 8000);
        return;
      }
    }
  };
  rec.onerror = () => {
    wakeRecognition = null;
    if (wakeWanted) setTimeout(() => startWakeWord(onWake), 2000);
  };
  rec.onend = () => {
    wakeRecognition = null;
    if (wakeWanted) setTimeout(() => startWakeWord(onWake), 500);
  };
  try {
    rec.start();
  } catch {
    wakeRecognition = null;
  }
}

export function stopWakeWord(): void {
  wakeWanted = false;
  if (wakeRecognition) {
    try {
      wakeRecognition.abort();
    } catch {
      // ignore
    }
    wakeRecognition = null;
  }
}

export function stopSpeaking(): void {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  currentAudio?.pause();
  currentAudio = null;
}

export function playAudio(base64: string, mime: string): void {
  stopSpeaking();
  currentAudio = new Audio(`data:${mime};base64,${base64}`);
  void currentAudio.play().catch(() => {
    // autoplay policies — ignore
  });
}

export function listSystemVoices(): string[] {
  if (!('speechSynthesis' in window)) return [];
  return window.speechSynthesis.getVoices().map((v) => v.name);
}

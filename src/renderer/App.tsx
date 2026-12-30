import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentEvent, ConfirmRequest, EvaSettings, MemoryStatus } from '../shared/types';
import { api } from './lib/api';
import { playAudio, speakSystem, startListening, startWakeWord, stopListening, stopSpeaking, stopWakeWord } from './lib/speech';

interface Entry {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  phase?: 'start' | 'done' | 'denied' | 'error';
}

let idCounter = 0;
const nextId = () => `e${++idCounter}`;

export default function App() {
  const [settings, setSettings] = useState<EvaSettings | null>(null);
  const [memory, setMemory] = useState<MemoryStatus | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [status, setStatus] = useState('Ready. Hold the mic or press your shortcut to talk.');
  const [orbState, setOrbState] = useState<'idle' | 'listening' | 'thinking' | 'speaking'>('idle');
  const [listening, setListening] = useState(false);
  const [partial, setPartial] = useState('');
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [confirmLeft, setConfirmLeft] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const streamingId = useRef<string | null>(null);
  const settingsRef = useRef<EvaSettings | null>(null);
  settingsRef.current = settings;
  const beginListeningRef = useRef<() => void>(() => {});

  // -- initial load ---------------------------------------------------------
  useEffect(() => {
    void api.getSettings().then(setSettings);
    void api.memoryStatus().then(setMemory);
    // Restore persisted conversation (history panel).
    void api.getHistory().then((h) => {
      if (h.length) {
        setEntries(h.map((m) => ({ id: nextId(), role: m.role as 'user' | 'assistant', text: m.content })));
      }
    });
    const offSettings = api.onSettingsChanged(setSettings);
    const offMemory = api.onMemoryChanged(setMemory);
    return () => {
      offSettings();
      offMemory();
    };
  }, []);

  // -- wake word ("Hey Eva") ---------------------------------------------------
  useEffect(() => {
    if (settings?.wakeWord && settings.voiceEnabled && !listening) {
      startWakeWord(() => beginListeningRef.current());
    } else {
      stopWakeWord();
    }
    return () => stopWakeWord();
  }, [settings?.wakeWord, settings?.voiceEnabled, listening]);

  // -- agent events ---------------------------------------------------------
  useEffect(() => {
    const off = api.onAgentEvent((e: AgentEvent) => {
      switch (e.type) {
        case 'status':
          if (e.status === 'speaking') {
            setOrbState('speaking');
            setStatus('Speaking…');
          } else {
            setStatus(e.status);
            setOrbState('thinking');
          }
          break;
        case 'token': {
          setOrbState('thinking');
          if (!streamingId.current) {
            const id = nextId();
            streamingId.current = id;
            setEntries((prev) => [...prev, { id, role: 'assistant', text: e.text }]);
          } else {
            const id = streamingId.current;
            setEntries((prev) => prev.map((en) => (en.id === id ? { ...en, text: en.text + e.text } : en)));
          }
          break;
        }
        case 'tool': {
          const label = `${e.name} ${e.phase === 'start' ? '…' : e.phase === 'denied' ? 'denied' : 'done'}`;
          setEntries((prev) => [...prev, { id: nextId(), role: 'tool', text: label, phase: e.phase }]);
          break;
        }
        case 'final': {
          streamingId.current = null;
          setBusy(false);
          setOrbState('idle');
          setStatus('Done.');
          break;
        }
        case 'error': {
          streamingId.current = null;
          setBusy(false);
          setOrbState('idle');
          setEntries((prev) => [...prev, { id: nextId(), role: 'assistant', text: `⚠️ ${e.message}` }]);
          setStatus('Something went wrong.');
          break;
        }
      }
    });
    return off;
  }, []);

  // -- speech events from main ---------------------------------------------
  useEffect(() => {
    const offPlay = api.onPlayAudio((res) => {
      setOrbState('speaking');
      playAudio(res.audioBase64, res.mime);
    });
    const offSpeak = api.onSpeakSystem((text) => {
      setOrbState('speaking');
      const s = settingsRef.current;
      speakSystem(text, s?.ttsVoice, s?.voiceRate ?? 1, s?.voicePitch ?? 1);
    });
    return () => {
      offPlay();
      offSpeak();
    };
  }, []);

  // -- confirmation requests -------------------------------------------------
  useEffect(() => {
    const off = api.onConfirmRequest((req) => {
      setConfirm(req);
      setConfirmLeft(Math.max(5, settingsRef.current?.confirmTimeoutSec ?? 20));
    });
    return off;
  }, []);

  useEffect(() => {
    if (!confirm) return;
    const t = setInterval(() => {
      setConfirmLeft((n) => {
        if (n <= 1) {
          clearInterval(t);
          setConfirm(null);
          return 0;
        }
        return n - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [confirm]);

  const respondConfirm = useCallback(
    (approved: boolean) => {
      if (!confirm) return;
      void api.respondConfirm(confirm.id, approved);
      setConfirm(null);
    },
    [confirm],
  );

  // -- auto-scroll -----------------------------------------------------------
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [entries, partial]);

  // -- sending ----------------------------------------------------------------
  const send = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || busy) return;
      setEntries((prev) => [...prev, { id: nextId(), role: 'user', text: trimmed }]);
      setBusy(true);
      setOrbState('thinking');
      setStatus('Thinking…');
      void api.sendMessage(trimmed);
    },
    [busy],
  );

  // -- voice ------------------------------------------------------------------
  const beginListening = useCallback(() => {
    if (listening) return;
    const s = settingsRef.current;
    if (!s?.voiceEnabled) {
      setStatus('Voice is off. Enable it in Settings → Voice.');
      return;
    }
    // Barge-in: starting to talk immediately silences Eva.
    stopSpeaking();
    setListening(true);
    setPartial('');
    setOrbState('listening');
    setStatus('Listening… speak now.');
    void startListening(
      {
        onPartial: setPartial,
        onFinal: (text) => {
          setListening(false);
          setPartial('');
          setOrbState('idle');
          send(text);
        },
        onError: (msg) => {
          setListening(false);
          setOrbState('idle');
          setStatus(msg);
        },
      },
      s.sttProvider === 'whisper',
    );
  }, [listening, send]);

  beginListeningRef.current = beginListening;

  const endListening = useCallback(() => {
    if (!listening) return;
    stopListening();
    setListening(false);
    setOrbState('idle');
    setStatus('Ready.');
  }, [listening]);

  // -- global shortcut → toggle listening --------------------------------------
  useEffect(() => {
    const off = api.onShortcut(() => {
      if (listening) endListening();
      else beginListening();
    });
    return off;
  }, [listening, beginListening, endListening]);

  // -- theme --------------------------------------------------------------------
  useEffect(() => {
    document.documentElement.dataset.theme = settings?.theme ?? 'dark';
  }, [settings?.theme]);

  const shortcutLabel = settings?.shortcut ?? '—';
  const memoryLabel = memory
    ? memory.ready
      ? `${memory.files} notes · ${memory.chunks} chunks`
      : memory.error ?? 'No notes folder'
    : '…';

  return (
    <div className="app">
      <div className="titlebar">
        <div className="brand">
          eva<span>.</span>
        </div>
        <div className="spacer" />
        <button className="icon-btn" title="Settings" onClick={() => void api.openSettings()}>
          ⚙
        </button>
        <button className="icon-btn" title="Quit" onClick={() => void api.quit()}>
          ✕
        </button>
      </div>

      <div className="orb-wrap">
        <div className={`orb ${orbState}`} />
        <div className="status-line">{status}</div>
        {listening && (
          <div className="waveform" aria-hidden>
            <i /><i /><i /><i /><i />
          </div>
        )}
        <div className="status-line" style={{ fontSize: 11.5, opacity: 0.8 }}>
          Memory: {memoryLabel}
        </div>
      </div>

      <div className="transcript" ref={scrollRef}>
        {entries.length === 0 && (
          <div className="empty-state">
            <div style={{ fontSize: 17, color: 'var(--text)' }}>Hi, I'm Eva.</div>
            <div>Hold the mic button (or press <kbd>{shortcutLabel}</kbd>) and talk to me.</div>
            <div className="hint">I can see your screen, read your notes, point, draw, click, and type — always asking before anything risky.</div>
          </div>
        )}
        {entries.map((e) =>
          e.role === 'tool' ? (
            <div key={e.id} className={`tool-chip ${e.phase ?? ''}`}>
              <span className="dot" />
              <code>{e.text}</code>
            </div>
          ) : (
            <div key={e.id} className={`msg ${e.role}`}>
              {e.text}
            </div>
          ),
        )}
        {partial && <div className="msg user partial">{partial}</div>}
      </div>

      <div className="composer">
        <button
          className={`mic-btn ${listening ? 'listening' : ''}`}
          title="Hold to talk"
          disabled={busy}
          onPointerDown={beginListening}
          onPointerUp={endListening}
          onPointerLeave={endListening}
        >
          🎙
        </button>
        <input
          type="text"
          placeholder="Type a message…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              send(input);
              setInput('');
            }
          }}
        />
        {busy ? (
          <button className="stop-btn" onClick={() => void api.stopAgent()}>
            Stop
          </button>
        ) : (
          <button
            className="send-btn"
            disabled={!input.trim()}
            onClick={() => {
              send(input);
              setInput('');
            }}
          >
            Send
          </button>
        )}
      </div>

      {confirm && (
        <div className="confirm-backdrop">
          <div className="confirm-card">
            <h3>Allow Eva to do this?</h3>
            <p>This action changes something on your screen. Eva will not do it without your say-so.</p>
            <div className="action">{confirm.description}</div>
            <p style={{ fontSize: 12 }}>Auto-denies in {confirmLeft}s.</p>
            <div className="confirm-actions">
              <button className="btn ghost" onClick={() => respondConfirm(false)}>
                Deny
              </button>
              <button className="btn primary" onClick={() => respondConfirm(true)}>
                Allow
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

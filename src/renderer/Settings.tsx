import { useCallback, useEffect, useState } from 'react';
import type { EvaSettings, MemoryStatus, PermissionStatus, ProviderId } from '../shared/types';
import { PROVIDERS } from '../shared/types';
import { api } from './lib/api';
import { listSystemVoices } from './lib/speech';

type Tab = 'model' | 'voice' | 'memory' | 'safety' | 'permissions';

const TABS: { id: Tab; label: string }[] = [
  { id: 'model', label: 'Model' },
  { id: 'voice', label: 'Voice' },
  { id: 'memory', label: 'Memory (notes)' },
  { id: 'safety', label: 'Features & safety' },
  { id: 'permissions', label: 'Permissions' },
];

function Toggle({
  on,
  onChange,
  label,
  help,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  help?: string;
}) {
  return (
    <div className="toggle-row">
      <div>
        <div className="t-label">{label}</div>
        {help && <div className="t-help">{help}</div>}
      </div>
      <button className={`switch ${on ? 'on' : ''}`} onClick={() => onChange(!on)} aria-pressed={on} />
    </div>
  );
}

export default function Settings() {
  const [settings, setSettings] = useState<EvaSettings | null>(null);
  const [tab, setTab] = useState<Tab>('model');
  const [memory, setMemory] = useState<MemoryStatus | null>(null);
  const [perms, setPerms] = useState<PermissionStatus | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [voices, setVoices] = useState<string[]>([]);

  useEffect(() => {
    void api.getSettings().then(setSettings);
    void api.memoryStatus().then(setMemory);
    void api.permissions().then(setPerms);
    setVoices(listSystemVoices());
    const off = api.onSettingsChanged(setSettings);
    return off;
  }, []);

  const patch = useCallback(
    (p: Partial<EvaSettings>) => {
      void api.setSettings(p).then(setSettings);
    },
    [],
  );

  if (!settings) return <div className="settings-body">Loading…</div>;

  const provider = PROVIDERS.find((p) => p.id === settings.provider) ?? PROVIDERS[0];

  const pickFolder = async () => {
    const folder = await api.pickNotesFolder();
    if (folder) {
      patch({ notesFolder: folder });
      setMemory(await api.memoryReload());
    }
  };

  const testConnection = async () => {
    setTesting(true);
    setTestResult(null);
    const res = await api.testConnection();
    setTestResult(res);
    setTesting(false);
  };

  return (
    <div className="settings">
      <nav className="settings-nav">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
        <div style={{ flex: 1 }} />
        <button
          onClick={() => {
            if (confirm('Reset all settings to defaults?')) void api.resetSettings().then(setSettings);
          }}
        >
          Reset settings
        </button>
      </nav>

      <div className="settings-body">
        {tab === 'model' && (
          <>
            <h2>Model</h2>
            <div className="sub">Choose a cloud model or run one locally. Eva only talks to the provider you pick.</div>

            <div className="field">
              <label>Provider</label>
              <select
                value={settings.provider}
                onChange={(e) => {
                  const id = e.target.value as ProviderId;
                  const info = PROVIDERS.find((p) => p.id === id)!;
                  patch({ provider: id, model: info.defaultModel, baseUrl: info.defaultBaseUrl });
                }}
              >
                {PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
              <div className="help">{provider.description}</div>
            </div>

            <div className="field">
              <label>Model</label>
              <input
                type="text"
                value={settings.model}
                onChange={(e) => patch({ model: e.target.value })}
                placeholder={provider.defaultModel}
              />
              <div className="help">
                {provider.local
                  ? 'Pull a model first, e.g. `ollama pull llama3.1:8b` (or a vision model like `llava` for screen understanding).'
                  : 'Examples: gpt-4o-mini, gpt-4o, claude-sonnet-4-5.'}
              </div>
            </div>

            {provider.requiresApiKey && (
              <div className="field">
                <label>API key</label>
                <input
                  type="password"
                  value={settings.apiKey}
                  onChange={(e) => patch({ apiKey: e.target.value })}
                  placeholder="sk-…"
                  autoComplete="off"
                />
                <div className="help">Stored only on this machine. Sent only to the provider above.</div>
              </div>
            )}

            {(settings.provider === 'ollama' || settings.provider === 'custom') && (
              <div className="field">
                <label>Base URL</label>
                <input
                  type="text"
                  value={settings.baseUrl}
                  onChange={(e) => patch({ baseUrl: e.target.value })}
                  placeholder={provider.defaultBaseUrl}
                />
              </div>
            )}

            <div className="row">
              <button className="btn primary" disabled={testing} onClick={() => void testConnection()}>
                {testing ? 'Testing…' : 'Test connection'}
              </button>
              {testResult && (
                <span className={`test-result ${testResult.ok ? 'ok' : 'bad'}`}>{testResult.message}</span>
              )}
            </div>
          </>
        )}

        {tab === 'voice' && (
          <>
            <h2>Voice</h2>
            <div className="sub">Talk to Eva with your mic; she answers out loud.</div>

            <Toggle
              on={settings.voiceEnabled}
              onChange={(v) => patch({ voiceEnabled: v })}
              label="Voice enabled"
              help="Master switch for microphone input and spoken replies."
            />
            <Toggle
              on={settings.autoSpeak}
              onChange={(v) => patch({ autoSpeak: v })}
              label="Speak replies automatically"
              help="Eva reads her answers aloud. Turn off if you prefer to read."
            />

            <div className="field" style={{ marginTop: 18 }}>
              <label>Speech-to-text</label>
              <select
                value={settings.sttProvider}
                onChange={(e) => patch({ sttProvider: e.target.value as EvaSettings['sttProvider'] })}
              >
                <option value="webspeech">Browser speech recognition (free, live)</option>
                <option value="whisper">OpenAI Whisper (needs API key, more accurate)</option>
              </select>
              <div className="help">
                Browser recognition is free and instant. Whisper is better in noisy rooms but uses your OpenAI key.
              </div>
            </div>

            <div className="field">
              <label>Text-to-speech</label>
              <select
                value={settings.ttsProvider}
                onChange={(e) => patch({ ttsProvider: e.target.value as EvaSettings['ttsProvider'] })}
              >
                <option value="system">System voices (free)</option>
                <option value="openai">OpenAI TTS (needs API key, natural)</option>
              </select>
            </div>

            {settings.ttsProvider === 'system' && (
              <div className="field">
                <label>System voice</label>
                <select
                  value={settings.ttsVoice}
                  onChange={(e) => patch({ ttsVoice: e.target.value })}
                >
                  <option value="default">Default</option>
                  {voices.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {settings.ttsProvider === 'openai' && (
              <div className="field">
                <label>OpenAI voice</label>
                <select value={settings.ttsVoice} onChange={(e) => patch({ ttsVoice: e.target.value })}>
                  {['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </>
        )}

        {tab === 'memory' && (
          <>
            <h2>Memory (notes)</h2>
            <div className="sub">
              Your notes folder is Eva's source of truth. She searches it before answering and cites it instead of guessing.
            </div>

            <Toggle
              on={settings.memoryEnabled}
              onChange={(v) => patch({ memoryEnabled: v })}
              label="Use notes as memory"
              help="Retrieve relevant notes for every question and treat them as ground truth."
            />

            <div className="field" style={{ marginTop: 18 }}>
              <label>Notes folder</label>
              <div className="row">
                <input
                  type="text"
                  className="grow"
                  value={settings.notesFolder}
                  onChange={(e) => patch({ notesFolder: e.target.value })}
                  placeholder="/path/to/your/notes"
                />
                <button className="btn" onClick={() => void pickFolder()}>
                  Choose…
                </button>
              </div>
              <div className="help">Markdown and text files, recursively. Eva watches the folder and re-indexes on change.</div>
            </div>

            <div className="card">
              <h3>Index status</h3>
              {memory ? (
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <span className={`pill ${memory.ready ? 'ok' : 'warn'}`}>{memory.ready ? 'Ready' : 'Not ready'}</span>
                  <span className="pill">{memory.files} files</span>
                  <span className="pill">{memory.chunks} chunks</span>
                  {memory.error && <span className="pill bad">{memory.error}</span>}
                  <button className="btn" onClick={() => void api.memoryReload().then(setMemory)}>
                    Re-index
                  </button>
                </div>
              ) : (
                'Loading…'
              )}
            </div>

            <div className="field">
              <label>Notes retrieved per question: {settings.memoryTopK}</label>
              <input
                type="range"
                min={1}
                max={15}
                value={settings.memoryTopK}
                onChange={(e) => patch({ memoryTopK: Number(e.target.value) })}
              />
              <div className="help">More = richer context, but slower and more tokens. 6 is a good default.</div>
            </div>
          </>
        )}

        {tab === 'safety' && (
          <>
            <h2>Features &amp; safety</h2>
            <div className="sub">Turn capabilities on or off. Risky actions always ask first unless you turn that off.</div>

            <Toggle
              on={settings.screenVision}
              onChange={(v) => patch({ screenVision: v })}
              label="Screen vision"
              help="Eva can look at your screen to understand what you're working on."
            />
            <Toggle
              on={settings.screenControl}
              onChange={(v) => patch({ screenControl: v })}
              label="Screen control"
              help="Let Eva move the mouse, click, type, and press keys. Off = she can only look and talk."
            />
            <Toggle
              on={settings.drawing}
              onChange={(v) => patch({ drawing: v })}
              label="Pointing & drawing"
              help="Let Eva draw arrows, circles, and highlights on your screen."
            />
            <Toggle
              on={settings.requireConfirmation}
              onChange={(v) => patch({ requireConfirmation: v })}
              label="Ask before risky actions"
              help="Recommended: Eva asks before clicking, typing, or opening things. Turn off only if you fully trust her."
            />

            <div className="field" style={{ marginTop: 18 }}>
              <label>Confirmation timeout: {settings.confirmTimeoutSec}s</label>
              <input
                type="range"
                min={5}
                max={60}
                value={settings.confirmTimeoutSec}
                onChange={(e) => patch({ confirmTimeoutSec: Number(e.target.value) })}
              />
              <div className="help">If you don't answer in time, the action is denied.</div>
            </div>

            <div className="field">
              <label>Talk shortcut (global)</label>
              <input
                type="text"
                value={settings.shortcut}
                onChange={(e) => patch({ shortcut: e.target.value })}
                placeholder="CommandOrControl+Shift+Space"
              />
              <div className="help">
                Press it to start/stop talking from anywhere. Electron format, e.g. <code>CommandOrControl+Shift+Space</code>.
                Changes apply immediately.
              </div>
            </div>

            <div className="field">
              <label>Appearance</label>
              <select
                value={settings.theme}
                onChange={(e) => patch({ theme: e.target.value as EvaSettings['theme'] })}
              >
                <option value="dark">Dark</option>
                <option value="light">Light</option>
              </select>
            </div>
            <Toggle
              on={settings.startMinimized}
              onChange={(v) => patch({ startMinimized: v })}
              label="Start minimized"
              help="Eva starts in the tray and waits for your shortcut."
            />
          </>
        )}

        {tab === 'permissions' && (
          <>
            <h2>Permissions</h2>
            <div className="sub">Eva needs these to see your screen, control input, and hear you.</div>

            {perms && perms.platform === 'darwin' ? (
              <>
                <div className="toggle-row">
                  <div>
                    <div className="t-label">Screen recording</div>
                    <div className="t-help">Lets Eva see your screen. Status: {perms.screenRecording}</div>
                  </div>
                  <button className="btn" onClick={() => void api.openPermissionSettings('screen')}>
                    Open settings
                  </button>
                </div>
                <div className="toggle-row">
                  <div>
                    <div className="t-label">Microphone</div>
                    <div className="t-help">Lets you talk to Eva. Status: {perms.microphone}</div>
                  </div>
                  <button className="btn" onClick={() => void api.openPermissionSettings('microphone')}>
                    Open settings
                  </button>
                </div>
                <div className="card" style={{ marginTop: 16 }}>
                  <h3>Accessibility (macOS)</h3>
                  <p style={{ fontSize: 13, color: 'var(--text-dim)', lineHeight: 1.5 }}>
                    For mouse/keyboard control, also enable Eva under <b>System Settings → Privacy &amp; Security → Accessibility</b>.
                    If clicking/typing doesn't work, that's the usual cause.
                  </p>
                  <button className="btn" onClick={() => void api.openPermissionSettings('accessibility')}>
                    Open accessibility settings
                  </button>
                </div>
              </>
            ) : (
              <div className="card">
                <p style={{ fontSize: 13.5, color: 'var(--text-dim)', lineHeight: 1.6 }}>
                  On {perms?.platform ?? 'this platform'}, Eva uses standard OS permissions. If screen capture or
                  input control fails, check that Eva is allowed screen-recording / accessibility access in your
                  system settings, and that your microphone is available.
                </p>
                <button className="btn" onClick={() => void api.permissions().then(setPerms)}>
                  Refresh status
                </button>
              </div>
            )}

            <div className="card">
              <h3>About Eva</h3>
              <p style={{ fontSize: 13, color: 'var(--text-dim)', lineHeight: 1.6 }}>
                Eva is a local-first desktop assistant. Your notes, settings, and API keys stay on your machine.
                Only the text Eva needs to answer (your message, relevant notes, and — if enabled — a screenshot)
                is sent to the model provider you choose.
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

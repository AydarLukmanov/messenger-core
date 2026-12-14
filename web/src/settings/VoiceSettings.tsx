// Settings section for voice transcription: chooses among installed ASR providers (Gemini is built in).
import { useEffect, useState } from 'react';
import { api } from '../core/api';
import { errToast, toast } from '../core/store';
import { confirmDialog } from '../ui';

interface ProviderView {
  id: string;
  name: string;
  error?: string;
}

interface VoiceConfigView {
  provider: string;
  providers: ProviderView[];
  hasGeminiKey: boolean;
  geminiKeyInEnv: boolean;
}

export function VoiceSettings() {
  const [cfg, setCfg] = useState<VoiceConfigView | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    let alive = true;
    api<VoiceConfigView>('/api/voice/config').then(v => {
      if (alive) setCfg(v);
    }, () => {});
    return () => { alive = false; };
  }, []);

  const hasKey = !!cfg?.hasGeminiKey;
  const providers = cfg?.providers ?? [];

  const selectProvider = async (id: string) => {
    if (id === 'gemini' && !hasKey && !apiKey.trim()) {
      toast('Add a Gemini API key first');
      return;
    }
    setSaving(true);
    try {
      const next = await api<VoiceConfigView>('/api/voice/config', {
        provider: id,
        geminiApiKey: apiKey.trim() || undefined,
      });
      setCfg(next);
      if (apiKey.trim()) setApiKey('');
      const name = next.providers.find(p => p.id === next.provider)?.name || next.provider;
      toast('Switched transcription to ' + name);
    } catch (err) {
      errToast('Save transcription setting: ')(err);
    } finally {
      setSaving(false);
    }
  };

  const saveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const k = apiKey.trim();
    if (!k) return;
    setSaving(true);
    try {
      const next = await api<VoiceConfigView>('/api/voice/config', { geminiApiKey: k });
      setCfg(next);
      setApiKey('');
      toast('Gemini API key saved');
    } catch (err) {
      errToast('Save Gemini API key: ')(err);
    } finally {
      setSaving(false);
    }
  };

  const testKey = async () => {
    setTesting(true);
    try {
      const res = await api<{ ok: boolean; model?: string }>('/api/voice/config/test', {
        geminiApiKey: apiKey.trim() || undefined,
      });
      toast('Gemini key works (' + (res.model || 'gemini-3.5-transcribe') + ')');
    } catch (err) {
      errToast('Gemini key test: ')(err);
    } finally {
      setTesting(false);
    }
  };

  const clearKey = async () => {
    const ok = await confirmDialog({
      title: 'Clear Gemini API key?',
      body: 'Removes the saved Gemini API key from ~/.messenger/data/voice.json.',
      ok: 'Clear',
    });
    if (!ok) return;
    setSaving(true);
    try {
      const next = await api<VoiceConfigView>('/api/voice/config', { clearKey: true });
      setCfg(next);
      setApiKey('');
      toast('Gemini API key cleared');
    } catch (err) {
      errToast('Clear Gemini API key: ')(err);
    } finally {
      setSaving(false);
    }
  };

  const keyPlaceholder = cfg?.geminiKeyInEnv
    ? 'Using GEMINI_API_KEY from .env'
    : hasKey
      ? 'Saved (leave blank to keep)'
      : 'Paste Gemini API key (AIza…)';

  const currentProvider = providers.find(p => p.id === cfg?.provider);

  return (
    <section>
      <h4>Voice &amp; transcription</h4>
      {providers.length > 1 && (
        <div className="st-row">
          <div className="st-lb">
            <b>Transcription provider</b>
            <small>
              Applies to voice-message transcripts and 🗣 dictation.
              {currentProvider?.error ? ' ' + currentProvider.error : ''}
            </small>
          </div>
          <div className="st-ctl">
            <select
              aria-label="Transcription provider"
              value={cfg?.provider || 'gemini'}
              disabled={saving}
              onChange={e => { void selectProvider(e.target.value); }}
            >
              {providers.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
        </div>
      )}

      <form className="st-x-form" onSubmit={saveKey}>
        <div className="st-row">
          <div className="st-lb">
            <b>Gemini API key</b>
            <small>
              Stays local in <code>~/.messenger/data/voice.json</code> (or set <code>GEMINI_API_KEY</code> in <code>~/.messenger/.env</code>).
              {' '}Check Free Tier status at{' '}
              <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">aistudio.google.com/apikey</a>.
            </small>
          </div>
          <div className="st-ctl">
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={apiKey}
              placeholder={keyPlaceholder}
              onChange={e => setApiKey(e.target.value)}
            />
          </div>
        </div>
        <div className="st-links">
          <button type="submit" disabled={saving || !apiKey.trim()}>{saving ? 'Saving…' : 'Save key'}</button>
          <button type="button" disabled={testing || (!hasKey && !apiKey.trim())} onClick={() => { void testKey(); }}>
            {testing ? 'Testing…' : 'Test key'}
          </button>
          {hasKey && !cfg?.geminiKeyInEnv && (
            <button type="button" disabled={saving} onClick={() => { void clearKey(); }}>Clear key</button>
          )}
        </div>
      </form>
    </section>
  );
}

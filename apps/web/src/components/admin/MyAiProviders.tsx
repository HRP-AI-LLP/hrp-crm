/**
 * Per-user AI providers: any user can add their own AI model API keys (and use their local models
 * client-side) so they can use AI even without the admin granting built-in workspace AI.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, get, patch, post } from '../../lib/api';
import { useToast } from '../ui';

type Prov = { id: string; provider: string; label: string; model: string; base_url: string | null; key_hint: string | null; allow_pii: boolean; priority: number; is_enabled: boolean; last_error?: string | null };
type Resp = { encryptionConfigured: boolean; builtinAccess: boolean; items: Prov[] };
const KINDS: [string, string][] = [
  ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['gemini', 'Google Gemini'], ['groq', 'Groq'],
  ['openrouter', 'OpenRouter'], ['openai_compatible', 'OpenAI-compatible / self-hosted'],
];

export function MyAiProvidersTab() {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['my-ai'], queryFn: () => get<Resp>('/api/ai/me/ai-providers') });
  const [provider, setProvider] = useState('openai');
  const [label, setLabel] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['my-ai'] });
  const add = async () => {
    if (!apiKey.trim()) { toast('Enter the API key', true); return; }
    setBusy(true);
    try {
      await post('/api/ai/me/ai-providers', { provider, label: label.trim() || undefined, model: model.trim() || undefined, baseUrl: baseUrl.trim() || undefined, apiKey: apiKey.trim() });
      setApiKey(''); setLabel(''); setModel(''); setBaseUrl('');
      toast('Provider added'); refresh();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const toggle = async (p: Prov) => { try { await patch(`/api/ai/me/ai-providers/${p.id}`, { isEnabled: !p.is_enabled }); refresh(); } catch (e) { toast((e as Error).message, true); } };
  const remove = async (p: Prov) => { if (!confirm(`Remove ${p.label}?`)) return; try { await del(`/api/ai/me/ai-providers/${p.id}`); refresh(); } catch (e) { toast((e as Error).message, true); } };
  const test = async (p: Prov) => { setBusy(true); try { const r = await post<{ ok: boolean; reply?: string; error?: string }>(`/api/ai/me/ai-providers/${p.id}/test`, {}); toast(r.ok ? `Works: "${r.reply}"` : `Failed: ${r.error}`, !r.ok); refresh(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };

  const data = q.data;
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div>
        <h2 style={{ margin: '0 0 4px' }}>My AI providers</h2>
        <p className="muted small" style={{ margin: 0 }}>Add your own AI model API keys to use AI in SanchalanOS. Your keys are encrypted and never shown again. You can also connect local models (Ollama, Whisper, etc.) per device under the assistant's Voice-models settings.</p>
      </div>
      {data && (data.builtinAccess
        ? <p className="notice small" style={{ background: 'var(--surface)' }}>You already have access to the workspace's built-in AI. Adding your own providers here is optional — they'll be used in addition.</p>
        : <p className="notice small">You don't have access to the workspace's built-in AI. Add at least one provider here (or ask an admin to grant you access) to use AI features.</p>)}
      {data && !data.encryptionConfigured && <p className="notice small">Encryption isn't configured on this server, so keys can't be stored. Ask an admin.</p>}

      <div className="panel stack" style={{ gap: 8 }}>
        <b>Add a provider</b>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <select value={provider} onChange={(e) => setProvider(e.target.value)}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <input placeholder="Label (optional)" value={label} onChange={(e) => setLabel(e.target.value)} />
          <input placeholder="Model (optional — uses a sensible default)" value={model} onChange={(e) => setModel(e.target.value)} style={{ minWidth: 220 }} />
        </div>
        {(provider === 'openai_compatible' || provider === 'openai') && <input placeholder={provider === 'openai_compatible' ? 'Base URL (https://… required)' : 'Base URL (optional, e.g. Azure OpenAI)'} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />}
        <div className="row" style={{ gap: 8 }}>
          <input type="password" placeholder="API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} style={{ flex: 1, minWidth: 220 }} />
          <button type="button" className="btn primary sm" disabled={busy} onClick={add}>Add</button>
        </div>
      </div>

      <div className="stack" style={{ gap: 6 }}>
        {(data?.items ?? []).map((p) => (
          <div key={p.id} className="panel row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <div>
              <b>{p.label}</b> <span className="small muted">{p.provider} · {p.model} · key {p.key_hint}</span>
              {p.last_error && <div className="small" style={{ color: 'var(--danger, #dc2626)' }}>{p.last_error}</div>}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn ghost sm" disabled={busy} onClick={() => test(p)}>Test</button>
              <button type="button" className="btn ghost sm" onClick={() => toggle(p)}>{p.is_enabled ? 'Disable' : 'Enable'}</button>
              <button type="button" className="btn ghost sm" onClick={() => remove(p)}>Remove</button>
            </div>
          </div>
        ))}
        {data && !data.items.length && <p className="muted small">No providers yet.</p>}
      </div>
    </div>
  );
}

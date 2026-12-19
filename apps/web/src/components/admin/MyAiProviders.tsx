/**
 * Per-user AI providers: any user can add their own AI model API keys and local models (Ollama,
 * self-hosted, …). The router always tries local inference first, then the user's own cloud keys,
 * then the admin-granted workspace AI. The same <AddAiProvider> form powers the admin "AI models"
 * tab (workspace keys) via the `endpoint` prop.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { del, get, patch, post } from '../../lib/api';
import { useToast } from '../ui';

type Prov = { id: string; provider: string; label: string; model: string; base_url: string | null; key_hint: string | null; allow_pii: boolean; priority: number; is_enabled: boolean; local?: boolean; last_error?: string | null };
type Resp = { encryptionConfigured: boolean; builtinAccess: boolean; items: Prov[] };

type CatalogField = { required: boolean; label: string; placeholder: string; prefill?: string };
type CatalogEntry = {
  id: string;
  kind: string;
  label: string;
  group: 'local' | 'major' | 'gateway' | 'custom';
  local?: boolean;
  needsKey: boolean;
  keyLabel?: string;
  keyUrl?: string;
  baseUrl?: CatalogField;
  modelPlaceholder: string;
  defaultModel?: string;
  vision?: boolean;
  blurb: string;
  steps: string[];
};

const GROUP_LABEL: Record<CatalogEntry['group'], string> = {
  local: '① Local inference (tried first — private, free, no key)',
  major: '② Major clouds',
  gateway: '② Gateways & other clouds',
  custom: '③ Custom',
};

/**
 * Catalogue-driven "add a provider" form with a step-by-step setup guide for each provider.
 * `endpoint` is the collection to POST to: a user's own providers or the workspace's.
 */
export function AddAiProvider({ endpoint, onAdded }: { endpoint: string; onAdded: () => void }) {
  const toast = useToast();
  const cat = useQuery({ queryKey: ['ai-catalog'], queryFn: () => get<{ providers: CatalogEntry[] }>('/api/ai/provider-catalog'), staleTime: 60 * 60_000 });
  const providers = cat.data?.providers ?? [];
  const [picked, setPicked] = useState('openai');
  const entry = useMemo(() => providers.find((p) => p.id === picked) ?? providers[0], [providers, picked]);
  const [label, setLabel] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [localChecked, setLocalChecked] = useState(false);
  const [showSteps, setShowSteps] = useState(true);
  const [busy, setBusy] = useState(false);

  const groups: CatalogEntry['group'][] = ['local', 'major', 'gateway', 'custom'];
  const isLocal = !!entry && (entry.local || (entry.group === 'custom' && localChecked));
  const needsKey = !!entry && entry.needsKey && !isLocal;

  const reset = () => { setLabel(''); setModel(''); setBaseUrl(''); setApiKey(''); setLocalChecked(false); };
  const choose = (id: string) => {
    setPicked(id);
    const e = providers.find((p) => p.id === id);
    reset();
    if (e?.baseUrl?.prefill) setBaseUrl(e.baseUrl.prefill);
    setShowSteps(true);
  };

  const add = async () => {
    if (!entry) return;
    if (needsKey && !apiKey.trim()) { toast('Enter the API key', true); return; }
    if (entry.baseUrl?.required && !baseUrl.trim()) { toast(`${entry.baseUrl.label} is required`, true); return; }
    setBusy(true);
    try {
      await post(endpoint, {
        provider: entry.kind,
        label: (label.trim() || entry.label) || undefined,
        model: model.trim() || entry.defaultModel || undefined,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        local: isLocal || undefined,
      });
      reset();
      toast(`${entry.label} added`);
      onAdded();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  if (!entry) return <p className="muted small">Loading providers…</p>;
  return (
    <div className="panel stack" style={{ gap: 10 }}>
      <b>Add an AI model</b>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label className="field" style={{ minWidth: 240 }}>
          Provider
          <select value={picked} onChange={(e) => choose(e.target.value)}>
            {groups.map((g) => (
              <optgroup key={g} label={GROUP_LABEL[g]}>
                {providers.filter((p) => p.group === g).map((p) => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label className="field">
          Label (optional)
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={entry.label} />
        </label>
      </div>

      <div className="notice small" style={{ background: 'var(--surface)' }}>
        <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
          <span>{entry.blurb}{entry.vision ? ' · reads images' : ''}{isLocal ? ' · local, no key needed' : ''}</span>
          <button type="button" className="link-btn" onClick={() => setShowSteps((v) => !v)}>{showSteps ? 'Hide setup' : 'How to set up'}</button>
        </div>
        {showSteps && (
          <ol style={{ margin: '8px 0 0', paddingLeft: 18 }}>
            {entry.steps.map((st, i) => <li key={i} style={{ marginBottom: 2 }}>{st}</li>)}
            {entry.keyUrl && <li>Get a key: <a href={entry.keyUrl} target="_blank" rel="noreferrer">{entry.keyUrl.replace(/^https?:\/\//, '')} ↗</a></li>}
          </ol>
        )}
      </div>

      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <label className="field" style={{ flex: 1, minWidth: 240 }}>
          Model
          <input value={model} onChange={(e) => setModel(e.target.value)} placeholder={entry.modelPlaceholder + (entry.defaultModel ? ' (default)' : '')} />
        </label>
        {entry.baseUrl && (
          <label className="field" style={{ flex: 1, minWidth: 240 }}>
            {entry.baseUrl.label}{entry.baseUrl.required ? '' : ' (optional)'}
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={entry.baseUrl.placeholder} />
          </label>
        )}
      </div>

      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {needsKey ? (
          <input type="password" placeholder={entry.keyLabel ?? 'API key'} value={apiKey} onChange={(e) => setApiKey(e.target.value)} style={{ flex: 1, minWidth: 240 }} />
        ) : (
          <span className="muted small" style={{ flex: 1 }}>No API key needed for a local model.</span>
        )}
        {entry.group === 'custom' && (
          <label className="row small" style={{ gap: 4, alignItems: 'center' }}>
            <input type="checkbox" checked={localChecked} onChange={(e) => setLocalChecked(e.target.checked)} /> Local model (localhost / LAN)
          </label>
        )}
        <button type="button" className="btn primary sm" disabled={busy} onClick={add}>Add</button>
      </div>
    </div>
  );
}

export function MyAiProvidersTab() {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['my-ai'], queryFn: () => get<Resp>('/api/ai/me/ai-providers') });
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['my-ai'] });
  const toggle = async (p: Prov) => { try { await patch(`/api/ai/me/ai-providers/${p.id}`, { isEnabled: !p.is_enabled }); refresh(); } catch (e) { toast((e as Error).message, true); } };
  const remove = async (p: Prov) => { if (!confirm(`Remove ${p.label}?`)) return; try { await del(`/api/ai/me/ai-providers/${p.id}`); refresh(); } catch (e) { toast((e as Error).message, true); } };
  const test = async (p: Prov) => { setBusy(true); try { const r = await post<{ ok: boolean; reply?: string; error?: string }>(`/api/ai/me/ai-providers/${p.id}/test`, {}); toast(r.ok ? `Works: "${r.reply}"` : `Failed: ${r.error}`, !r.ok); refresh(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };

  const data = q.data;
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div>
        <h2 style={{ margin: '0 0 4px' }}>My AI providers</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Add your own AI models. SanchalanOS always uses <b>your local models first</b> (Ollama, self-hosted, …), then your own cloud keys, and only then the AI the admin granted you — so your usage stays private and off the shared budget. Keys are encrypted and never shown again.
        </p>
      </div>
      {data && (data.builtinAccess
        ? <p className="notice small" style={{ background: 'var(--surface)' }}>You already have the workspace's built-in AI. Anything you add here is tried <b>before</b> it.</p>
        : <p className="notice small">You don't have the workspace's built-in AI. Add at least one provider here (or ask an admin to grant you access) to use AI features.</p>)}
      {data && !data.encryptionConfigured && <p className="notice small">Encryption isn't configured on this server, so keys can't be stored. Ask an admin.</p>}

      <AddAiProvider endpoint="/api/ai/me/ai-providers" onAdded={refresh} />

      <div className="stack" style={{ gap: 6 }}>
        {(data?.items ?? []).map((p) => (
          <div key={p.id} className="panel row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <div>
              <b>{p.label}</b> {p.local && <span className="chip" style={{ fontSize: 11 }}>local</span>} <span className="small muted">{p.provider} · {p.model} · key {p.key_hint}</span>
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

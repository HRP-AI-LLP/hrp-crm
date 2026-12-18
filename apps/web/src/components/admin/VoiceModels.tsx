/**
 * Settings → Voice models: configure the text-to-speech and speech-to-text providers Parth and the
 * assistant use. Each entry is one account/key; several can be added and are tried in priority order
 * as fallback (lower number first). The browser's built-in speech stays as the free fallback.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, get, patch, post } from '../../lib/api';
import { Spinner, useToast } from '../ui';

type Json = Record<string, any>;

function AddForm({ kind, registry, onDone }: { kind: 'tts' | 'stt'; registry: Json; onDone: () => void }) {
  const toast = useToast();
  const provs: Json[] = registry?.[kind] ?? [];
  const [provider, setProvider] = useState<string>((provs[0]?.key as string) ?? '');
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  const [meta, setMeta] = useState<Record<string, string>>({});
  const [priority, setPriority] = useState(100);
  const [busy, setBusy] = useState(false);
  const prov = provs.find((p) => p.key === provider);
  const metaFields: Json[] = prov?.meta ?? [];

  const add = async () => {
    if (!provider) return;
    if (!label.trim() || !key.trim()) {
      toast('Give the account a name and its API key', true);
      return;
    }
    setBusy(true);
    try {
      await post('/api/v1/assistant/voice/providers', { kind, provider, label: label.trim(), key: key.trim(), meta, priority });
      setLabel('');
      setKey('');
      setMeta({});
      onDone();
      toast('Voice model added');
    } catch (e) {
      toast((e as Error).message || 'Could not add it', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack" style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
      <div className="small muted">Add a {kind === 'tts' ? 'voice output (text-to-speech)' : 'voice input (speech-to-text)'} account — the key is encrypted and never shown again. Add several for fallback.</div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <select value={provider} onChange={(e) => { setProvider(e.target.value); setMeta({}); }} aria-label="Provider">
          {provs.map((p) => (
            <option key={p.key} value={p.key}>{p.label}{p.madeInIndia ? ' (India)' : ''}</option>
          ))}
        </select>
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name (e.g. ElevenLabs main)" style={{ flex: 1, minWidth: 160 }} />
        <input type="number" value={priority} onChange={(e) => setPriority(Number(e.target.value))} title="Fallback order (lower tried first)" style={{ width: 90 }} aria-label="Priority" />
      </div>
      <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="API key" autoComplete="off" style={{ width: '100%', boxSizing: 'border-box' }} />
      {metaFields.map((f) => (
        <input key={f.name} type={f.name === 'secret_key' ? 'password' : 'text'} value={meta[f.name] ?? ''} onChange={(e) => setMeta((m) => ({ ...m, [f.name]: e.target.value }))} placeholder={`${f.label}${f.placeholder ? ` (${f.placeholder})` : ''}`} autoComplete="off" style={{ width: '100%', boxSizing: 'border-box' }} />
      ))}
      <div><button type="button" className="btn primary sm" disabled={busy} onClick={add}>Add</button></div>
    </div>
  );
}

function Section({ kind, title, items, registry, refresh }: { kind: 'tts' | 'stt'; title: string; items: Json[]; registry: Json; refresh: () => void }) {
  const toast = useToast();
  const rows = items.filter((i) => i.kind === kind);
  const toggle = async (it: Json) => {
    try {
      await patch(`/api/v1/assistant/voice/providers/${it.id}`, { enabled: !it.enabled });
      refresh();
    } catch {
      toast('Could not update it', true);
    }
  };
  const setPriority = async (it: Json, priority: number) => {
    try {
      await patch(`/api/v1/assistant/voice/providers/${it.id}`, { priority });
      refresh();
    } catch {
      toast('Could not reorder it', true);
    }
  };
  const remove = async (it: Json) => {
    if (!confirm(`Remove "${it.label}"?`)) return;
    try {
      await del(`/api/v1/assistant/voice/providers/${it.id}`);
      refresh();
    } catch {
      toast('Could not remove it', true);
    }
  };
  return (
    <div className="panel">
      <div className="panel-body stack" style={{ gap: 10 }}>
        <h3 style={{ margin: 0 }}>{title}</h3>
        {rows.length === 0 ? (
          <div className="small muted">None yet — the browser's built-in {kind === 'tts' ? 'speech' : 'recognition'} is used (free). Add a provider below for higher quality.</div>
        ) : (
          <div className="stack" style={{ gap: 6 }}>
            {rows.map((it) => (
              <div key={it.id} className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <input type="number" value={it.priority} onChange={(e) => setPriority(it, Number(e.target.value))} title="Fallback order" style={{ width: 64 }} aria-label="Priority" />
                  <b>{it.label}</b>
                  <span className="muted small">· {it.provider}{it.status === 'error' ? ' · last failed' : it.status === 'ok' ? ' · working' : ''}</span>
                </span>
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className={`btn sm ${it.enabled ? '' : 'ghost'}`} onClick={() => toggle(it)}>{it.enabled ? 'Enabled' : 'Disabled'}</button>
                  <button type="button" className="btn sm danger" onClick={() => remove(it)}>Remove</button>
                </span>
              </div>
            ))}
          </div>
        )}
        <AddForm kind={kind} registry={registry} onDone={refresh} />
      </div>
    </div>
  );
}

export function VoiceModelsTab() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['voice-providers'], queryFn: () => get<{ items: Json[]; registry: Json }>('/api/v1/assistant/voice/providers') });
  const refresh = () => qc.invalidateQueries({ queryKey: ['voice-providers'] });
  if (q.isLoading) return <Spinner />;
  const items = q.data?.items ?? [];
  const registry = q.data?.registry ?? { tts: [], stt: [] };
  return (
    <div className="stack" style={{ gap: 14 }}>
      <p className="muted">Parth and the assistant use these voice models. Add several accounts per provider and order them — if one hits a limit or fails, the next is tried automatically. With none configured, the browser's free on-device speech is used.</p>
      <Section kind="tts" title="Voice output (text-to-speech)" items={items} registry={registry} refresh={refresh} />
      <Section kind="stt" title="Voice input (speech-to-text)" items={items} registry={registry} refresh={refresh} />
    </div>
  );
}

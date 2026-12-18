/**
 * Settings → Voice models: configure the text-to-speech and speech-to-text providers Parth and the
 * assistant use. Each entry is one account/key; several can be added and are tried in priority order
 * as fallback (lower number first). The browser's built-in speech stays as the free fallback.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, get, patch, post } from '../../lib/api';
import { LOCAL_KINDS, type LocalEndpoint, type LocalKind, type LocalStyle, loadLocalEndpoints, pingLocal, saveLocalEndpoints } from '../../lib/localai';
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
      <LocalAiTools />
    </div>
  );
}


function LocalAiTools() {
  const toast = useToast();
  const [list, setList] = useState<LocalEndpoint[]>(() => loadLocalEndpoints());
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [style, setStyle] = useState<LocalStyle>('openai');
  const [model, setModel] = useState('');
  const [kinds, setKinds] = useState<LocalKind[]>([]);
  const [busy, setBusy] = useState(false);
  const persist = (next: LocalEndpoint[]) => { setList(next); saveLocalEndpoints(next); };
  const toggleKind = (k: LocalKind) => setKinds((ks) => (ks.includes(k) ? ks.filter((x) => x !== k) : [...ks, k]));

  const add = async () => {
    if (!name.trim() || !url.trim()) { toast('Give it a name and a URL (e.g. http://localhost:11434)', true); return; }
    if (!kinds.length) { toast('Pick at least one thing it can do', true); return; }
    setBusy(true);
    const reachable = await pingLocal(url.trim(), style);
    setBusy(false);
    if (!reachable) { toast('Could not reach it from this browser. Is it running, and does it allow this site (CORS)?', true); return; }
    const ep: LocalEndpoint = { id: crypto.randomUUID(), name: name.trim(), url: url.trim(), style, model: model.trim() || undefined, kinds, allowed: true };
    persist([...list, ep]);
    setName(''); setUrl(''); setModel(''); setKinds([]);
    toast('Connected and allowed on this device');
  };
  const setAllowed = (id: string, allowed: boolean) => persist(list.map((e) => (e.id === id ? { ...e, allowed } : e)));
  const remove = (id: string) => { if (confirm('Remove this local tool?')) persist(list.filter((e) => e.id !== id)); };

  return (
    <div className="panel">
      <div className="panel-body stack" style={{ gap: 10 }}>
        <h3 style={{ margin: 0 }}>Local AI tools on this device</h3>
        <div className="small muted">Connect AI tools you already run on this computer — Ollama, a Whisper server, Tesseract/OCR, image or video generators. Your browser calls them directly, so they stay on your machine; they must allow this site (CORS). Permissions are saved on this device and used until you revoke them here. Voice uses them automatically when allowed; other capabilities are added per feature.</div>
        {list.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            {list.map((e) => (
              <div key={e.id} className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <b>{e.name}</b>
                  <span className="muted small">{e.url} · {e.style}{e.model ? ` · ${e.model}` : ''} · {e.kinds.join(', ')}</span>
                </span>
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className={`btn sm ${e.allowed ? '' : 'ghost'}`} onClick={() => setAllowed(e.id, !e.allowed)} title={e.allowed ? 'Allowed — tap to revoke' : 'Revoked — tap to allow'}>{e.allowed ? 'Allowed' : 'Revoked'}</button>
                  <button type="button" className="btn sm danger" onClick={() => remove(e.id)}>Remove</button>
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="stack" style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (e.g. Local Whisper)" style={{ flex: 1, minWidth: 150 }} />
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:9000" style={{ flex: 1, minWidth: 180 }} />
            <select value={style} onChange={(e) => setStyle(e.target.value as LocalStyle)} aria-label="API style">
              <option value="openai">OpenAI-compatible</option>
              <option value="ollama">Ollama</option>
              <option value="custom">Custom</option>
            </select>
            <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="model (optional)" style={{ width: 150 }} />
          </div>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            {LOCAL_KINDS.map((k) => (
              <label key={k.key} className="row small" style={{ gap: 4, cursor: 'pointer' }}>
                <input type="checkbox" checked={kinds.includes(k.key)} onChange={() => toggleKind(k.key)} /> {k.label}
              </label>
            ))}
          </div>
          <div><button type="button" className="btn primary sm" disabled={busy} onClick={add}>{busy ? 'Testing…' : 'Test & connect'}</button></div>
        </div>
      </div>
    </div>
  );
}

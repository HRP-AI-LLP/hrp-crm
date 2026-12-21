/**
 * Showcase (internal): in-house product catalogue and client-project portfolio. Managers add items,
 * attach docs (uploads or links) and screenshots, set demo/production URLs, publish, and mint public
 * shareable links. Any signed-in user can browse published items.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { del, get, patch, post, put, upload } from '../lib/api';
import { Empty, Modal, Spinner, useToast } from '../components/ui';

type Json = Record<string, any>;
type Kind = 'product' | 'client_project';
const heroOf = (it: Json) => (it.hero_src || it.hero_url || '');
// All media for an item (hero + screenshots + gifs), de-duped, for the rotating tile.
const mediaOf = (it: Json): string[] => {
  const shots = (it.screenshots ?? []).map((s: Json) => s.src || s.url).filter(Boolean);
  const all = [heroOf(it), ...shots].filter(Boolean) as string[];
  return [...new Set(all)];
};
const publicLink = (slug: string) => `${location.origin}/s/${slug}`;

/** Full-screen screenshot gallery: click to enlarge; arrows / ‹ › move between images; Esc / backdrop closes. */
function Lightbox({ items, index, onClose, onIndex }: { items: string[]; index: number; onClose: () => void; onIndex: (i: number) => void }) {
  const n = items.length;
  const go = (d: number) => onIndex((index + d + n) % n);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') onIndex((index + 1 + n) % n);
      else if (e.key === 'ArrowLeft') onIndex((index - 1 + n) % n);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, n, onClose, onIndex]);
  const navBtn = (side: 'left' | 'right', d: number) => (
    <button
      onClick={(e) => { e.stopPropagation(); go(d); }}
      aria-label={d < 0 ? 'Previous' : 'Next'}
      style={{ position: 'fixed', top: '50%', [side]: 16, transform: 'translateY(-50%)', fontSize: 40, lineHeight: 1, color: '#fff', background: 'rgba(0,0,0,0.35)', border: 'none', borderRadius: 999, width: 52, height: 52, cursor: 'pointer' }}
    >
      {d < 0 ? '‹' : '›'}
    </button>
  );
  return (
    <div onClick={onClose} role="dialog" aria-modal="true" aria-label="Screenshot viewer" style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(0,0,0,0.82)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, cursor: 'zoom-out' }}>
      <img src={items[index]} alt="" style={{ maxWidth: '92vw', maxHeight: '92vh', borderRadius: 8, boxShadow: '0 10px 50px rgba(0,0,0,0.6)' }} onClick={(e) => e.stopPropagation()} />
      {n > 1 && navBtn('left', -1)}
      {n > 1 && navBtn('right', 1)}
      {n > 1 && <span style={{ position: 'fixed', bottom: 18, left: 0, right: 0, textAlign: 'center', color: '#fff', fontSize: 13 }}>{index + 1} / {n}</span>}
      <button onClick={onClose} aria-label="Close" style={{ position: 'fixed', top: 14, right: 20, fontSize: 26, lineHeight: 1, color: '#fff', background: 'none', border: 'none', cursor: 'pointer' }}>✕</button>
    </div>
  );
}

/** Auto-rotating media for a showcase tile: cycles hero + screenshots + gifs with a soft fade. */
function RotatingMedia({ items, name }: { items: string[]; name?: string }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (items.length < 2) return;
    const t = setInterval(() => setI((p) => (p + 1) % items.length), 2800);
    return () => clearInterval(t);
  }, [items.length]);
  if (!items.length) return <span className="sc-card-ph">{name?.[0] ?? '\u2605'}</span>;
  const idx = Math.min(i, items.length - 1);
  return (
    <>
      <img src={items[idx]} alt="" style={{ transition: 'opacity .4s' }} />
      {items.length > 1 && (
        <span className="sc-dots" style={{ position: 'absolute', bottom: 6, left: 0, right: 0, display: 'flex', gap: 4, justifyContent: 'center' }}>
          {items.map((_, k) => (
            <span key={k} style={{ width: 5, height: 5, borderRadius: '50%', background: k === idx ? 'var(--accent, #0891b2)' : 'rgba(0,0,0,0.25)' }} />
          ))}
        </span>
      )}
    </>
  );
}

export default function ShowcasePage() {
  const [kind, setKind] = useState<Kind>('product');
  const [edit, setEdit] = useState<Json | null>(null);
  const q = useQuery({ queryKey: ['showcase', kind], queryFn: () => get<{ items: Json[]; canManage: boolean }>(`/api/v1/showcase?kind=${kind}`) });
  const qc = useQueryClient();
  const toast = useToast();
  const canManage = q.data?.canManage;
  const create = async () => {
    try {
      const it = await post<Json>('/api/v1/showcase', { kind, name: kind === 'product' ? 'New product' : 'New client project' });
      qc.invalidateQueries({ queryKey: ['showcase', kind] });
      setEdit(it);
    } catch (e) { toast((e as Error).message, true); }
  };
  return (
    <div className="page">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <div>
          <h1 style={{ margin: 0 }}>Showcase</h1>
          <p className="muted small" style={{ margin: '2px 0 0' }}>Your in-house products and client-project portfolio — share any item publicly with one link.</p>
        </div>
        {canManage && <button className="btn primary" onClick={create}>New {kind === 'product' ? 'product' : 'project'}</button>}
      </div>
      <div className="row" role="tablist" style={{ gap: 6, marginBottom: 12 }}>
        <button className={`btn ${kind === 'product' ? 'primary' : ''}`} onClick={() => setKind('product')}>Products</button>
        <button className={`btn ${kind === 'client_project' ? 'primary' : ''}`} onClick={() => setKind('client_project')}>Client portfolio</button>
      </div>
      {q.isLoading ? <Spinner /> : !q.data?.items.length ? (
        <Empty title={`No ${kind === 'product' ? 'products' : 'client projects'} yet`}>{canManage ? 'Add one to start your showcase.' : 'Nothing published yet.'}</Empty>
      ) : (
        <div className="sc-grid">
          {q.data.items.map((it) => {
            const demo = it.demo_url || it.prod_url;
            return (
              <div key={it.id} className="sc-card" style={{ display: 'flex', flexDirection: 'column' }}>
                <button className="sc-card-hero" style={{ position: 'relative', border: 0, background: 'none', padding: 0, cursor: 'pointer' }} onClick={() => setEdit(it)} aria-label={`${it.name} details`}>
                  <RotatingMedia items={mediaOf(it)} name={it.name} />
                </button>
                <div className="sc-card-body">
                  <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                    <b>{it.name}</b>
                    <span className="row" style={{ gap: 4 }}>
                      {it.featured && <span className="chip">★</span>}
                      <span className={`chip ${it.status === 'published' ? 'good' : ''}`}>{it.status}</span>
                      {it.is_public && <span className="chip good">public</span>}
                    </span>
                  </div>
                  {it.tagline && <div className="small muted">{it.tagline}</div>}
                  <div className="row" style={{ gap: 6, marginTop: 10 }}>
                    {demo && <a className="btn sm primary" href={demo} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Open demo ↗</a>}
                    <button className="btn sm" onClick={() => setEdit(it)}>See details</button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {edit && <ShowcaseEditor item={edit} canManage={!!canManage} onClose={() => setEdit(null)} onChange={() => qc.invalidateQueries({ queryKey: ['showcase', kind] })} />}
    </div>
  );
}

function ShowcaseEditor({ item, canManage, onClose, onChange }: { item: Json; canManage: boolean; onClose: () => void; onChange: () => void }) {
  const toast = useToast();
  const [it, setIt] = useState<Json>(item);
  const [busy, setBusy] = useState(false);
  const [lightbox, setLightbox] = useState<{ items: string[]; index: number } | null>(null);
  const isProduct = it.kind === 'product';
  const projects = useQuery({ queryKey: ['projects', 'all-list'], queryFn: () => get<Json[]>('/api/v1/projects?status=active'), enabled: !isProduct });
  const save = async (p: Json) => {
    setBusy(true);
    try { const next = await patch<Json>(`/api/v1/showcase/${it.id}`, p); setIt(next); onChange(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const generate = async () => {
    setBusy(true);
    try {
      const next = await post<Json>(`/api/v1/showcase/${it.id}/generate`, {});
      setIt(next); onChange();
      const cap = next._capture as { screenshots?: number; gif?: boolean; loggedIn?: boolean; note?: string } | undefined;
      if (cap) toast(cap.loggedIn ? `Captured ${cap.screenshots ?? 0} screens${cap.gif ? ' + GIF' : ''} and wrote the documents` : `Built docs + hero. ${cap.note || 'Could not sign in.'}`, !cap.loggedIn);
      else toast('Generated a hero image and documents');
    }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const field = (k: string, label: string, area = false) => (
    <label className="stack" style={{ gap: 2 }}>
      <span className="small muted">{label}</span>
      {area
        ? <textarea rows={3} defaultValue={it[k] ?? ''} disabled={!canManage} onBlur={(e) => e.target.value !== (it[k] ?? '') && save({ [camel(k)]: e.target.value })} />
        : <input defaultValue={it[k] ?? ''} disabled={!canManage} onBlur={(e) => e.target.value !== (it[k] ?? '') && save({ [camel(k)]: e.target.value })} />}
    </label>
  );
  const uploadAsset = async (file: File, target: 'hero' | 'screenshot' | 'doc', docLabel?: string) => {
    setBusy(true);
    try {
      const r = await upload<{ fileId: string; name: string }>(`/api/v1/showcase/${it.id}/files?name=${encodeURIComponent(file.name)}`, file);
      if (target === 'hero') await save({ heroFileId: r.fileId, heroUrl: null });
      else if (target === 'screenshot') await save({ screenshots: [...(it.screenshots ?? []), { fileId: r.fileId }] });
      else await save({ docs: [...(it.docs ?? []), { label: docLabel || r.name, kind: 'file', fileId: r.fileId }] });
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const addDocLink = () => {
    const label = prompt('Document name (e.g. Playbook, Handbook, User guide)'); if (!label) return;
    const url = prompt('Link (https://…)'); if (!url) return;
    save({ docs: [...(it.docs ?? []), { label, kind: 'link', url }] });
  };
  const rmDoc = (i: number) => save({ docs: (it.docs ?? []).filter((_: unknown, j: number) => j !== i) });
  const rmShot = (i: number) => save({ screenshots: (it.screenshots ?? []).filter((_: unknown, j: number) => j !== i) });
  const togglePublic = async () => {
    setBusy(true);
    try { const next = await post<Json>(`/api/v1/showcase/${it.id}/public`, { on: !it.is_public }); setIt(next); onChange(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const remove = async () => { if (!confirm(`Delete "${it.name}"?`)) return; try { await del(`/api/v1/showcase/${it.id}`); onChange(); onClose(); } catch (e) { toast((e as Error).message, true); } };

  if (!canManage) {
    const media = mediaOf(it);
    return (
      <Modal title={it.name} onClose={onClose} wide>
        <div className="stack" style={{ gap: 14 }}>
          {media.length > 0 && (
            <div style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', border: '1px solid var(--line)' }}>
              <RotatingMedia items={media} name={it.name} />
            </div>
          )}
          <div>
            <h2 style={{ margin: 0 }}>{it.name}</h2>
            {it.tagline && <p className="muted" style={{ marginTop: 4 }}>{it.tagline}</p>}
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {it.category && <span className="chip">{it.category}</span>}
            {it.industry && <span className="chip">{it.industry}</span>}
            {(it.tech_stack ?? []).map((t: string, i: number) => <span key={i} className="chip">{t}</span>)}
          </div>
          {it.summary && <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{it.summary}</p>}
          {(it.docs ?? []).length > 0 && (
            <div className="stack" style={{ gap: 4 }}>
              <span className="small muted">Documents</span>
              {(it.docs ?? []).map((d: Json, i: number) => (
                <div key={i} className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <span>📄 {d.label}</span>
                  {(d.href || d.url) && <a className="small" href={d.href || d.url} target="_blank" rel="noreferrer">open ↗</a>}
                </div>
              ))}
            </div>
          )}
          {(it.screenshots ?? []).length > 0 && (
            <div className="stack" style={{ gap: 4 }}>
              <span className="small muted">Screenshots</span>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                {(it.screenshots ?? []).map((sh: Json, i: number) => <img key={i} src={sh.src || sh.url} alt="" onClick={() => setLightbox({ items: (it.screenshots ?? []).map((x: Json) => x.src || x.url).filter(Boolean), index: i })} style={{ height: 90, borderRadius: 6, cursor: 'zoom-in' }} />)}
              </div>
            </div>
          )}
          <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center', borderTop: '1px solid var(--line)', paddingTop: 10 }}>
            {it.demo_url && <a className="btn sm primary" href={it.demo_url} target="_blank" rel="noreferrer">Open demo ↗</a>}
          </div>
          <DemoLogin it={it} canManage={false} />
        </div>
        {lightbox && <Lightbox items={lightbox.items} index={lightbox.index} onIndex={(i) => setLightbox((lb) => (lb ? { ...lb, index: i } : lb))} onClose={() => setLightbox(null)} />}
      </Modal>
    );
  }

  return (
    <Modal title={isProduct ? 'Product' : 'Client project'} onClose={onClose} wide>
      <div className="stack" style={{ gap: 12, minWidth: 'min(640px, 92vw)' }}>
        {field('name', 'Name')}
        {field('tagline', 'Tagline')}
        {field('summary', 'Summary / description', true)}
        <div className="row" style={{ gap: 8 }}>
          <div style={{ flex: 1 }}>{field('category', 'Category')}</div>
          <div style={{ flex: 1 }}>{field('industry', 'Industry')}</div>
        </div>
        {!isProduct && (
          <div className="row" style={{ gap: 8 }}>
            <div style={{ flex: 1 }}>{field('client_name', 'Client name')}</div>
            <div style={{ flex: 1 }}>{field('outcome', 'Outcome / impact')}</div>
          </div>
        )}
        {!isProduct && (
          <label className="stack" style={{ gap: 2 }}>
            <span className="small muted">Link a project (optional — connects this portfolio entry to a real project)</span>
            <select value={it.project_id ?? ''} disabled={!canManage} onChange={(e) => save({ projectId: e.target.value || null })}>
              <option value="">— none —</option>
              {(projects.data ?? []).map((pr) => <option key={pr.id} value={pr.id}>{pr.name ?? pr.project}</option>)}
            </select>
          </label>
        )}
        <div className="row" style={{ gap: 8 }}>
          <div style={{ flex: 1 }}>{field('demo_url', 'Demo URL')}</div>
          <div style={{ flex: 1 }}>{field('prod_url', 'Production URL')}</div>
        </div>
        {field('repo_url', 'Repository URL (optional)')}

        {/* Hero image */}
        <div className="stack" style={{ gap: 4 }}>
          <span className="small muted">Hero image</span>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            {heroOf(it) && <img src={heroOf(it)} alt="" style={{ height: 48, borderRadius: 6 }} />}
            {canManage && <label className="btn sm">Upload<input type="file" accept="image/*" hidden onChange={(e) => e.target.files?.[0] && uploadAsset(e.target.files[0], 'hero')} /></label>}
          </div>
        </div>

        {/* Documents */}
        <div className="stack" style={{ gap: 4 }}>
          <span className="small muted">Documents (playbook, handbook, user guides…)</span>
          {(it.docs ?? []).map((d: Json, i: number) => (
            <div key={i} className="row" style={{ gap: 6, alignItems: 'center' }}>
              <span>📄 {d.label}</span>
              {(d.href || d.url) && <a className="small" href={d.href || d.url} target="_blank" rel="noreferrer">open ↗</a>}
              {canManage && <button className="btn ghost sm" onClick={() => rmDoc(i)}>✕</button>}
            </div>
          ))}
          {canManage && (
            <div className="row" style={{ gap: 6 }}>
              <label className="btn sm">Upload a doc<input type="file" hidden onChange={(e) => e.target.files?.[0] && uploadAsset(e.target.files[0], 'doc')} /></label>
              <button className="btn sm" onClick={addDocLink}>Add a link</button>
            </div>
          )}
        </div>

        {/* Screenshots */}
        <div className="stack" style={{ gap: 4 }}>
          <span className="small muted">Screenshots</span>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {(it.screenshots ?? []).map((sh: Json, i: number) => (
              <div key={i} style={{ position: 'relative' }}>
                <img src={sh.src || sh.url} alt="" onClick={() => setLightbox({ items: (it.screenshots ?? []).map((x: Json) => x.src || x.url).filter(Boolean), index: i })} style={{ height: 64, borderRadius: 6, cursor: 'zoom-in' }} />
                {canManage && <button className="btn ghost sm" style={{ position: 'absolute', top: 0, right: 0 }} onClick={() => rmShot(i)}>✕</button>}
              </div>
            ))}
            {canManage && <label className="btn sm">Add<input type="file" accept="image/*" hidden onChange={(e) => e.target.files?.[0] && uploadAsset(e.target.files[0], 'screenshot')} /></label>}
          </div>
        </div>

        {/* Live demo */}
        {(it.demo_url || it.prod_url) && (
          <div className="stack" style={{ gap: 4 }}>
            <div className="row between center"><span className="small muted">Preview</span><a className="small" href={it.demo_url || it.prod_url} target="_blank" rel="noreferrer">Open live site ↗</a></div>
            {mediaOf(it).length > 0 ? (
              <div style={{ position: 'relative', borderRadius: 8, overflow: 'hidden', border: '1px solid var(--line)' }}><RotatingMedia items={mediaOf(it)} name={it.name} /></div>
            ) : (
              <iframe title="demo" src={it.demo_url || it.prod_url} style={{ width: '100%', height: 320, border: '1px solid var(--line)', borderRadius: 8 }} sandbox="allow-scripts allow-forms allow-same-origin allow-popups" />
            )}
            <span className="small muted">Captured screenshots rotate here. The live site often can’t be embedded — use “Open live site”.</span>
          </div>
        )}

        <DemoLogin it={it} canManage={canManage} />

        {canManage && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', borderTop: '1px solid var(--line)', paddingTop: 10 }}>
            <button className="btn sm" disabled={busy} onClick={() => save({ status: it.status === 'published' ? 'draft' : 'published' })}>{it.status === 'published' ? 'Unpublish' : 'Publish'}</button>
            <button className="btn sm" disabled={busy} onClick={() => save({ featured: !it.featured })}>{it.featured ? 'Unfeature' : 'Feature'}</button>
            <button className="btn sm" disabled={busy} onClick={generate} title="Analyse the demo/production URL and generate a hero image and marketing documents (One-pager, Feature overview, FAQ), mapped to this item">✨ Build showcase with AI</button>
            <button className={`btn sm ${it.is_public ? '' : 'primary'}`} disabled={busy} onClick={togglePublic}>{it.is_public ? 'Make private' : 'Make public (shareable link)'}</button>
            {it.is_public && it.public_slug && (
              <button className="btn sm" onClick={() => { navigator.clipboard.writeText(publicLink(it.public_slug)); toast('Public link copied'); }}>Copy link</button>
            )}
            <button className="btn ghost sm" style={{ marginLeft: 'auto' }} onClick={remove}>Delete</button>
          </div>
        )}
        {it.is_public && it.public_slug && <p className="small muted">Public link: <a href={publicLink(it.public_slug)} target="_blank" rel="noreferrer">{publicLink(it.public_slug)}</a></p>}
        {lightbox && <Lightbox items={lightbox.items} index={lightbox.index} onIndex={(i) => setLightbox((lb) => (lb ? { ...lb, index: i } : lb))} onClose={() => setLightbox(null)} />}
      </div>
    </Modal>
  );
}

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

/** Demo login: admins set a shared demo account (password encrypted server-side); anyone with
 *  showcase access can launch the demo and get the credentials to sign in. */
function DemoLogin({ it, canManage }: { it: Json; canManage: boolean }) {
  const toast = useToast();
  const [u, setU] = useState<string>(it.demo_username ?? '');
  const [pw, setPw] = useState('');
  const [lu, setLu] = useState<string>(it.demo_login_url ?? '');
  const [ws, setWs] = useState<string>(it.demo_workspace ?? '');
  const [prelogin, setPrelogin] = useState<boolean>(!!it.demo_prelogin);
  const [has, setHas] = useState<boolean>(!!it.has_demo_credentials || !!it.demo_username);
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creds, setCreds] = useState<{ username: string | null; workspace: string | null; password: string | null; loginUrl: string | null; demoUrl: string | null } | null>(null);

  const saveDemo = async () => {
    setBusy(true);
    try {
      const body: Json = { username: u || null, workspace: ws || null, loginUrl: lu || null, prelogin };
      if (pw) body.password = pw;
      await put<Json>(`/api/v1/showcase/${it.id}/demo`, body);
      setPw('');
      setHas(!!u || has);
      toast('Demo login saved');
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const clearDemo = async () => {
    if (!window.confirm('Remove the demo login for this item?')) return;
    setBusy(true);
    try { await put<Json>(`/api/v1/showcase/${it.id}/demo`, { username: null, workspace: null, loginUrl: null, password: '', prelogin: false }); setU(''); setLu(''); setWs(''); setPw(''); setPrelogin(false); setCreds(null); setHas(false); toast('Demo login removed'); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const launch = async () => {
    setBusy(true);
    try {
      const r = await get<{ username: string | null; workspace: string | null; password: string | null; loginUrl: string | null; demoUrl: string | null }>(`/api/v1/showcase/${it.id}/demo-login`);
      setCreds(r);
      const url = r.loginUrl || r.demoUrl;
      if (url) window.open(url, '_blank', 'noopener');
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const copy = (v: string | null, what: string) => { if (v) { navigator.clipboard.writeText(v); toast(`${what} copied`); } };

  if (!canManage && !has) return null;
  return (
    <div className="stack" style={{ gap: 6, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
      <span className="small muted">Demo login{canManage ? ' (admin-managed; password stored encrypted)' : ''}</span>
      {canManage && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input placeholder="Workspace / Org ID (if the product needs one)" value={ws} onChange={(e) => setWs(e.target.value)} />
          <input placeholder="Demo username" value={u} onChange={(e) => setU(e.target.value)} />
          {showPw
            ? <input type="password" autoComplete="new-password" placeholder={has ? 'Password (blank = keep)' : 'Demo password'} value={pw} onChange={(e) => setPw(e.target.value)} />
            : <button type="button" className="btn ghost sm" onClick={() => setShowPw(true)}>{has ? 'Change password' : 'Set password'}</button>}
          <input placeholder="Login URL (optional; defaults to demo URL)" value={lu} onChange={(e) => setLu(e.target.value)} style={{ flex: 1, minWidth: 180 }} />
          <button className="btn sm primary" disabled={busy} onClick={saveDemo}>Save login</button>
          {has && <button className="btn ghost sm" disabled={busy} onClick={clearDemo}>Remove</button>}
          <label className="small muted" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', width: '100%' }} title="Turn on if the Login URL itself signs the demo user in (magic link / signed URL). AI capture will then skip the sign-in form and crawl the already-signed-in session — use this when the login has a CAPTCHA/Turnstile or 2FA.">
            <input type="checkbox" checked={prelogin} onChange={(e) => setPrelogin(e.target.checked)} style={{ width: 'auto' }} />
            Login URL signs in automatically (magic link) — skip the form during AI capture
          </label>
        </div>
      )}
      {has && (
        <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="btn sm" disabled={busy} onClick={launch}>Launch demo &amp; show login ↗</button>
          {creds && (
            <span className="small" style={{ display: 'inline-flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              {creds.workspace && <span><b>Workspace:</b> {creds.workspace} <button className="btn ghost sm" onClick={() => copy(creds.workspace, 'Workspace')}>copy</button></span>}
              <span><b>User:</b> {creds.username ?? '—'} {creds.username && <button className="btn ghost sm" onClick={() => copy(creds.username, 'Username')}>copy</button>}</span>
              <span><b>Password:</b> {creds.password ?? '—'} {creds.password && <button className="btn ghost sm" onClick={() => copy(creds.password, 'Password')}>copy</button>}</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

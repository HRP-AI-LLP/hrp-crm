/**
 * Public showcase (no login): a shareable gallery (/s) and per-item page (/s/:slug) for products and
 * client projects an admin made public. Fetches the /api/public/showcase endpoints; assets stream
 * through the public file endpoint. Read-only, safe to send to prospects and clients.
 */
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

type Json = Record<string, any>;
const assetUrl = (slug: string, a: Json) => (a?.fileId ? `/api/public/showcase/${encodeURIComponent(slug)}/file/${a.fileId}` : a?.url || '');

export function PublicShowcaseGallery() {
  const [data, setData] = useState<{ tenant: Json | null; items: Json[] } | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    fetch('/api/public/showcase').then((r) => r.json()).then(setData).catch(() => setErr(true));
  }, []);
  if (err) return <Centered>Couldn’t load the showcase.</Centered>;
  if (!data) return <Centered>Loading…</Centered>;
  const products = data.items.filter((i) => i.kind === 'product');
  const projects = data.items.filter((i) => i.kind === 'client_project');
  return (
    <div className="pub-wrap">
      <header className="pub-head"><h1>{data.tenant?.name ?? 'Showcase'}</h1><p className="muted">Products &amp; selected work</p></header>
      {products.length > 0 && <Section title="Products" items={products} />}
      {projects.length > 0 && <Section title="Client projects" items={projects} />}
      {!data.items.length && <Centered>Nothing to show yet.</Centered>}
      <footer className="pub-foot muted small">Powered by SanchalanOS · HRP AI LLP</footer>
    </div>
  );
}

function Section({ title, items }: { title: string; items: Json[] }) {
  return (
    <section style={{ margin: '24px 0' }}>
      <h2>{title}</h2>
      <div className="sc-grid">
        {items.map((it) => (
          <Link key={it.id} className="sc-card" to={`/s/${it.public_slug}`}>
            <div className="sc-card-hero">{assetUrl(it.public_slug, { fileId: it.hero_file_id, url: it.hero_url }) ? <img src={assetUrl(it.public_slug, { fileId: it.hero_file_id, url: it.hero_url })} alt="" /> : <span className="sc-card-ph">{it.name?.[0] ?? '★'}</span>}</div>
            <div className="sc-card-body"><b>{it.name}</b>{it.tagline && <div className="small muted">{it.tagline}</div>}</div>
          </Link>
        ))}
      </div>
    </section>
  );
}

export function PublicShowcaseItem() {
  const { slug = '' } = useParams();
  const [data, setData] = useState<{ tenant: Json | null; item: Json | null } | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    fetch(`/api/public/showcase/${encodeURIComponent(slug)}`).then((r) => (r.ok ? r.json() : Promise.reject())).then(setData).catch(() => setErr(true));
  }, [slug]);
  if (err) return <Centered>This item isn’t available.</Centered>;
  if (!data?.item) return <Centered>Loading…</Centered>;
  const it = data.item;
  const hero = assetUrl(slug, { fileId: it.hero_file_id, url: it.hero_url });
  const demo = it.demo_url || it.prod_url;
  return (
    <div className="pub-wrap">
      <Link to="/s" className="small muted">← All work</Link>
      <header className="pub-head" style={{ display: 'flex', gap: 16, alignItems: 'center', marginTop: 8 }}>
        {hero && <img src={hero} alt="" style={{ height: 72, borderRadius: 10 }} />}
        <div><h1 style={{ margin: 0 }}>{it.name}</h1>{it.tagline && <p className="muted" style={{ margin: '4px 0 0' }}>{it.tagline}</p>}</div>
      </header>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', margin: '12px 0' }}>
        {it.prod_url && <a className="btn primary" href={it.prod_url} target="_blank" rel="noreferrer">Open live ↗</a>}
        {it.demo_url && <a className="btn" href={it.demo_url} target="_blank" rel="noreferrer">Demo ↗</a>}
        {it.client_name && <span className="chip">{it.client_name}</span>}
        {it.industry && <span className="chip">{it.industry}</span>}
        {(it.tech_stack ?? []).map((t: string) => <span key={t} className="chip">{t}</span>)}
      </div>
      {it.summary && <p style={{ whiteSpace: 'pre-wrap', maxWidth: 760 }}>{it.summary}</p>}
      {it.outcome && <p style={{ maxWidth: 760 }}><b>Outcome:</b> {it.outcome}</p>}
      {demo && (
        <div style={{ margin: '16px 0' }}>
          <iframe title="demo" src={demo} style={{ width: '100%', height: 420, border: '1px solid #e2e8f0', borderRadius: 10 }} sandbox="allow-scripts allow-forms allow-same-origin allow-popups" />
        </div>
      )}
      {(it.screenshots ?? []).length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', margin: '12px 0' }}>
          {it.screenshots.map((sh: Json, i: number) => <img key={i} src={assetUrl(slug, sh)} alt="" style={{ maxHeight: 220, borderRadius: 8 }} />)}
        </div>
      )}
      {(it.docs ?? []).length > 0 && (
        <div style={{ margin: '12px 0' }}>
          <h3>Documents</h3>
          <ul>{it.docs.map((d: Json, i: number) => <li key={i}><a href={assetUrl(slug, d)} target="_blank" rel="noreferrer">{d.label}</a></li>)}</ul>
        </div>
      )}
      <footer className="pub-foot muted small">Powered by SanchalanOS · HRP AI LLP</footer>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div style={{ minHeight: '60vh', display: 'grid', placeItems: 'center', color: '#64748b' }}>{children}</div>;
}

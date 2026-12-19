import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Link, useParams } from 'react-router-dom';
import { type DocLabels, type DocTemplate, type QuoteDoc } from '../components/QuoteDocument';
import { TemplatedDocument } from '../components/DocTemplateView';
import { shape, SOURCES } from './doc-shape';
import { Spinner } from '../components/ui';
import { get } from '../lib/api';
import { date } from '../lib/format';
import { useAuth } from '../lib/auth';

type Json = Record<string, any>;



const shapeOrNull = (kind: string, data: Json | undefined) => (data ? shape(kind, data) : null);


export function DocPrintPage() {
  const { kind = '', id = '' } = useParams();
  const src = SOURCES[kind];
  const { data, error } = useQuery({ queryKey: ['print', kind, id], queryFn: () => get<Json>(src!(id)), enabled: !!src });
  const signable = ['invoice', 'sales_order', 'purchase_order'].includes(kind);
  const sigs = useQuery({ queryKey: ['doc-signatures', kind, id], queryFn: () => get<Json[]>(`/api/v1/documents/${kind}/${id}/signatures`), enabled: signable, staleTime: 30_000 });
  const { me } = useAuth();
  const [tplId, setTplId] = useState<string>(() => new URLSearchParams(location.search).get('template') ?? '');
  const tplKind = ['invoice', 'sales_order', 'purchase_order'].includes(kind) ? kind : null;
  const tpl = useQuery({ queryKey: ['doc-template', tplKind, tplId], queryFn: () => get<DocTemplate | null>(`/api/v1/doc-templates/for/${tplKind}${tplId ? `?id=${tplId}` : ''}`), enabled: !!tplKind, staleTime: 60_000 });
  const tplList = useQuery({ queryKey: ['doc-templates'], queryFn: () => get<{ templates: Json[] }>('/api/v1/doc-templates'), enabled: !!tplKind, staleTime: 60_000 });
  const base = shapeOrNull(kind, data);
  const s = base && signable ? { ...base, labels: { ...base.labels, signatures: (sigs.data ?? []) as NonNullable<DocLabels['signatures']>, verifyBase: me?.tenant?.id ? `${location.origin}/verify/${me.tenant.id}` : null } } : base;
  useEffect(() => {
    if (s) document.title = `${s.labels.number ?? s.labels.title} — ${s.doc.quote.name}`;
  }, [s]);
  if (!src || error) return <p style={{ padding: 32 }}>This document is not available.</p>;
  if (!s) return <div style={{ padding: 32 }}><Spinner /></div>;
  return (
    <div className="print-page">
      <div className="print-bar no-print">
        <Link to={s.back}>← Back</Link>
        <span className="muted small">Tip: choose “Save as PDF” as the printer to download a PDF.</span>
        {tplKind && (tplList.data?.templates.length ?? 0) > 0 && (
          <select aria-label="Template" value={tplId} onChange={(e) => setTplId(e.target.value)} style={{ maxWidth: 220 }}>
            <option value="">Default template</option>
            {tplList.data!.templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
        <button className="btn primary" onClick={() => window.print()}>
          Print / Save PDF
        </button>
      </div>
      <TemplatedDocument doc={s.doc} labels={s.labels} template={tpl.data ?? null} />
      {kind === 'invoice' && data?.invoice?.irn_qr && <IrnQr qr={data.invoice.irn_qr} irn={data.invoice.irn} />}
    </div>
  );
}

/** The e-invoice's signed QR code from the IRP (rule 48(4)): verifiable with the GST "Verify QR" app. */
function IrnQr({ qr, irn }: { qr: string; irn: string }) {
  const svg = useMemo(() => {
    const q = qrcode(0, 'L');
    q.addData(qr);
    q.make();
    return q.createSvgTag({ cellSize: 2, margin: 1, scalable: true });
  }, [qr]);
  return (
    <div className="upi-qr">
      <div className="qr" role="img" aria-label="E-invoice QR code" dangerouslySetInnerHTML={{ __html: svg }} />
      <div>
        <b>E-invoice (signed by the Invoice Registration Portal)</b>
        <div className="small" style={{ wordBreak: 'break-all' }}>IRN {irn}</div>
      </div>
    </div>
  );
}

/** Customer view of an invoice or order from a signed link (WhatsApp, email). No sign-in. */
export function PublicDocPage() {
  const { token = '' } = useParams();
  const { data, error } = useQuery({
    queryKey: ['public-doc', token],
    queryFn: async () => {
      const r = await fetch(`/api/public/docs/${encodeURIComponent(token)}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error?.message ?? 'This link is not valid');
      return j as { kind: string; data: Json };
    },
    retry: false,
  });
  const s = data ? shape(data.kind, data.data) : null;
  useEffect(() => {
    if (s) document.title = `${s.labels.number ?? s.labels.title} — ${s.doc.company?.name ?? ''}`;
  }, [s]);
  if (error) return <p style={{ padding: 32 }}>{(error as Error).message}</p>;
  if (!s || !data) return <div style={{ padding: 32 }}><Spinner /></div>;
  return (
    <div className="print-page">
      <div className="print-bar no-print">
        <span className="muted small">{s.doc.company?.name}</span>
        <div className="row">
          {data.data.payUrl && (
            <a className="btn primary" href={data.data.payUrl} target="_blank" rel="noopener noreferrer">
              Pay online
            </a>
          )}
          <button className="btn" onClick={() => window.print()}>
            Download PDF
          </button>
        </div>
      </div>
      <TemplatedDocument doc={s.doc} labels={{ ...s.labels, signatures: (data.data.signatures ?? []) as NonNullable<DocLabels['signatures']>, verifyBase: data.data.verifyBase ?? null }} template={data.data.template ?? null} />
      {data.kind === 'invoice' && data.data.invoice?.irn_qr && <IrnQr qr={data.data.invoice.irn_qr} irn={data.data.invoice.irn} />}
    </div>
  );
}

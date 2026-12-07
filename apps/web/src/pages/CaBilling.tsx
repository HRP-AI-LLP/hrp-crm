/**
 * The CA's Billing & GST screen: a read-only view of receivables, deposits & guarantees, and the GST
 * returns / portal for their review. Writes (recording deposits, adding or removing a GSTIN, resetting
 * portal data) are hidden here and blocked server-side — this is for a compliance-scoped professional.
 */
import { useEffect, useState } from 'react';
import { Deposits } from '../components/books/Deposits';
import { Receivables } from '../components/ops/BillingPanels';
import { GstPortal } from '../components/gst/GstPortal';
import { Empty } from '../components/ui';
import { useAuth } from '../lib/auth';

type Tab = 'ar' | 'deposits' | 'gst';
const TABS: [Tab, string][] = [
  ['ar', 'Receivables'],
  ['deposits', 'Deposits & guarantees'],
  ['gst', 'GST Returns & Portal'],
];

export function CaBillingPage() {
  const { me, can } = useAuth();
  const [tab, setTab] = useState<Tab>(() => (TABS.find(([k]) => k === window.location.hash.slice(1))?.[0] ?? 'ar'));
  useEffect(() => window.history.replaceState(null, '', `#${tab}`), [tab]);
  if (!me) return null;
  if (!can('compliance') && !can('books') && !can('billing')) return <Empty title="Billing & GST">Ask the workspace owner for access to this.</Empty>;
  return (
    <>
      <div className="hero">
        <div>
          <h1>Billing & GST</h1>
          <p>Receivables, deposits and GST returns — for your review.</p>
        </div>
      </div>
      <section className="panel">
        <div className="tabs" role="tablist">
          {TABS.map(([k, l]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
              {l}
            </button>
          ))}
        </div>
        <div className="panel-body">
          {tab === 'ar' && <Receivables />}
          {tab === 'deposits' && <Deposits readOnly />}
          {tab === 'gst' && <GstPortal restricted />}
        </div>
      </section>
    </>
  );
}

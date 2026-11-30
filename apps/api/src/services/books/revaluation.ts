/**
 * Period-end foreign-currency revaluation (unrealized gain/loss).
 *
 * Open foreign-currency receivables (invoices) and payables (bills) are carried in the base-currency
 * ledger at the rate on their document date. At a period end their base value has drifted with the
 * exchange rate. This posts the drift as an unrealized FX gain/loss on `asOf`, and immediately posts a
 * reversing entry on the next day — so when each document is actually settled, the realized FX
 * computed by the payment posting is correct and not double-counted. Admin-triggered, not automatic.
 */
import { badRequest, conflict } from '../../lib/errors';
import type { RecordCtx } from '../records';
import { type JLine, type JournalInput, postJournal, postingOn, r2, sys } from './ledger';

const nextDay = (iso: string): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

interface OpenDoc { party_id: string; currency: string; exchange_rate: string; balance_due: string }

async function closingRate(ctx: RecordCtx, currency: string, asOf: string): Promise<number | null> {
  const r = await ctx.tx.one<{ rate: string }>(
    `select rate from exchange_rates where tenant_id = $1 and currency = $2 and rate_date <= $3 order by rate_date desc limit 1`,
    [ctx.tenantId, currency, asOf],
  );
  return r ? Number(r.rate) : null;
}

export interface RevaluationResult {
  asOf: string;
  reversalDate: string;
  journalId: string | null;
  reversalId: string | null;
  baseCurrency: string;
  currencies: { currency: string; rate: number; receivables: number; payables: number; gainLoss: number }[];
  missingRates: string[];
  netGainLoss: number;
}

/** Revalue open foreign AR/AP at `asOf`, posting an unrealized FX gain/loss and its next-day reversal. */
export async function revalueForeignBalances(ctx: RecordCtx, input: { asOf: string; preview?: boolean }): Promise<RevaluationResult> {
  const cfg = await postingOn(ctx.tx, ctx.tenantId);
  if (!cfg) throw badRequest('Books are not switched on for this workspace');
  const base = cfg.base_currency;
  const asOf = input.asOf;
  if (cfg.lock_date && asOf <= cfg.lock_date) throw badRequest(`The books are locked up to ${cfg.lock_date}; pick a later date`);
  if (!input.preview) {
    const existing = await ctx.tx.one(`select 1 from journals where tenant_id = $1 and source_type = 'fx_revaluation' and entry_date = $2 and void_reason is null`, [ctx.tenantId, asOf]);
    if (existing) throw conflict(`A revaluation has already been posted for ${asOf}`);
  }

  // open foreign-currency receivables and payables as of the run date
  const invoices = await ctx.tx.query<OpenDoc>(
    `select account_id as party_id, currency, exchange_rate, balance_due from invoices
      where tenant_id = $1 and deleted_at is null and status not in ('draft', 'cancelled', 'void')
        and currency <> $2 and coalesce(balance_due, 0) > 0`,
    [ctx.tenantId, base],
  );
  const bills = await ctx.tx.query<OpenDoc>(
    `select vendor_id as party_id, currency, exchange_rate, balance_due from bills
      where tenant_id = $1 and deleted_at is null and status not in ('draft', 'void', 'cancelled')
        and currency <> $2 and coalesce(balance_due, 0) > 0`,
    [ctx.tenantId, base],
  );

  const arId = await sys(ctx.tx, ctx.tenantId, 'ar');
  const apId = await sys(ctx.tx, ctx.tenantId, 'ap');
  const fxId = await sys(ctx.tx, ctx.tenantId, 'fx_gain_loss');

  const rateCache = new Map<string, number | null>();
  const rateFor = async (ccy: string) => {
    if (!rateCache.has(ccy)) rateCache.set(ccy, await closingRate(ctx, ccy, asOf));
    return rateCache.get(ccy)!;
  };

  const perCcy = new Map<string, { rate: number; receivables: number; payables: number; gainLoss: number }>();
  const missingRates = new Set<string>();
  // signed base-currency delta per party: + means the asset/liability base value rose
  const arByParty = new Map<string, number>();
  const apByParty = new Map<string, number>();

  const accrue = async (doc: OpenDoc, kind: 'ar' | 'ap') => {
    const rate = await rateFor(doc.currency);
    if (rate == null) { missingRates.add(doc.currency); return; }
    const bal = Number(doc.balance_due);
    const delta = r2(bal * (rate - Number(doc.exchange_rate)));
    if (!delta) { ensureCcy(doc.currency, rate); return; }
    (kind === 'ar' ? arByParty : apByParty).set(doc.party_id, r2(((kind === 'ar' ? arByParty : apByParty).get(doc.party_id) ?? 0) + delta));
    const c = ensureCcy(doc.currency, rate);
    if (kind === 'ar') { c.receivables = r2(c.receivables + delta); c.gainLoss = r2(c.gainLoss + delta); }
    else { c.payables = r2(c.payables + delta); c.gainLoss = r2(c.gainLoss - delta); }
  };
  function ensureCcy(ccy: string, rate: number) {
    let c = perCcy.get(ccy);
    if (!c) { c = { rate, receivables: 0, payables: 0, gainLoss: 0 }; perCcy.set(ccy, c); }
    return c;
  }

  for (const d of invoices) await accrue(d, 'ar');
  for (const d of bills) await accrue(d, 'ap');

  // build the entry: AR per customer, AP per vendor, and the balancing FX line
  const lines: JLine[] = [];
  let netEffect = 0; // Σ(debit − credit) over the AR/AP lines
  for (const [partyId, delta] of arByParty) {
    if (!delta) continue;
    lines.push({ accountId: arId, partyType: 'customer', partyId, debit: delta > 0 ? delta : 0, credit: delta < 0 ? -delta : 0, description: 'Unrealized FX revaluation' });
    netEffect = r2(netEffect + delta);
  }
  for (const [partyId, delta] of apByParty) {
    if (!delta) continue;
    // a liability that is worth more in base currency is a credit to AP
    lines.push({ accountId: apId, partyType: 'vendor', partyId, debit: delta < 0 ? -delta : 0, credit: delta > 0 ? delta : 0, description: 'Unrealized FX revaluation' });
    netEffect = r2(netEffect - delta);
  }
  const net = r2(Array.from(perCcy.values()).reduce((s, c) => s + c.gainLoss, 0));
  if (lines.length) {
    // fx line balances the entry: a net gain is a credit to the P&L account
    lines.push(netEffect > 0 ? { accountId: fxId, credit: netEffect, description: 'Unrealized exchange gain' } : { accountId: fxId, debit: -netEffect, description: 'Unrealized exchange loss' });
  }

  const currencies = Array.from(perCcy.entries()).map(([currency, c]) => ({ currency, rate: c.rate, receivables: c.receivables, payables: c.payables, gainLoss: c.gainLoss }));
  const reversalDate = nextDay(asOf);
  if (!lines.length || input.preview) return { asOf, reversalDate, journalId: null, reversalId: null, baseCurrency: base, currencies, missingRates: [...missingRates], netGainLoss: net };

  const common: Omit<JournalInput, 'date' | 'lines' | 'sourceType'> = { reference: `FX ${asOf}`, currency: base };
  const journalId = await postJournal(ctx.tx, ctx.tenantId, { ...common, date: asOf, sourceType: 'fx_revaluation', narration: `Unrealized FX revaluation as at ${asOf}`, lines });
  const reversed = lines.map((l) => ({ ...l, debit: l.credit ?? 0, credit: l.debit ?? 0 }));
  const reversalId = await postJournal(ctx.tx, ctx.tenantId, { ...common, date: reversalDate, sourceType: 'fx_revaluation_reversal', narration: `Reversal of FX revaluation as at ${asOf}`, lines: reversed });

  return { asOf, reversalDate, journalId, reversalId, baseCurrency: base, currencies, missingRates: [...missingRates], netGainLoss: net };
}

/**
 * Server-side PDF of a document's public print view, via Cloudflare Browser Rendering. It loads the
 * same /doc/<token> page the customer sees (the QuoteDocument template) and prints it to PDF, so every
 * server-generated PDF is identical to the on-screen preview, the Export PDF and the DSC-signed PDF.
 * Throws when BROWSER is not configured or rendering fails; callers fall back to the pdf-lib layout.
 */
import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';
import { docToken } from './whatsapp';

export async function renderDocPdf(env: Env, origin: string, tenantId: string, kind: 'invoice' | 'sales_order', id: string): Promise<Uint8Array> {
  if (!env.BROWSER) throw new Error('Browser Rendering (BROWSER binding) is not configured');
  if (!origin) throw new Error('No origin to render from');
  const token = await docToken(env, tenantId, kind, id);
  const url = `${origin.replace(/\/+$/, '')}/doc/${token}`;
  const browser = await puppeteer.launch(env.BROWSER as any);
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 30000 });
    // the printable document mounts as .qdoc inside the public view
    await page.waitForSelector('.qdoc', { timeout: 15000 });
    await new Promise((r) => setTimeout(r, 400)); // let web fonts and the pay-QR settle
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, margin: { top: '0', right: '0', bottom: '0', left: '0' } });
    return new Uint8Array(pdf);
  } finally {
    await browser.close().catch(() => {});
  }
}

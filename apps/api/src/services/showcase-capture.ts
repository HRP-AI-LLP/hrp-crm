/**
 * Live showcase capture via Cloudflare Browser Rendering (the BROWSER binding). Logs into the demo
 * URL with the item's stored demo credentials, takes full-page screenshots, records a short GIF
 * walkthrough, and returns the rendered page text for richer analysis. Everything is best-effort and
 * guarded — if Browser Rendering isn't configured or the site blocks it, callers fall back to the
 * free path. 2FA cannot be automated, so use a demo account without two-step sign-in.
 */
import puppeteer from '@cloudflare/puppeteer';
import { decode } from 'fast-png';
import { GIFEncoder, quantize, applyPalette } from 'gifenc';
import { ApiError, notFound } from '../lib/errors';
import { decryptSecret } from '../lib/crypto';
import { saveFile } from './files';
import type { RecordCtx } from './records';
import { slugify, type ShowcaseCtx } from './showcase';

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* eslint-disable @typescript-eslint/no-explicit-any */
async function shot(page: any, full: boolean): Promise<Uint8Array> {
  const b = await page.screenshot({ fullPage: full, type: 'png' });
  return b instanceof Uint8Array ? b : new Uint8Array(b as ArrayBuffer);
}

async function tryLogin(page: any, username: string, password: string, workspace?: string | null): Promise<boolean> {
  // Classify the visible inputs by their associated LABEL / placeholder / name / id (not fragile CSS),
  // so we fill the right field even when the email box is type="text" and there's an org-code box
  // (e.g. HRMS: "Organisation code" + "Email or employee code"). Mark each with data-cap for typing.
  const found: { ws: boolean; user: boolean; pw: boolean } = await page
    .evaluate(() => {
      const vis = (el: any) => el && el.offsetParent !== null;
      const inputs = (Array.from(document.querySelectorAll('input')) as any[]).filter((i) => i.type !== 'hidden' && vis(i));
      const label = (el: any) => {
        let t = '';
        try { if (el.id) { const l = document.querySelector('label[for="' + (window.CSS ? CSS.escape(el.id) : el.id) + '"]'); if (l) t += ' ' + (l.textContent || ''); } } catch {}
        const wrap = el.closest ? el.closest('label') : null;
        if (wrap) t += ' ' + (wrap.textContent || '');
        t += ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.placeholder || '') + ' ' + (el.name || '') + ' ' + (el.id || '');
        return t.toLowerCase();
      };
      const pw = inputs.find((i) => i.type === 'password');
      const wsRe = /workspace|organi|org[ -]?code|tenant|\bcompany\b|subdomain|\bdomain\b/;
      const userRe = /e-?mail|employee|user|login|phone|mobile|account/;
      const ws = inputs.find((i) => i.type !== 'password' && wsRe.test(label(i)));
      let user = inputs.find((i) => i.type === 'email') || inputs.find((i) => i.type !== 'password' && i !== ws && userRe.test(label(i)));
      if (!user) user = inputs.find((i) => i.type !== 'password' && i !== ws);
      const mark = (el: any, tag: string) => { if (el) el.setAttribute('data-cap', tag); };
      mark(ws, 'ws'); mark(user, 'user'); mark(pw, 'pw');
      return { ws: !!ws, user: !!user, pw: !!pw };
    })
    .catch(() => ({ ws: false, user: false, pw: false }));
  if (!found.pw || !found.user) return false; // no sign-in form here (or a 2FA / non-login page)
  if (workspace && found.ws) {
    const el = await page.$('[data-cap="ws"]').catch(() => null);
    if (el) await el.type(workspace, { delay: 15 }).catch(() => {});
  }
  const uel = await page.$('[data-cap="user"]').catch(() => null);
  if (uel) await uel.type(username, { delay: 15 }).catch(() => {});
  const pel = await page.$('[data-cap="pw"]').catch(() => null);
  if (pel) await pel.type(password, { delay: 15 }).catch(() => {});
  const btn = (await page.$('button[type=submit]').catch(() => null)) || (await page.$('form button').catch(() => null)) || (await page.$('button').catch(() => null));
  const nav = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 15000 }).catch(() => {});
  if (btn) await btn.click().catch(() => {});
  else await page.keyboard.press('Enter').catch(() => {});
  await nav;
  return true;
}

/* ---- GIF encoding from PNG viewport frames (consistent size) ---- */
function toRgba(dec: { width: number; height: number; data: ArrayLike<number>; channels: number }): { w: number; h: number; rgba: Uint8Array } {
  const { width, height, channels } = dec;
  const src = dec.data as ArrayLike<number>;
  if (channels === 4) return { w: width, h: height, rgba: Uint8Array.from(src as any) };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++) {
    rgba[j++] = src[i * channels] as number;
    rgba[j++] = src[i * channels + 1] as number;
    rgba[j++] = src[i * channels + 2] as number;
    rgba[j++] = 255;
  }
  return { w: width, h: height, rgba };
}
function downscale(rgba: Uint8Array, w: number, h: number, tw: number): { rgba: Uint8Array; w: number; h: number } {
  if (w <= tw) return { rgba, w, h };
  const th = Math.max(1, Math.round((h * tw) / w));
  const out = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const sy = Math.floor((y * h) / th);
    for (let x = 0; x < tw; x++) {
      const sx = Math.floor((x * w) / tw);
      const si = (sy * w + sx) * 4;
      const di = (y * tw + x) * 4;
      out[di] = rgba[si]!; out[di + 1] = rgba[si + 1]!; out[di + 2] = rgba[si + 2]!; out[di + 3] = 255;
    }
  }
  return { rgba: out, w: tw, h: th };
}
function encodeGif(pngs: Uint8Array[]): Uint8Array | null {
  if (!pngs.length) return null;
  const enc = GIFEncoder();
  let dim: { w: number; h: number } | null = null;
  let frames = 0;
  for (const png of pngs) {
    let s: { rgba: Uint8Array; w: number; h: number };
    try {
      const d = toRgba(decode(png) as any);
      s = downscale(d.rgba, d.w, d.h, 560);
    } catch {
      continue;
    }
    if (!dim) dim = { w: s.w, h: s.h };
    if (s.w !== dim.w || s.h !== dim.h) continue;
    const palette = quantize(s.rgba, 256);
    const index = applyPalette(s.rgba, palette);
    enc.writeFrame(index, s.w, s.h, { palette, delay: 900 });
    frames++;
  }
  if (!frames) return null;
  enc.finish();
  return enc.bytes();
}

export type CaptureResult = { screenshots: number; gif: boolean; loggedIn: boolean; text: string; note: string };

/** Capture the live product: login + full-page screenshots + GIF walkthrough + rendered text. */
export async function captureLive(ctx: ShowcaseCtx, id: string): Promise<CaptureResult> {
  if (!ctx.env.BROWSER) throw new ApiError(500, 'not_configured', 'Browser Rendering (BROWSER binding) is not configured on this deployment.');
  const item = await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId, readOnly: true }, (tx) =>
    tx.one<{ name: string; demo_url: string | null; prod_url: string | null; demo_username: string | null; demo_workspace: string | null; demo_password_enc: string | null; demo_login_url: string | null; demo_prelogin: boolean | null }>(
      `select name, demo_url, prod_url, demo_username, demo_workspace, demo_password_enc, demo_login_url, demo_prelogin from showcase_items where tenant_id = $1 and id = $2`,
      [ctx.tenantId, id],
    ),
  );
  if (!item) throw notFound('Showcase item not found');
  const url = item.demo_login_url || item.demo_url || item.prod_url;
  if (!url) return { screenshots: 0, gif: false, loggedIn: false, text: '', note: 'No demo or product URL is set for this item.' };

  let password = '';
  if (item.demo_password_enc && ctx.env.DATA_ENCRYPTION_KEY) {
    try { password = await decryptSecret(ctx.env.DATA_ENCRYPTION_KEY, item.demo_password_enc, ctx.tenantId); } catch { password = ''; }
  }

  const frames: Uint8Array[] = [];
  const shots: { buf: Uint8Array; caption: string }[] = [];
  let loggedIn = false;
  let text = '';
  let note = '';

  const browser = await puppeteer.launch(ctx.env.BROWSER as any);
  const texts: string[] = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {});
    await settle(1500);
    const landing = await shot(page, true);
    const prelogin = !!item.demo_prelogin;
    // Pre-authenticated demo link: the URL itself signs the demo user in, so skip the form.
    if (!prelogin && item.demo_username && password) {
      await tryLogin(page, item.demo_username, password, item.demo_workspace).catch(() => {});
      await settle(3000);
    } else if (prelogin) {
      await settle(2000);
    }
    // Discover the app's own navigation. Finding real in-app links is our signal that login
    // actually cleared (a login or 2FA screen has none) and gives us one page per functionality.
    const links: { href: string; text: string }[] = await page
      .evaluate(() => {
        const origin = location.origin;
        const seen = new Set<string>();
        const out: { href: string; text: string }[] = [];
        for (const a of Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[]) {
          let href = '';
          try { href = a.href; } catch { continue; }
          if (!href.startsWith(origin)) continue;
          const path = new URL(href).pathname;
          const label = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
          if (!label || path === location.pathname || seen.has(path)) continue;
          if (/(logout|sign[- ]?out|password)/i.test(label)) continue;
          seen.add(path);
          out.push({ href, text: label });
          if (out.length >= 20) break;
        }
        return out;
      })
      .catch(() => [] as { href: string; text: string }[]);
    loggedIn = links.length >= 2;
    if (prelogin) {
      if (!loggedIn)
        note = 'Opened the pre-authenticated demo link but found no in-app navigation to crawl. Check that the link signs the demo user straight in (not to a login form) and is still valid — magic links can expire or be single-use.';
    } else if (!(item.demo_username && password)) {
      note = 'No demo credentials are set for this item.';
    } else if (!loggedIn) {
      const onLogin = !!(await page.$('input[type=password]').catch(() => null));
      const captcha = await page
        .evaluate(() => !!document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, [data-sitekey], iframe[src*="recaptcha"], .g-recaptcha, iframe[src*="hcaptcha"]'))
        .catch(() => false);
      note = captcha
        ? 'The login is protected by a bot check (CAPTCHA / Cloudflare Turnstile) that automated capture cannot pass. In the demo app, exempt the demo login from the bot check, or provide a pre-authenticated demo link (set it as the Login URL) that signs the demo user in without the form.'
        : onLogin
          ? 'Could not sign in — still on the login page after submitting. Check the email/password, the organisation/workspace code, or whether the demo account has 2FA (which cannot be automated).'
          : 'Signed in, but no in-app navigation was found to crawl (the app may use non-link navigation).';
    }
    if (loggedIn) {
      shots.push({ buf: await shot(page, true), caption: 'Dashboard' });
      frames.push(await shot(page, false));
      texts.push(String(await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')));
      const MAX_PAGES = 10;
      const MAX_SHOTS = 22;
      let visited = 0;
      for (const link of links.slice(0, MAX_PAGES)) {
        if (shots.length >= MAX_SHOTS) break;
        try {
          await page.goto(link.href, { waitUntil: 'networkidle0', timeout: 20000 });
          await settle(1100);
          shots.push({ buf: await shot(page, true), caption: link.text });
          frames.push(await shot(page, false));
          if (texts.length < 6) texts.push(`## ${link.text}\n` + String(await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')));
          // On the first several sections, open one primary action (New / Create / Compose …) to
          // capture a composer/modal — deeper functionality than the list page alone — then close it.
          if (visited < 5 && shots.length < MAX_SHOTS) {
            const opened: string | null = await page
              .evaluate(() => {
                const re = /\b(new|create|add|compose|write|generate|schedule|connect)\b/i;
                const els = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]')) as HTMLElement[];
                const el = els.find((b) => re.test((b.textContent || '').trim()) && b.offsetParent !== null && (b.textContent || '').trim().length < 32);
                if (!el) return null;
                el.click();
                return (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30);
              })
              .catch(() => null);
            if (opened) {
              await settle(1300);
              shots.push({ buf: await shot(page, true), caption: `${link.text} · ${opened}` });
              frames.push(await shot(page, false));
              await page.keyboard.press('Escape').catch(() => {});
              await settle(400);
            }
          }
          visited++;
        } catch {
          /* skip a page that won't load */
        }
      }
    } else {
      // login never cleared (e.g. 2FA) — keep just the public landing, not a pile of login shots
      shots.push({ buf: landing, caption: 'Landing (not signed in)' });
    }
    text = texts.join('\n\n').slice(0, 8000);
  } finally {
    await browser.close().catch(() => {});
  }

  let gifBytes: Uint8Array | null = null;
  try { gifBytes = frames.length >= 3 ? encodeGif(frames.slice(0, 12)) : null; } catch { gifBytes = null; }

  const saved: { fileId: string; caption: string }[] = [];
  await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId }, async (tx) => {
    const rc: RecordCtx = { tx, meta: ctx.meta, principal: ctx.principal, tenantId: ctx.tenantId };
    for (const s of shots) {
      if (!s.buf?.length) continue;
      const f = await saveFile(rc, ctx.env, { objectKey: 'showcase', recordId: id, name: `${slugify(item.name)}-${slugify(s.caption)}-${saved.length + 1}.png`, bytes: s.buf }, { system: true, allowBinary: true });
      saved.push({ fileId: f.id, caption: s.caption });
    }
    let gifId: string | null = null;
    if (gifBytes?.length) {
      const f = await saveFile(rc, ctx.env, { objectKey: 'showcase', recordId: id, name: `${slugify(item.name)}-walkthrough.gif`, bytes: gifBytes }, { system: true, allowBinary: true });
      gifId = f.id;
    }
    const cur = await tx.one<{ screenshots: unknown; hero_file_id: string | null }>(`select screenshots, hero_file_id from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
    const AUTO_CAPS = new Set(['Landing', 'Signed in', 'Dashboard', 'Overview', 'Landing (not signed in)', 'Walkthrough (GIF)']);
    const existing = (Array.isArray(cur?.screenshots) ? (cur!.screenshots as Record<string, unknown>[]) : []).filter((x) => !(x && (x.auto || AUTO_CAPS.has(String(x.caption)) || String(x.caption ?? '').includes(' \u00b7 '))));
    const newShots = [...saved.map((s) => ({ fileId: s.fileId, caption: s.caption, auto: true })), ...(gifId ? [{ fileId: gifId, caption: 'Walkthrough (GIF)', auto: true }] : [])];
    const hero = saved[0]?.fileId ?? cur?.hero_file_id ?? null;
    await tx.query(`update showcase_items set screenshots = $3, hero_file_id = coalesce($4, hero_file_id), updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, id, JSON.stringify([...existing, ...newShots]), hero]);
  });

  return { screenshots: saved.length, gif: !!gifBytes, loggedIn, text, note };
}

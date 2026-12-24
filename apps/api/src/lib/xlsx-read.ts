// Read an .xlsx / .xlsm workbook (OOXML = a ZIP of XML) for AI context: every sheet INCLUDING hidden /
// very-hidden ones, cell values AND formulas, defined names (named ranges / indexes), and whether the
// file carries VBA macros (with a best-effort peek at readable strings inside the macro project).
// No third-party dependency: the ZIP container is parsed by hand and each entry is inflated with the
// Workers-native DecompressionStream('deflate-raw'), the same primitive used elsewhere in this API.

import { abuf } from './bytes';

const td = new TextDecoder();

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([abuf(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

// Unzip only the parts we need, decompressing lazily. Returns a map of path -> raw bytes.
async function unzip(bytes: Uint8Array, want: (name: string) => boolean): Promise<Record<string, Uint8Array>> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // locate End Of Central Directory (0x06054b50), scanning backwards over the optional comment
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65535; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true); // start of central directory
  const out: Record<string, Uint8Array> = {};
  for (let n = 0; n < count && p + 46 <= bytes.length; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = td.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!want(name)) continue;
    // local header: data starts after its own name + extra fields
    if (dv.getUint32(localOff, true) !== 0x04034b50) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    try {
      out[name] = method === 0 ? comp.slice() : await inflateRaw(comp);
    } catch {
      /* skip an entry we can't inflate */
    }
  }
  return out;
}

export type XlsxSheet = { name: string; hidden: boolean; rows: string[] };
export type XlsxSummary = {
  sheets: XlsxSheet[];
  definedNames: { name: string; ref: string }[];
  hasMacros: boolean;
  macroStrings: string[];
};

function dec(s: string | undefined): string {
  if (!s) return '';
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

function printableStrings(bytes: Uint8Array, min = 6, max = 120): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b >= 32 && b < 127) cur += String.fromCharCode(b);
    else {
      if (cur.length >= min) out.push(cur);
      cur = '';
    }
    if (out.length > 4000) break;
  }
  if (cur.length >= min) out.push(cur);
  return [...new Set(out.filter((s) => s.length <= max && /[A-Za-z]/.test(s)))];
}

/** Returns null when the bytes are not a readable xlsx/xlsm. */
export async function readXlsx(bytes: Uint8Array, opts: { maxRowsPerSheet?: number } = {}): Promise<XlsxSummary | null> {
  const maxRows = opts.maxRowsPerSheet ?? 300;
  let zip: Record<string, Uint8Array>;
  try {
    zip = await unzip(bytes, (n) =>
      n === 'xl/workbook.xml' ||
      n === 'xl/_rels/workbook.xml.rels' ||
      n === 'xl/sharedStrings.xml' ||
      n === 'xl/vbaProject.bin' ||
      n.startsWith('xl/worksheets/'),
    );
  } catch {
    return null;
  }
  if (!zip['xl/workbook.xml']) return null;
  const text = (k: string) => (zip[k] ? td.decode(zip[k]!) : '');

  // shared strings
  const ss: string[] = [];
  const ssXml = text('xl/sharedStrings.xml');
  if (ssXml) for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push([...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => dec(x[1])).join(''));

  // relationships: rId -> worksheet path
  const rels = new Map<string, string>();
  for (const m of text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*\/>/g)) {
    const id = (m[0].match(/Id="([^"]+)"/) || [])[1];
    let target = (m[0].match(/Target="([^"]+)"/) || [])[1] ?? '';
    if (id && target) {
      target = target.replace(/^\//, '');
      if (!target.startsWith('xl/')) target = 'xl/' + target;
      rels.set(id, target);
    }
  }

  const wb = text('xl/workbook.xml');
  const sheetMeta: { name: string; hidden: boolean; path: string }[] = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*\/>/g)) {
    const tag = m[0];
    const name = dec((tag.match(/name="([^"]*)"/) || [])[1]);
    const state = (tag.match(/state="([^"]*)"/) || [])[1] ?? 'visible';
    const rid = (tag.match(/r:id="([^"]*)"/) || [])[1] ?? '';
    sheetMeta.push({ name, hidden: state === 'hidden' || state === 'veryHidden', path: rels.get(rid) ?? '' });
  }

  const definedNames: { name: string; ref: string }[] = [];
  for (const m of wb.matchAll(/<definedName\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/definedName>/g)) definedNames.push({ name: dec(m[1]), ref: dec(m[2]).trim() });

  const sheets: XlsxSheet[] = sheetMeta.map((sm) => {
    const xml = sm.path ? text(sm.path) : '';
    const rows: string[] = [];
    if (xml) {
      for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        if (rows.length >= maxRows) {
          rows.push('… (more rows omitted)');
          break;
        }
        const cells: string[] = [];
        for (const cm of rm[1]!.matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = cm[1] ?? '';
          const inner = cm[2] ?? '';
          const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1] ?? '';
          const type = (attrs.match(/t="([^"]+)"/) || [])[1];
          const f = dec((inner.match(/<f[^>]*>([\s\S]*?)<\/f>/) || [])[1]);
          const vRaw = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          let val = '';
          if (type === 's' && vRaw != null) val = ss[Number(vRaw)] ?? '';
          else if (type === 'inlineStr') val = dec((inner.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1]);
          else if (vRaw != null) val = dec(vRaw);
          const parts: string[] = [];
          if (val) parts.push(val);
          if (f) parts.push(`[=${f}]`);
          if (ref && parts.length) cells.push(`${ref}=${parts.join(' ')}`);
        }
        if (cells.length) rows.push(cells.join('  '));
      }
    }
    return { name: sm.name, hidden: sm.hidden, rows };
  });

  const macro = zip['xl/vbaProject.bin'];
  return { sheets, definedNames, hasMacros: !!macro, macroStrings: macro ? printableStrings(macro).slice(0, 60) : [] };
}

/** Render an xlsx summary as compact text for an AI prompt, capped to ~`cap` characters. */
export function xlsxToText(x: XlsxSummary, cap = 12000): string {
  const out: string[] = [];
  if (x.definedNames.length) out.push(`Named ranges / indexes: ${x.definedNames.map((d) => `${d.name} → ${d.ref}`).join('; ')}`);
  if (x.hasMacros) out.push(`VBA macros: present${x.macroStrings.length ? `. Readable strings (best-effort): ${x.macroStrings.join(' | ').slice(0, 1500)}` : ''}`);
  for (const s of x.sheets) {
    out.push(`\n# Sheet: ${s.name}${s.hidden ? ' (HIDDEN)' : ''}`);
    out.push(s.rows.length ? s.rows.join('\n') : '(empty)');
    if (out.join('\n').length > cap) break;
  }
  return out.join('\n').slice(0, cap);
}

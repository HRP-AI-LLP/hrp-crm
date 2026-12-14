/**
 * Markdown table repair, shared by the in-app viewer (components/Markdown.tsx) and the document
 * exporters (lib/docexport.ts, which hand the text to `marked`).
 *
 * Generated documents sometimes emit a broken table in one of two ways, and neither GFM (`marked`) nor
 * our own small parser can render either:
 *   (a) the whole table on a single line — header, `|---|---|` delimiter and every data row run
 *       together with no line breaks — so it renders as one long paragraph of raw `| … |` pipes; or
 *   (b) the body separated from the header/delimiter by a blank line, or a stray extra `| --- |` rule
 *       row after the real delimiter, so the header renders as an empty table and the rows spill out
 *       below it as a paragraph.
 * This normaliser rebuilds each table block so its rows are contiguous and on their own lines, and
 * leaves well-formed tables and all other text untouched.
 */

/** A GFM delimiter row: `| --- | :--: |`, pipes optional, two or more dashes per cell. */
export const isTableRule = (row: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(row);

const isPipeRow = (row: string | undefined) => row !== undefined && /^\s*\|/.test(row);
/** A single delimiter cell, e.g. `---` or `:--:`. */
const isRuleCell = (c: string) => /^:?-{2,}:?$/.test(c);
/** Two or more delimiter cells in a row, inline — the signature of a table collapsed onto one line. */
const INLINE_RULE = /\|\s*:?-{2,}:?\s*\|\s*:?-{2,}:?\s*\|/;

/**
 * Rebuild a table that was emitted on a single line. The column count N is taken from the first run of
 * delimiter cells; the flat list of cells is then regrouped into rows of N, skipping the empty token
 * that marks a row boundary (`| |`) while keeping genuinely empty cells inside a row. Returns the table
 * as proper lines, or null if the line doesn't confidently parse as a table.
 */
function reconstructCollapsedTable(line: string): string[] | null {
  const cells = line.split('|').map((s) => s.trim());
  if (cells[0] === '') cells.shift();
  if (cells.length && cells[cells.length - 1] === '') cells.pop();
  let n = 0;
  for (let i = 0; i < cells.length; i++) {
    if (isRuleCell(cells[i]!)) {
      let run = 0;
      for (let j = i; j < cells.length && isRuleCell(cells[j]!); j++) run++;
      n = run;
      break;
    }
  }
  if (n < 2) return null;
  const rows: string[][] = [];
  let buf: string[] = [];
  for (const c of cells) {
    if (c === '' && buf.length === 0) continue; // row boundary (or leading padding)
    buf.push(c);
    if (buf.length === n) {
      rows.push(buf);
      buf = [];
    }
  }
  if (buf.length) {
    while (buf.length < n) buf.push('');
    rows.push(buf);
  }
  if (rows.length < 2) return null;
  const out = rows.map((r) => `| ${r.join(' | ')} |`);
  out[1] = `| ${rows[1]!.map(() => '---').join(' | ')} |`; // normalise the delimiter row
  return out;
}

/** Repair malformed table blocks (see file header). Leaves well-formed tables and all other text as-is. */
export function normalizeMarkdownTables(src: string): string {
  const lines = src.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // (a) a whole table collapsed onto one line (header + inline delimiter + rows, no line breaks)
    if (isPipeRow(line) && !isTableRule(line) && INLINE_RULE.test(line)) {
      const rebuilt = reconstructCollapsedTable(line);
      if (rebuilt) {
        out.push(...rebuilt);
        continue;
      }
    }
    // (b) a table whose body is split from the delimiter by blank lines or a stray extra rule row
    if (/^\s*\|.*\|/.test(line) && isTableRule(lines[i + 1] ?? '') && !isTableRule(line)) {
      out.push(line, lines[i + 1]!);
      let j = i + 2;
      for (;;) {
        // look past any blank lines; the table continues only if a pipe row follows them
        let k = j;
        while (k < lines.length && !lines[k]!.trim()) k++;
        if (!isPipeRow(lines[k])) break; // the table has ended — leave the rest (incl. blanks) alone
        j = k;
        const row = lines[j++]!;
        if (isTableRule(row)) continue; // drop a stray extra delimiter row
        out.push(row);
      }
      i = j - 1;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

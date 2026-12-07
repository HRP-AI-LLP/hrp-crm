/**
 * Markdown table repair, shared by the in-app viewer (components/Markdown.tsx) and the document
 * exporters (lib/docexport.ts, which hand the text to `marked`).
 *
 * Generated documents sometimes emit a table whose body is separated from the header/delimiter by a
 * blank line, or that carries a stray extra `| --- | --- |` rule row after the real delimiter. Both
 * GFM (`marked`) and our own small parser treat a blank line as the end of the table, so the header
 * renders as an empty table and every data row spills out below it as a paragraph of raw `| … |`
 * pipes. This normaliser rebuilds each table block so its rows are contiguous: it drops blank lines
 * and stray rule-only rows that sit between the delimiter and the data rows (and between data rows),
 * stopping at the first line that is neither blank nor a pipe row — so content that genuinely follows
 * the table is left untouched.
 */

/** A GFM delimiter row: `| --- | :--: |`, pipes optional, two or more dashes per cell. */
export const isTableRule = (row: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(row);

const isPipeRow = (row: string | undefined) => row !== undefined && /^\s*\|/.test(row);

/** Repair malformed table blocks (see file header). Leaves well-formed tables and all other text as-is. */
export function normalizeMarkdownTables(src: string): string {
  const lines = src.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // a table opens with a `| … |` row immediately followed by a delimiter row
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

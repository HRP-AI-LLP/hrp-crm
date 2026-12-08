/**
 * Context engineering for the AI-delivery agents. Rather than concatenating every source and hoping it
 * fits, we assemble the prompt context deliberately: labelled sections, ordered by priority (the agreed
 * requirements and the passages retrieved for this step come first), each capped to its own budget and
 * to a global budget, with repeated lines dropped so the same requirement or call summary isn't spent
 * three times. The result is a compact, well-ordered, non-redundant context the agent can actually use.
 */
export type Section = { label: string; text: string | null | undefined; priority: number; budget?: number };

const norm = (l: string) => l.trim().toLowerCase().replace(/\s+/g, ' ');

export function composeContext(sections: Section[], totalBudget = 60000): string {
  const seen = new Set<string>();
  const out: string[] = [];
  let left = totalBudget;
  for (const s of sections.filter((x) => x.text && x.text.trim()).sort((a, b) => a.priority - b.priority)) {
    if (left <= 200) break;
    const cap = Math.min(s.budget ?? totalBudget, left);
    const kept: string[] = [];
    let used = 0;
    for (const line of s.text!.split('\n')) {
      const key = norm(line);
      // drop a substantive line already included by a higher-priority section (dedup across sources)
      if (key.length > 24 && seen.has(key)) continue;
      if (used + line.length + 1 > cap) break;
      kept.push(line);
      used += line.length + 1;
      if (key.length > 24) seen.add(key);
    }
    const body = kept.join('\n').trim();
    if (body) {
      out.push(`## ${s.label}\n${body}`);
      left -= used;
    }
  }
  return out.join('\n\n');
}

/** Build a retrieval query from a base plus extra terms (step area, key requirement words), deduped. */
export function expandQuery(base: string, ...terms: (string | null | undefined)[]): string {
  const words = new Set<string>();
  const add = (s: string) => s.split(/\s+/).forEach((w) => w && words.add(w));
  add(base);
  for (const t of terms) if (t) add(t);
  return [...words].join(' ').slice(0, 1500);
}

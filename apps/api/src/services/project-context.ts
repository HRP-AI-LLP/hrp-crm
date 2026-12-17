/**
 * Shared project context for the AI features — the calls and the work board — so the AI-delivery agents
 * and the call-minutes agent reason over everything the project knows, not just the one document or the
 * one transcript in front of them. Each builder is read-only, char-budgeted, and returns '' when empty,
 * so a caller can concatenate them freely and a missing source simply contributes nothing.
 */
import type { Tx } from '../lib/db';

type Analysis = {
  summary?: string | null;
  requirements?: { text: string; priority?: string | null; area?: string | null }[];
  decisions?: string[];
  openQuestions?: string[];
  risks?: string[];
};

/**
 * The project's calls, summarised from their saved analyses (summary, requirements, decisions, open
 * questions, risks), most recent first, within a character budget. A call with a transcript but no
 * analysis contributes a short transcript excerpt instead. `excludeEventId` drops the call currently
 * being analysed, so call-minutes don't quote themselves.
 */
export async function callsForAi(tx: Tx, tenantId: string, projectId: string, budget = 14000, excludeEventId?: string | null): Promise<string> {
  const rows = await tx.query<{ id: string; title: string; starts_at: string; analysis: Analysis | null; transcript: string | null }>(
    `select e.id, e.title, e.starts_at::text as starts_at, n.analysis, n.transcript
       from events e join meeting_notes n on n.tenant_id = e.tenant_id and n.event_id = e.id
      where e.tenant_id = $1 and e.related_object = 'project' and e.related_id = $2
        and (n.analysis is not null or n.transcript is not null)
        and ($3::uuid is null or e.id <> $3::uuid)
      order by e.starts_at desc limit 40`,
    [tenantId, projectId, excludeEventId ?? null],
  );
  if (!rows.length) return '';
  const parts: string[] = [];
  let left = budget;
  for (const r of rows) {
    if (left <= 300) break;
    const a = r.analysis ?? {};
    const seg: string[] = [`### Call: ${r.title} — ${r.starts_at.slice(0, 10)}`];
    if (a.summary) seg.push(String(a.summary).slice(0, 700));
    const reqs = (a.requirements ?? []).slice(0, 20).map((q) => `- (${q.priority ?? '?'}) ${q.text}${q.area ? ` [${q.area}]` : ''}`);
    if (reqs.length) seg.push(`Requirements raised:\n${reqs.join('\n')}`);
    if (a.decisions?.length) seg.push(`Decisions: ${a.decisions.slice(0, 12).join(' · ')}`);
    if (a.openQuestions?.length) seg.push(`Open questions: ${a.openQuestions.slice(0, 12).join(' · ')}`);
    if (a.risks?.length) seg.push(`Risks: ${a.risks.slice(0, 8).join(' · ')}`);
    if (!a.summary && !reqs.length && r.transcript) seg.push(`Transcript excerpt:\n${r.transcript.slice(0, 1500)}`);
    const take = seg.join('\n').slice(0, left - 100);
    parts.push(take);
    left -= take.length;
  }
  return parts.length ? `What the project's calls covered (most recent first):\n\n${parts.join('\n\n')}` : '';
}

/** The project's milestones and the current task board (status counts + the open tasks), budget-bounded. */
export async function boardForAi(tx: Tx, tenantId: string, projectId: string, budget = 4000): Promise<string> {
  const parts: string[] = [];
  const ms = await tx.query<{ name: string; status: string; due_date: string | null }>(
    `select name, status, due_date::text as due_date from project_milestones where tenant_id = $1 and project_id = $2 order by position limit 40`,
    [tenantId, projectId],
  );
  if (ms.length) parts.push(`Milestones:\n${ms.map((m) => `- ${m.name} — ${m.status}${m.due_date ? `, due ${m.due_date}` : ''}`).join('\n')}`);
  const counts = await tx.query<{ status: string; n: number }>(
    `select status, count(*)::int as n from project_tasks where tenant_id = $1 and project_id = $2 group by status`,
    [tenantId, projectId],
  );
  if (counts.length) {
    const open = await tx.query<{ name: string; status: string; priority: string; due_date: string | null }>(
      `select name, status, priority, due_date::text as due_date from project_tasks
        where tenant_id = $1 and project_id = $2 and status not in ('done', 'cancelled')
        order by case priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end, due_date nulls last limit 60`,
      [tenantId, projectId],
    );
    const tally = counts.map((c) => `${c.n} ${c.status}`).join(', ');
    const list = open.map((t) => `- ${t.name} (${t.status}${t.priority !== 'medium' && t.priority !== 'none' ? `, ${t.priority}` : ''}${t.due_date ? `, due ${t.due_date}` : ''})`).join('\n');
    parts.push(`Task board — ${tally}.${list ? `\nOpen tasks:\n${list}` : ''}`);
  }
  const text = parts.join('\n\n');
  return text ? `Current project board:\n${text}`.slice(0, budget) : '';
}


/**
 * The project's WhatsApp chats (contact threads, groups and imported exports), most recent first, within
 * a character budget. Each message is "date sender (side): body"; side is team (us) or client (the
 * customer), so the agent can tell who asked for what. Reads project_chats + project_chat_messages.
 */
export async function chatsForAi(tx: Tx, tenantId: string, projectId: string, budget = 10000): Promise<string> {
  const chats = await tx.query<{ id: string; title: string }>(
    `select id, title from project_chats where tenant_id = $1 and project_id = $2 order by last_message_at desc nulls last limit 20`,
    [tenantId, projectId],
  );
  if (!chats.length) return '';
  const parts: string[] = [];
  let left = budget;
  for (const ch of chats) {
    if (left <= 300) break;
    const msgs = await tx.query<{ at: string; sender: string; side: string; body: string }>(
      `select to_char(at, 'YYYY-MM-DD HH24:MI') as at, sender, side, body from project_chat_messages where tenant_id = $1 and chat_id = $2 order by at desc limit 150`,
      [tenantId, ch.id],
    );
    if (!msgs.length) continue;
    const lines = msgs.reverse().map((m) => `${m.at} ${m.sender} (${m.side}): ${m.body}`);
    const block = `### WhatsApp: ${ch.title}\n${lines.join('\n')}`;
    const take = block.slice(0, left - 100);
    parts.push(take);
    left -= take.length;
  }
  return parts.length ? `WhatsApp chats on this project (most recent first; "team" = us, "client" = the customer):\n\n${parts.join('\n\n')}` : '';
}

/**
 * Role permissions editor (admin): a matrix of project roles × fine-grained capabilities. Each role
 * starts from a built-in default; an admin can override it per workspace. These caps decide what a
 * member of that role can do on the board and with the code — e.g. a trainee can file bugs/tasks/
 * sub-tasks but not touch stories, epics or sprints. Managers, the owner and projects-admins always
 * have every capability regardless of this matrix.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { CAP_GROUPS } from '@synapse/shared';
import { get, patch } from '../../lib/api';
import { Modal, useToast } from '../ui';

type Json = Record<string, any>;
type Catalog = { roles: { key: string; label: string; level: string; group: string; builtin: boolean }[]; caps: Record<string, string[]>; overridden: string[] };

export function RolePermissionsButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn sm" onClick={() => setOpen(true)}>Role permissions…</button>
      {open && <RolePermissionsModal onClose={() => setOpen(false)} />}
    </>
  );
}

function RolePermissionsModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['project-roles'], queryFn: () => get<Catalog>('/api/v1/projects/role-catalog') });
  const roles = useMemo(() => q.data?.roles ?? [], [q.data]);
  const [sel, setSel] = useState<string>('');
  const [caps, setCaps] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (!sel && roles.length) setSel(roles.find((r) => r.level === 'member') ?.key ?? roles[0]!.key); }, [roles, sel]);
  useEffect(() => { if (sel && q.data) setCaps(new Set(q.data.caps[sel] ?? [])); }, [sel, q.data]);

  const role = roles.find((r) => r.key === sel);
  const overridden = !!q.data?.overridden.includes(sel);
  const isManager = role?.level === 'manager';
  const toggle = (cap: string) => setCaps((s) => { const n = new Set(s); n.has(cap) ? n.delete(cap) : n.add(cap); return n; });

  const save = async (reset: boolean) => {
    if (!sel) return;
    setBusy(true);
    try {
      await patch(`/api/v1/projects/roles/${encodeURIComponent(sel)}/caps`, { caps: reset ? null : [...caps] });
      toast(reset ? 'Reset to the default' : 'Permissions saved');
      await q.refetch();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <Modal title="Role permissions" onClose={onClose} wide>
      <div className="modal-body stack" style={{ gap: 12 }}>
        <p className="small muted" style={{ margin: 0 }}>
          Pick a role and choose exactly what it can do. Managers, the project owner and admins always have every permission. A member of a role gets these caps on every project.
        </p>
        <label className="field" style={{ maxWidth: 360 }}>
          Role
          <select value={sel} onChange={(e) => setSel(e.target.value)}>
            {roles.map((r) => <option key={r.key} value={r.key}>{r.label} ({r.level}){q.data?.overridden.includes(r.key) ? ' · customised' : ''}</option>)}
          </select>
        </label>

        {isManager ? (
          <p className="notice small">This is a manager-level role — it always has every capability, so there is nothing to restrict here.</p>
        ) : (
          <>
            <div className="stack" style={{ gap: 12 }}>
              {CAP_GROUPS.map((g) => (
                <div key={g.group}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <b className="small">{g.group}</b>
                    <button type="button" className="link-btn small" onClick={() => setCaps((s) => { const n = new Set(s); const all = g.caps.every((c) => n.has(c.cap)); g.caps.forEach((c) => (all ? n.delete(c.cap) : n.add(c.cap))); return n; })}>toggle all</button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 4, marginTop: 4 }}>
                    {g.caps.map((c) => (
                      <label key={c.cap} className="row small" style={{ gap: 6, alignItems: 'center' }}>
                        <input type="checkbox" checked={caps.has(c.cap)} onChange={() => toggle(c.cap)} /> {c.label}
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn primary sm" disabled={busy} onClick={() => save(false)}>Save permissions</button>
              {overridden && <button className="btn ghost sm" disabled={busy} onClick={() => save(true)}>Reset to default</button>}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

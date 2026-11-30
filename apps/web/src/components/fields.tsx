import { allowedChoices, choicesAddable, findChoice, type FieldDef, fieldRequired, fieldVisible, isComputed, type ObjectMeta, type PicklistChoice, type RecordDto, resolveLayout, valueType } from '@synapse/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, get, post } from '../lib/api';
import { assistSignal, useSuggest } from '../lib/assist';
import { date, dateTime, money, number } from '../lib/format';
import { stageLookup, useMeta, usePipelines, useUsers } from '../lib/hooks';
import { type DuplicateMatch, DuplicateWarning } from './RecordData';
import { Modal, ScoreRing, StageChip, useToast } from './ui';

/** A short, friendly label for a suggested field value. */
function suggestChipLabel(f: FieldDef, value: string): string {
  if (f.type === 'picklist' || f.type === 'multipicklist') return f.options?.choices?.find((c) => c.value === value)?.label ?? value;
  if (f.type === 'boolean') return value === 'true' ? 'Yes' : 'No';
  if (f.type === 'lookup' || f.type === 'user' || /^[0-9a-f-]{32,36}$/i.test(value)) return 'Use your usual';
  return value;
}

/** Read-only rendering of any field value by type. */
export function FieldValue({ field, record }: { field: FieldDef; record: RecordDto }) {
  const { data: meta } = useMeta();
  const { data: users } = useUsers();
  const v = record[field.key];
  if (field.key === 'stage_id') return <StageChip stage={stageLookup(meta).get(String(v))} />;
  if (field.key === 'pipeline_id') return <>{meta?.pipelines.find((p) => p.id === v)?.name ?? '—'}</>;
  if (field.key === 'ai_score') return <ScoreRing value={v as number | null} />;
  if (v === null || v === undefined || v === '') return <span className="muted">—</span>;
  switch (valueType(field)) {
    case 'currency':
      return <>{money(v, String(record.currency ?? 'INR'))}</>;
    case 'number':
      return <>{number(v)}</>;
    case 'percent':
      return <>{number(v)}%</>;
    case 'date':
      return <>{date(v)}</>;
    case 'datetime':
      return <>{dateTime(v)}</>;
    case 'boolean':
      return <>{v ? 'Yes' : 'No'}</>;
    case 'user':
      return <>{users?.items.find((u) => u.id === v)?.full_name ?? 'Unknown user'}</>;
    case 'lookup':
      return field.options?.lookupObject ? <LookupLink objectKey={field.options.lookupObject} id={String(v)} /> : <>{String(v)}</>;
    case 'email':
      return <a href={`mailto:${String(v)}`}>{String(v)}</a>;
    case 'phone':
      return <a href={`tel:${String(v).replace(/\s/g, '')}`}>{String(v)}</a>;
    case 'url':
      return (
        <a href={String(v)} target="_blank" rel="noreferrer noopener">
          {String(v).replace(/^https?:\/\//, '')}
        </a>
      );
    case 'picklist':
      return <>{field.options?.choices?.find((c) => c.value === v)?.label ?? String(v)}</>;
    case 'multipicklist':
      return <>{(v as string[]).map((x) => field.options?.choices?.find((c) => c.value === x)?.label ?? x).join(', ')}</>;
    default:
      return <>{String(v)}</>;
  }
}

function LookupLink({ objectKey, id }: { objectKey: string; id: string }) {
  const { data } = useQuery({ queryKey: ['record', objectKey, id], queryFn: () => get<RecordDto>(`/api/v1/records/${objectKey}/${id}`), staleTime: 60_000, retry: false });
  return <Link to={`/o/${objectKey}/${id}`}>{data?.title || 'Open record'}</Link>;
}

/** Editable input for any field type. */
export function FieldInput({ field, value, onChange, objectKey, choices }: { field: FieldDef; value: unknown; onChange: (v: unknown) => void; objectKey: string; choices?: PicklistChoice[] }) {
  const { data: users } = useUsers();
  const opts = choices ?? field.options?.choices ?? [];
  const pipelines = usePipelines(objectKey);
  const id = `f-${field.key}`;
  const str = value === null || value === undefined ? '' : String(value);

  if (field.key === 'stage_id') {
    return (
      <select id={id} value={str} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Default stage</option>
        {pipelines.map((p) => (
          <optgroup key={p.id} label={p.name}>
            {p.stages.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    );
  }
  if (field.key === 'pipeline_id') {
    return (
      <select id={id} value={str} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Default pipeline</option>
        {pipelines.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    );
  }
  switch (field.type) {
    case 'textarea':
      return <textarea id={id} value={str} onChange={(e) => onChange(e.target.value)} />;
    case 'number':
    case 'currency':
    case 'percent':
      return <input id={id} type="number" inputMode="decimal" value={str} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))} />;
    case 'date':
      return <input id={id} type="date" value={str.slice(0, 10)} onChange={(e) => onChange(e.target.value || null)} />;
    case 'datetime':
      return <input id={id} type="datetime-local" value={str ? toLocalInput(str) : ''} onChange={(e) => onChange(e.target.value ? new Date(e.target.value).toISOString() : null)} />;
    case 'boolean':
      return <input id={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />;
    case 'picklist':
      if (!choices && choicesAddable(field)) return <OpenPicklist id={id} field={field} opts={opts} value={str} onChange={onChange} />;
      return (
        <select id={id} value={str} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">{choices && !choices.length ? 'Choose the controlling field first' : '—'}</option>
          {opts.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      );
    case 'multipicklist': {
      const cur = (value as string[]) ?? [];
      const typed = cur.filter((v) => !opts.some((c) => c.value === v));
      return (
        <div className="stack" style={{ gap: 4 }}>
          <select id={id} multiple value={cur} onChange={(e) => onChange([...[...e.target.selectedOptions].map((o) => o.value), ...typed])}>
            {opts.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
          {!choices && choicesAddable(field) && <AddChoice typed={typed} onAdd={(t) => onChange([...cur, t])} onRemove={(t) => onChange(cur.filter((v) => v !== t))} opts={opts} cur={cur} />}
        </div>
      );
    }
    case 'user':
      return (
        <select id={id} value={str} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">—</option>
          {users?.items.map((u) => (
            <option key={u.id} value={u.id}>
              {u.full_name}
            </option>
          ))}
        </select>
      );
    case 'lookup':
      return <LookupPicker id={id} objectKey={field.options?.lookupObject ?? ''} value={str} onChange={onChange} />;
    case 'email':
      return <input id={id} type="email" value={str} onChange={(e) => onChange(e.target.value)} />;
    case 'phone':
      return <input id={id} type="tel" value={str} onChange={(e) => onChange(e.target.value)} />;
    case 'url':
      return <input id={id} type="url" placeholder="https://" value={str} onChange={(e) => onChange(e.target.value)} />;
    default:
      return <input id={id} value={str} onChange={(e) => onChange(e.target.value)} />;
  }
}

const OTHER = '__other__';

/** When an editor that took a new typed choice closes (saved), reload the field lists so the choice shows everywhere. */
function useRefreshMetaOnClose() {
  const qc = useQueryClient();
  const typed = useRef(false);
  useEffect(
    () => () => {
      if (typed.current) setTimeout(() => qc.invalidateQueries({ queryKey: ['meta'] }), 300);
    },
    [qc],
  );
  return () => {
    typed.current = true;
  };
}

/**
 * A picklist people can extend: "Other…" (or the list's own "Other") shows a box to type the value. A
 * typed value is saved as a new choice for everyone and appears in the list from then on.
 */
function OpenPicklist({ id, field, opts, value, onChange }: { id: string; field: FieldDef; opts: PicklistChoice[]; value: string; onChange: (v: unknown) => void }) {
  const known = !value || opts.some((c) => c.value === value);
  const hasOther = opts.some((c) => c.value === 'other');
  const [typing, setTyping] = useState(!known);
  const [text, setText] = useState(known ? '' : value);
  const markTyped = useRefreshMetaOnClose();
  const sel = typing ? (hasOther ? 'other' : OTHER) : value;
  return (
    <div className="stack" style={{ gap: 4 }}>
      <select
        id={id}
        value={sel}
        onChange={(e) => {
          const v = e.target.value;
          if (v === OTHER || v === 'other') {
            setTyping(true);
            onChange(text.trim() ? text : v === 'other' ? 'other' : null);
          } else {
            setTyping(false);
            onChange(v || null);
          }
        }}
      >
        <option value="">—</option>
        {opts.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
        {!hasOther && <option value={OTHER}>Other…</option>}
      </select>
      {typing && (
        <>
          <input
            aria-label={`Other ${field.label.toLowerCase()}`}
            placeholder={`Type the ${field.label.toLowerCase()}`}
            maxLength={80}
            value={text}
            autoFocus
            onChange={(e) => {
              setText(e.target.value);
              markTyped();
              const t = e.target.value.trim();
              const hit = t ? findChoice(opts, t) : undefined;
              onChange(hit ? hit.value : t || (hasOther ? 'other' : null));
            }}
          />
          <span className="muted small">{text.trim() && !findChoice(opts, text) ? `“${text.trim()}” is added to the list when you save` : hasOther ? 'Leave empty to keep it as Other' : ''}</span>
        </>
      )}
    </div>
  );
}

function AddChoice({ typed, opts, cur, onAdd, onRemove }: { typed: string[]; opts: PicklistChoice[]; cur: string[]; onAdd: (t: string) => void; onRemove: (t: string) => void }) {
  const [text, setText] = useState('');
  const markTyped = useRefreshMetaOnClose();
  const add = () => {
    const t = text.trim();
    if (!t) return;
    markTyped();
    const hit = findChoice(opts, t);
    const v = hit ? hit.value : t;
    if (!cur.includes(v)) onAdd(v);
    setText('');
  };
  return (
    <>
      {!!typed.length && (
        <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          {typed.map((t) => (
            <span key={t} className="chip">
              {t}{' '}
              <button type="button" className="btn ghost sm" aria-label={`Remove ${t}`} onClick={() => onRemove(t)} style={{ padding: '0 4px' }}>
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="row" style={{ gap: 4 }}>
        <input
          placeholder="Other… type a value"
          maxLength={80}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          style={{ flex: 1 }}
        />
        <button type="button" className="btn ghost sm" onClick={add} disabled={!text.trim()}>
          Add
        </button>
      </div>
    </>
  );
}

function toLocalInput(iso: string) {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function LookupPicker({ id, objectKey, value, onChange }: { id: string; objectKey: string; value: string; onChange: (v: unknown) => void }) {
  const [q, setQ] = useState('');
  const { data } = useQuery({
    queryKey: ['lookup', objectKey, q],
    queryFn: () => get<{ items: RecordDto[] }>(`/api/v1/records/${objectKey}?limit=20${q ? `&q=${encodeURIComponent(q)}` : ''}`),
    enabled: !!objectKey,
    staleTime: 30_000,
  });
  const { data: current } = useQuery({ queryKey: ['record', objectKey, value], queryFn: () => get<RecordDto>(`/api/v1/records/${objectKey}/${value}`), enabled: !!value, retry: false });
  return (
    <div className="stack" style={{ gap: 4 }}>
      <input placeholder="Type to search…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search records" />
      <select id={id} value={value} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">—</option>
        {current && !data?.items.some((i) => i.id === current.id) && <option value={current.id}>{current.title}</option>}
        {data?.items.map((i) => (
          <option key={i.id} value={i.id}>
            {i.title}
          </option>
        ))}
      </select>
    </div>
  );
}

const WIDE_TYPES = new Set(['textarea', 'multipicklist', 'lookup']);

/** Create form generated from metadata. */
export function RecordFormModal({ object, onClose, onSaved, initial }: { object: ObjectMeta; onClose: () => void; onSaved: (r: RecordDto) => void; initial?: Record<string, unknown> }) {
  const [values, setValues] = useState<Record<string, unknown>>(initial ?? {});
  // learned "usual value" suggestions for this object's fields — conditioned on what's filled so far
  const sugList = useSuggest(object.key, 'fields', values).data?.fields ?? [];
  const sug = new Map(sugList.map((s) => [s.field, s]));
  const byKeyAll = new Map(object.fields.map((f) => [f.key, f]));
  const becauseText = (b: { field: string; value: string }) => {
    const bf = byKeyAll.get(b.field);
    const label = bf?.type === 'picklist' ? (bf.options?.choices?.find((c) => c.value === b.value)?.label ?? b.value) : b.value;
    return `${bf?.label ?? b.field} is ${label}`;
  };
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [dupes, setDupes] = useState<DuplicateMatch[] | null>(null);
  const [autoAssign, setAutoAssign] = useState(false);
  const toast = useToast();
  const hasPipeline = usePipelines(object.key).length > 0;
  const { data: meta } = useMeta();
  const hasRules = !!meta?.automation?.assignment.some((r) => r.objectKey === object.key);
  const byKey = new Map(object.fields.map((f) => [f.key, f]));
  const editable = (f: FieldDef | undefined): f is FieldDef => !!f && !f.readOnly && !isComputed(f) && f.key !== 'pipeline_id' && (hasPipeline || f.key !== 'stage_id') && fieldVisible(f, values);
  const sections = resolveLayout(object)
    .sections.map((s) => ({ ...s, fields: s.fields.map((k) => byKey.get(k)).filter(editable) }))
    .filter((s) => s.fields.length);
  const setValue = (f: FieldDef, v: unknown) =>
    setValues((s) => {
      const next = { ...s, [f.key]: v };
      // clear dependent picklists whose value is no longer allowed
      for (const d of object.fields) {
        if (d.options?.controlling?.field !== f.key || next[d.key] === undefined) continue;
        const ok = new Set(allowedChoices(d, next).map((c) => c.value));
        const cur = next[d.key];
        if (Array.isArray(cur) ? cur.some((x) => !ok.has(String(x))) : cur !== null && cur !== '' && !ok.has(String(cur))) next[d.key] = Array.isArray(cur) ? cur.filter((x) => ok.has(String(x))) : null;
      }
      return next;
    });

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      // values of fields hidden by their "show when" condition are not sent
      const body = Object.fromEntries(Object.entries(values).filter(([k, v]) => v !== '' && v !== undefined && (!byKey.get(k) || fieldVisible(byKey.get(k)!, values))));
      // first press checks for likely duplicates; a second press ("Save anyway") skips the check
      if (dupes === null) {
        const found = await post<{ matches: DuplicateMatch[] }>(`/api/v1/records/${object.key}/check-duplicates`, body).then((x) => x.matches, () => []);
        if (found.length) {
          setDupes(found);
          return;
        }
      }
      if (autoAssign) delete body.owner_id;
      const r = await post<RecordDto>(`/api/v1/records/${object.key}${autoAssign ? '?assign=1' : ''}`, body);
      toast(`${object.label} created`);
      onSaved(r);
    } catch (err) {
      if (err instanceof ApiError && err.details?.length) {
        setErrors(Object.fromEntries(err.details.map((d) => [d.field ?? d.path ?? '', d.message])));
        if (err.details.some((d) => !d.field && !d.path)) setErrors((e) => ({ ...e, '': err.message }));
      } else toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`New ${object.label.toLowerCase()}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => submit()} disabled={busy}>
            {busy ? 'Saving…' : dupes?.length ? 'Save anyway' : `Create ${object.label.toLowerCase()}`}
          </button>
        </>
      }
    >
      <form className="modal-body" onSubmit={submit}>
        {dupes && dupes.length > 0 && <DuplicateWarning objectKey={object.key} matches={dupes} />}
        {errors[''] && <div className="field-error wide">{errors['']}</div>}
        {sections.map((sec) => (
          <fieldset key={sec.id} className={`form-section wide cols-${sec.columns}`}>
            {sections.length > 1 && <legend>{sec.title}</legend>}
            {sec.fields.map((f) => (
              <label key={f.key} className={`field${WIDE_TYPES.has(f.type) || sec.columns === 1 ? ' wide' : ''}`} htmlFor={`f-${f.key}`}>
                <span>
                  {f.label} {fieldRequired(f, values) && <span className="req">*</span>}
                </span>
                <FieldInput
                  field={f}
                  objectKey={object.key}
                  value={values[f.key]}
                  choices={f.options?.controlling ? allowedChoices(f, values) : undefined}
                  onChange={(v) => {
                    setValue(f, v);
                    if (dupes && ['email', 'phone', 'name', 'company', 'domain', 'website', 'first_name', 'last_name'].includes(f.key)) setDupes(null);
                  }}
                />
                {f.helpText && <span className="muted small">{f.helpText}</span>}
                {errors[f.key] && <span className="field-error">{errors[f.key]}</span>}
                {sug.has(f.key) && (values[f.key] === undefined || values[f.key] === '' || values[f.key] === null) && (
                  <button
                    type="button"
                    className="assist-chip"
                    title={sug.get(f.key)!.because ? `Because ${becauseText(sug.get(f.key)!.because!)}, you usually set this (${Math.round(sug.get(f.key)!.confidence * 100)}%)` : `You usually set this (${Math.round(sug.get(f.key)!.confidence * 100)}% of the time)`}
                    onClick={() => {
                      const s = sug.get(f.key)!;
                      setValue(f, f.type === 'boolean' ? s.value === 'true' : f.type === 'number' ? Number(s.value) : s.value);
                      assistSignal({ kind: 'accept', object: object.key, field: f.key, value: s.value });
                    }}
                  >
                    ✨ {suggestChipLabel(f, sug.get(f.key)!.value)}
                  </button>
                )}
              </label>
            ))}
          </fieldset>
        ))}
        {hasRules && (
          <label className="row wide small">
            <input type="checkbox" checked={autoAssign} onChange={(e) => setAutoAssign(e.target.checked)} /> Assign by the workspace's assignment rules (instead of the owner above)
          </label>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

-- The AI-provider health fields (last_error, last_used_at, …) change on every AI call, flooding the
-- activity log with "AI Provider · update · last error" noise. Add these bookkeeping columns to the
-- audit ignore list, so a change to them alone no longer writes an audit row (empty diff is skipped).
create or replace function app.audit_row_change() returns trigger
language plpgsql as $$
declare
  redact constant text[] := array['password_hash', 'secret_ciphertext', 'secret', 'refresh_hash',
                                  'updated_at', 'version', 'updated_by',
                                  'last_error', 'last_used_at', 'last_ok', 'last_ok_at', 'last_latency_ms', 'last_seen_at', 'last_run_at'];
  o jsonb;
  n jsonb;
  diff jsonb := '{}'::jsonb;
  k text;
  act text;
  tid uuid;
  rid uuid;
begin
  if tg_op = 'INSERT' then
    n := to_jsonb(new) - redact; act := 'create'; tid := new.tenant_id; rid := (to_jsonb(new) ->> 'id')::uuid;
    diff := n;
  elsif tg_op = 'UPDATE' then
    o := to_jsonb(old) - redact; n := to_jsonb(new) - redact; tid := new.tenant_id; rid := (to_jsonb(new) ->> 'id')::uuid;
    act := case when (o ->> 'deleted_at') is null and (n ->> 'deleted_at') is not null then 'delete' else 'update' end;
    for k in select jsonb_object_keys(n) loop
      if (o -> k) is distinct from (n -> k) then
        diff := diff || jsonb_build_object(k, jsonb_build_array(o -> k, n -> k));
      end if;
    end loop;
    if diff = '{}'::jsonb then
      return new;
    end if;
  else
    o := to_jsonb(old) - redact; act := 'delete'; tid := old.tenant_id; rid := (to_jsonb(old) ->> 'id')::uuid;
    diff := o;
  end if;

  insert into audit_logs (tenant_id, action, object_key, record_id, changes)
  values (tid, act, coalesce(tg_argv[0], (coalesce(n, o) ->> 'object_key'), tg_table_name), rid, diff);

  return coalesce(new, old);
end;
$$;

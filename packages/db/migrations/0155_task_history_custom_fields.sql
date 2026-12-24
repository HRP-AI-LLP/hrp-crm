-- Record custom (user-defined) field changes in work-item history too. The existing trigger logged
-- only the standard columns; here we also diff the `custom` jsonb and log one row per changed key,
-- labelled custom:<key> (resolved to the field's label in the UI).
create or replace function app.project_task_history() returns trigger language plpgsql as $$
declare
  actor uuid := app.current_user_id();
  f text;
  o text;
  n text;
begin
  if tg_op = 'INSERT' then
    insert into project_task_history (tenant_id, project_id, task_id, actor_id, field, new_value) values (new.tenant_id, new.project_id, new.id, actor, 'created', new.status);
    return null;
  end if;
  foreach f in array array['status', 'state', 'name', 'priority', 'assignees', 'work_type', 'story_points', 'sprint_id', 'release_id', 'epic_id', 'parent_id', 'due_date',
                           'component_ids', 'severity', 'resolution', 'remaining_hours', 'estimate_hours', 'tags', 'description'] loop
    execute format('select ($1).%1$I::text, ($2).%1$I::text', f) into o, n using old, new;
    if o is distinct from n then
      insert into project_task_history (tenant_id, project_id, task_id, actor_id, field, old_value, new_value)
      values (new.tenant_id, new.project_id, new.id, actor, f, case when f = 'description' then left(o, 400) else o end, case when f = 'description' then left(n, 400) else n end);
    end if;
  end loop;
  -- custom (user-defined) fields: one row per changed key, labelled custom:<key>
  if old.custom is distinct from new.custom then
    for f in select k from (select jsonb_object_keys(old.custom) as k union select jsonb_object_keys(new.custom) as k) s loop
      if (old.custom -> f) is distinct from (new.custom -> f) then
        insert into project_task_history (tenant_id, project_id, task_id, actor_id, field, old_value, new_value)
        values (new.tenant_id, new.project_id, new.id, actor, 'custom:' || f,
                left(case when jsonb_typeof(old.custom -> f) = 'string' then old.custom ->> f else (old.custom -> f)::text end, 400),
                left(case when jsonb_typeof(new.custom -> f) = 'string' then new.custom ->> f else (new.custom -> f)::text end, 400));
      end if;
    end loop;
  end if;
  return null;
end;
$$;

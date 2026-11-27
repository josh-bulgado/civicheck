create table public.request_visit_slots (
  request_id uuid primary key references public.requests(id) on delete cascade,
  department_id text not null references public.departments(id),
  stage text not null check (stage in ('processing', 'ready_for_release')),
  visit_at timestamptz not null,
  unique (department_id, visit_at)
);

alter table public.request_visit_slots enable row level security;
revoke all on public.request_visit_slots from public, anon, authenticated;
grant select on public.request_visit_slots to authenticated;
create policy "Applicants can read their own visit slot"
  on public.request_visit_slots for select to authenticated
  using (exists (
    select 1 from public.requests r
    where r.id = request_id and r.applicant_id = (select auth.uid())
  ));

create schema if not exists private;

create function private.sync_request_visit_slot(r public.requests)
returns void language plpgsql set search_path = '' as $$
declare
  department text;
  business_day date := (statement_timestamp() at time zone 'Asia/Manila')::date;
  deadline date;
  slot timestamp;
begin
  if r.applicant_id is not null
    and coalesce(r.form_data->>'intake_channel', '') <> 'walk_in'
    and r.request_type <> 'EMAIL_INQUIRY'
    and not exists (
      select 1 from public.application_logs l
      where l.request_id = r.id and l.action_status = 'walk_in_accepted'
    )
    and (
      (r.status = 'processing' and r.psa_endorsed_on is null
        and not public.has_current_original_document_check(r.id))
      or (r.status = 'ready_for_release'
        and (r.payment_status = 'verified' or r.fees_due > 0)
        and (r.request_type in ('BIRTH_DELAYED', 'MARRIAGE_DELAYED', 'DEATH_DELAYED', 'MARRIAGE_LICENSE')
          or r.request_type ~ '^(DCOLB-|RA9048|RA10172)'))
    ) then
    select s.department_id into department from public.services_registry s
    where s.service_code = r.request_type and not coalesce(s.allows_messages, false);
  end if;

  delete from public.request_visit_slots v where v.request_id = r.id
    and (v.stage is distinct from r.status or v.department_id is distinct from department);
  if department is null or exists (
    select 1 from public.request_visit_slots v where v.request_id = r.id
  ) then return; end if;

  if r.status = 'processing' then
    deadline := public.registration_deadline(r.request_type, r.form_data);
  end if;

  loop
    business_day := business_day + 1;
    if deadline is not null and business_day > deadline then return; end if;
    if extract(isodow from business_day) > 5 then continue; end if;

    for slot in
      select candidate from generate_series(
        business_day + time '09:00', business_day + time '15:45', interval '15 minutes'
      ) as candidate
      where candidate::time < time '12:00' or candidate::time >= time '13:00'
      order by candidate
    loop
      insert into public.request_visit_slots (request_id, department_id, stage, visit_at)
      values (r.id, department, r.status, slot at time zone 'Asia/Manila')
      on conflict (department_id, visit_at) do nothing;
      if found then return; end if;
    end loop;
  end loop;
end;
$$;
revoke all on function private.sync_request_visit_slot(public.requests) from public, anon, authenticated;

create function private.sync_visit_after_request_update()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform private.sync_request_visit_slot(new);
  return null;
end;
$$;
revoke all on function private.sync_visit_after_request_update() from public, anon, authenticated;

create trigger sync_visit_after_request_update
after update on public.requests for each row
when (old.status is distinct from new.status
  or old.request_type is distinct from new.request_type
  or old.payment_status is distinct from new.payment_status
  or old.fees_due is distinct from new.fees_due
  or old.psa_endorsed_on is distinct from new.psa_endorsed_on)
execute function private.sync_visit_after_request_update();

create function private.clear_checked_validation_visit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.request_visit_slots
  where request_id = new.request_id and stage = 'processing';
  return null;
end;
$$;
revoke all on function private.clear_checked_validation_visit() from public, anon, authenticated;

create trigger clear_checked_validation_visit
after insert on public.application_logs for each row
when (new.action_status = 'hard_copies_validated')
execute function private.clear_checked_validation_visit();

-- Replace the old computed suggestions for requests already at a visit stage.
do $$
declare r public.requests;
begin
  for r in select * from public.requests
    where applicant_id is not null and status in ('processing', 'ready_for_release')
    order by updated_at, id
  loop
    perform private.sync_request_visit_slot(r);
  end loop;
end;
$$;

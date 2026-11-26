import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, it } from "vitest";

const db = new PGlite();
const first = "00000000-0000-0000-0000-000000000001";
const second = "00000000-0000-0000-0000-000000000002";
const third = "00000000-0000-0000-0000-000000000003";

beforeAll(async () => {
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql as
      $$ select nullif(current_setting('test.user_id', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    create table departments (id text primary key);
    insert into departments values ('birth'), ('marriage');
    create table services_registry (
      service_code text primary key, department_id text, allows_messages boolean default false
    );
    insert into services_registry values
      ('OTCOLB-MARITAL','birth',false), ('DCOLB-0079-BRAP','birth',false),
      ('MARRIAGE_LICENSE','marriage',false), ('EMAIL_INQUIRY','birth',true);
    create table requests (
      id uuid primary key default gen_random_uuid(), applicant_id uuid, request_type text,
      status text default 'under_validation', form_data jsonb default '{}',
      psa_endorsed_on date, payment_status text default 'unpaid', fees_due numeric default 150,
      updated_at timestamptz default now()
    );
    grant select on requests to authenticated;
    create table application_logs (request_id uuid, action_status text);
    create function public.has_current_original_document_check(id uuid) returns boolean language sql as
      $$ select exists(select from public.application_logs where request_id = id and action_status = 'hard_copies_validated') $$;
    create function public.registration_deadline(code text, answers jsonb) returns date language sql as
      $$ select (answers->>'deadline')::date $$;
    insert into requests (id, applicant_id, request_type, status) values
      ('${first}', '${first}', 'OTCOLB-MARITAL', 'processing'),
      ('${second}', '${second}', 'DCOLB-0079-BRAP', 'under_validation'),
      ('${third}', '${third}', 'MARRIAGE_LICENSE', 'under_validation');
  `);
  await db.exec(readFileSync(new URL(
    "../../../supabase/migrations/20261126112210_department_visit_slots.sql", import.meta.url,
  ), "utf8"));
}, 30_000);

afterAll(() => db.close());

async function visits() {
  const { rows } = await db.query<{ request_id: string; stage: string; local_time: string; day: number }>(`
    select request_id, stage, to_char(visit_at at time zone 'Asia/Manila', 'HH24:MI') as local_time,
      extract(isodow from visit_at at time zone 'Asia/Manila')::int as day
    from request_visit_slots order by request_id
  `);
  return rows;
}

it("shares one calendar between validation and claiming in the same department", async () => {
  await db.exec(`
    update requests set status = 'ready_for_release' where id = '${second}';
    update requests set status = 'processing' where id = '${third}';
  `);
  const rows = await visits();
  expect(rows.map(({ local_time, stage }) => [local_time, stage])).toEqual([
    ["09:00", "processing"], ["09:15", "ready_for_release"], ["09:00", "processing"],
  ]);
  expect(rows.every(({ day }) => day >= 1 && day <= 5)).toBe(true);
  await expect(db.exec(`
    insert into requests (id) values ('00000000-0000-0000-0000-000000000004');
    insert into request_visit_slots
    select '00000000-0000-0000-0000-000000000004', department_id, stage, visit_at
    from request_visit_slots where request_id = '${first}';
  `)).rejects.toThrow(/duplicate key/);
});

it("keeps assignments stable and releases slots when visits are completed or reversed", async () => {
  await db.exec(`
    update requests set status = 'processing', payment_status = 'verified' where id = '${first}';
  `);
  expect((await visits())[0].local_time).toBe("09:00");
  await db.exec(`
    insert into application_logs values ('${first}', 'hard_copies_validated');
    update requests set status = 'under_validation' where id = '${third}';
  `);
  expect((await visits()).map(({ request_id }) => request_id)).toEqual([second]);
});

it("skips walk-ins, inquiries, non-posting pickups and dates past a deadline", async () => {
  await db.exec(`
    insert into requests (applicant_id, request_type, form_data) values
      ('${first}', 'OTCOLB-MARITAL', '{"intake_channel":"walk_in"}'),
      (null, 'OTCOLB-MARITAL', '{}'),
      ('${first}', 'EMAIL_INQUIRY', '{}'),
      ('${first}', 'OTCOLB-MARITAL', jsonb_build_object('deadline', (now() at time zone 'Asia/Manila')::date));
    update requests set status = 'processing' where id not in ('${first}', '${second}', '${third}');
    update requests set status = 'ready_for_release' where id = '${first}';
  `);
  expect((await visits()).map(({ request_id }) => request_id)).toEqual([second]);
});

it("lets applicants read only their own slot and prevents direct writes", async () => {
  await db.exec("begin; set local role authenticated;");
  try {
    await db.query("select set_config('test.user_id', $1, true)", [first]);
    expect(await visits()).toEqual([]);
    await db.query("select set_config('test.user_id', $1, true)", [second]);
    expect((await visits()).map(({ request_id }) => request_id)).toEqual([second]);
    await expect(db.exec("delete from request_visit_slots")).rejects.toThrow(/permission denied/);
  } finally {
    await db.exec("rollback");
  }
});

it("rolls over to the next weekday when a department fills its 24 daily slots", async () => {
  await db.exec(`
    insert into requests (applicant_id, request_type)
    select '${third}', 'MARRIAGE_LICENSE' from generate_series(1, 25);
    update requests set status = 'processing'
    where request_type = 'MARRIAGE_LICENSE' and id <> '${third}';
  `);
  const { rows } = await db.query<{ count: number; first: string; last: string }>(`
    select count(*)::int as count,
      to_char(min(visit_at) at time zone 'Asia/Manila', 'HH24:MI') as first,
      to_char(max(visit_at) at time zone 'Asia/Manila', 'HH24:MI') as last
    from request_visit_slots where department_id = 'marriage'
    group by (visit_at at time zone 'Asia/Manila')::date
    order by min(visit_at)
  `);
  expect(rows).toEqual([
    { count: 24, first: "09:00", last: "15:45" },
    { count: 1, first: "09:00", last: "09:00" },
  ]);
});

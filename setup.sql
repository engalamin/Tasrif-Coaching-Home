-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run
create table if not exists public.docs (
  col text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
create index if not exists docs_student_idx on public.docs (col, (data->>'studentId'));
create index if not exists docs_batch_idx on public.docs (col, (data->>'batchId'));
create index if not exists docs_exam_idx on public.docs (col, (data->>'examId'));
create index if not exists docs_hw_idx on public.docs (col, (data->>'hwId'));

-- Privacy: nobody can read/write with the public (anon) key. Only the server (service key) can.
alter table public.docs enable row level security;
revoke all on public.docs from anon, authenticated;

create table if not exists public.counters (k text primary key, n bigint not null default 0);
alter table public.counters enable row level security;
revoke all on public.counters from anon, authenticated;

create or replace function public.next_counter(k text) returns bigint
language plpgsql security definer set search_path = public as $$
declare v bigint;
begin
  insert into public.counters(k, n) values (k, 1)
  on conflict (k) do update set n = public.counters.n + 1
  returning n into v;
  return v;
end $$;

create or replace function public.set_counter(k text, n bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.counters(k, n) values (k, n)
  on conflict (k) do update set n = greatest(public.counters.n, excluded.n);
end $$;

revoke all on function public.next_counter(text) from public, anon, authenticated;
revoke all on function public.set_counter(text, bigint) from public, anon, authenticated;
grant execute on function public.next_counter(text) to service_role;
grant execute on function public.set_counter(text, bigint) to service_role;

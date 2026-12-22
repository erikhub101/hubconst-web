-- HubConst on Supabase: companies, members with access levels, app documents, file storage.
-- Run once in Supabase: SQL Editor > New query > paste > Run. Safe to run again.

create extension if not exists pgcrypto;

-- Companies (each paying customer is one company)
create table if not exists public.orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

-- People in a company. Roles: owner > admin > team > viewer
create table if not exists public.members (
  org uuid not null references public.orgs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner','admin','team','viewer')),
  name text,
  email text,
  created_at timestamptz not null default now(),
  primary key (org, user_id)
);

-- Pending invitations, matched by email when the person signs up or signs in
create table if not exists public.invites (
  org uuid not null references public.orgs(id) on delete cascade,
  email text not null,
  role text not null check (role in ('admin','team','viewer')),
  invited_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (org, email)
);

-- Every saved record of the app (projects, items, cost, setup, bidders, ...)
create table if not exists public.docs (
  org uuid not null references public.orgs(id) on delete cascade,
  coll text not null,
  id text not null,
  data jsonb not null,
  p text generated always as (data->>'p') stored,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (org, coll, id)
);
create index if not exists docs_org_coll_p on public.docs (org, coll, p);
alter table public.docs replica identity full;

-- Who can read / write each kind of record (1 viewer, 2 team, 3 admin, 4 owner)
create table if not exists public.coll_rules (
  coll text primary key,
  read_lvl int not null,
  write_lvl int not null
);
insert into public.coll_rules (coll, read_lvl, write_lvl) values
  ('cost',3,3), ('bidamt',3,3), ('bidders',2,2), ('setup',1,3), ('projects',1,3),
  ('forecast',1,3), ('sitemap',1,3), ('plan',1,4), ('items',1,2)
on conflict (coll) do update set read_lvl = excluded.read_lvl, write_lvl = excluded.write_lvl;

-- Helpers
create or replace function public.role_lvl(r text) returns int language sql immutable as $$
  select case r when 'owner' then 4 when 'admin' then 3 when 'team' then 2 when 'viewer' then 1 else 0 end
$$;

create or replace function public.my_level(o uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce((select public.role_lvl(role) from public.members where org = o and user_id = auth.uid()), 0)
$$;

create or replace function public.coll_read(c text) returns int
language sql stable security definer set search_path = public as $$
  select coalesce((select read_lvl from public.coll_rules where coll = split_part(c,'/',1)), 1)
$$;

create or replace function public.coll_write(c text) returns int
language sql stable security definer set search_path = public as $$
  select coalesce((select write_lvl from public.coll_rules where coll = split_part(c,'/',1)), 2)
$$;

create or replace function public.jsonb_deep_merge(a jsonb, b jsonb) returns jsonb
language sql immutable as $$
  select case
    when jsonb_typeof(a) = 'object' and jsonb_typeof(b) = 'object' then (
      select coalesce(jsonb_object_agg(k,
        case when a ? k and b ? k then public.jsonb_deep_merge(a->k, b->k)
             when b ? k then b->k else a->k end), '{}'::jsonb)
      from (select jsonb_object_keys(a) k union select jsonb_object_keys(b)) keys)
    else b end
$$;

-- Row level security
alter table public.orgs enable row level security;
alter table public.members enable row level security;
alter table public.invites enable row level security;
alter table public.docs enable row level security;
alter table public.coll_rules enable row level security;

drop policy if exists orgs_read on public.orgs;
create policy orgs_read on public.orgs for select using (public.my_level(id) >= 1);

drop policy if exists members_read on public.members;
create policy members_read on public.members for select using (public.my_level(org) >= 1);

drop policy if exists invites_read on public.invites;
create policy invites_read on public.invites for select using (public.my_level(org) >= 3);

drop policy if exists rules_read on public.coll_rules;
create policy rules_read on public.coll_rules for select using (true);

drop policy if exists docs_read on public.docs;
create policy docs_read on public.docs for select using (public.my_level(org) >= public.coll_read(coll));
drop policy if exists docs_insert on public.docs;
create policy docs_insert on public.docs for insert with check (public.my_level(org) >= public.coll_write(coll));
drop policy if exists docs_update on public.docs;
create policy docs_update on public.docs for update
  using (public.my_level(org) >= public.coll_write(coll))
  with check (public.my_level(org) >= public.coll_write(coll));
drop policy if exists docs_delete on public.docs;
create policy docs_delete on public.docs for delete using (public.my_level(org) >= public.coll_write(coll));

-- Partial update (deep merge), runs with the caller's rights so the policies above apply
create or replace function public.doc_merge(o uuid, c text, i text, patch jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare out jsonb;
begin
  insert into public.docs (org, coll, id, data, updated_by) values (o, c, i, patch, auth.uid())
  on conflict (org, coll, id) do update
    set data = public.jsonb_deep_merge(public.docs.data, excluded.data), updated_at = now(), updated_by = auth.uid()
  returning data into out;
  return out;
end $$;

-- Start a company; the caller becomes its owner
create or replace function public.create_org(org_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare o uuid; u record;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select email, coalesce(raw_user_meta_data->>'name', split_part(email,'@',1)) as name into u from auth.users where id = auth.uid();
  insert into public.orgs (name) values (org_name) returning id into o;
  insert into public.members (org, user_id, role, name, email) values (o, auth.uid(), 'owner', u.name, u.email);
  return o;
end $$;

-- Join every company that invited the caller's email
create or replace function public.accept_invites() returns int
language plpgsql security definer set search_path = public as $$
declare u record; n int;
begin
  select email, coalesce(raw_user_meta_data->>'name', split_part(email,'@',1)) as name into u from auth.users where id = auth.uid();
  if u.email is null then return 0; end if;
  insert into public.members (org, user_id, role, name, email)
    select org, auth.uid(), role, u.name, u.email from public.invites where lower(email) = lower(u.email)
  on conflict (org, user_id) do nothing;
  get diagnostics n = row_count;
  delete from public.invites where lower(email) = lower(u.email);
  return n;
end $$;

create or replace function public.invite_member(o uuid, em text, r text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.my_level(o) < 3 then raise exception 'Only admins can invite people'; end if;
  if r not in ('admin','team','viewer') then raise exception 'Unknown access level'; end if;
  insert into public.invites (org, email, role, invited_by) values (o, lower(trim(em)), r, auth.uid())
  on conflict (org, email) do update set role = excluded.role;
end $$;

create or replace function public.cancel_invite(o uuid, em text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.my_level(o) < 3 then raise exception 'Only admins can do that'; end if;
  delete from public.invites where org = o and email = lower(trim(em));
end $$;

create or replace function public.set_member_role(o uuid, uid uuid, r text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.my_level(o) < 3 then raise exception 'Only admins can change access'; end if;
  if r not in ('admin','team','viewer') then raise exception 'Unknown access level'; end if;
  if exists (select 1 from public.members where org = o and user_id = uid and role = 'owner') then raise exception 'The owner keeps full access'; end if;
  update public.members set role = r where org = o and user_id = uid;
end $$;

create or replace function public.remove_member(o uuid, uid uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.my_level(o) < 3 then raise exception 'Only admins can remove people'; end if;
  if exists (select 1 from public.members where org = o and user_id = uid and role = 'owner') then raise exception 'The owner cannot be removed'; end if;
  delete from public.members where org = o and user_id = uid;
end $$;

create or replace function public.set_my_name(o uuid, nm text) returns void
language sql security definer set search_path = public as $$
  update public.members set name = nm where org = o and user_id = auth.uid()
$$;

-- Live updates
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- Files (drawings, photos, logos): private bucket, one folder per company
insert into storage.buckets (id, name, public) values ('assets', 'assets', false)
on conflict (id) do nothing;

drop policy if exists assets_read on storage.objects;
create policy assets_read on storage.objects for select
  using (bucket_id = 'assets' and public.my_level(((storage.foldername(name))[1])::uuid) >= 1);
drop policy if exists assets_write on storage.objects;
create policy assets_write on storage.objects for insert
  with check (bucket_id = 'assets' and public.my_level(((storage.foldername(name))[1])::uuid) >= 2);

-- Let signed-in people reach the tables and functions (row level security above still decides what they see)
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.docs to authenticated;
grant select on public.orgs, public.members, public.invites, public.coll_rules to authenticated;
grant execute on function public.doc_merge(uuid,text,text,jsonb), public.create_org(text), public.accept_invites(),
  public.invite_member(uuid,text,text), public.cancel_invite(uuid,text), public.set_member_role(uuid,uuid,text),
  public.remove_member(uuid,uuid), public.set_my_name(uuid,text), public.my_level(uuid), public.coll_read(text),
  public.coll_write(text), public.role_lvl(text), public.jsonb_deep_merge(jsonb,jsonb) to authenticated;
revoke execute on function public.doc_merge(uuid,text,text,jsonb), public.create_org(text), public.accept_invites(),
  public.invite_member(uuid,text,text), public.cancel_invite(uuid,text), public.set_member_role(uuid,uuid,text),
  public.remove_member(uuid,uuid), public.set_my_name(uuid,text) from anon, public;

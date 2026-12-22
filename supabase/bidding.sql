-- HubConst bidder links: invited bidders open one bid package's documents from a private link
-- (no account needed) and answer Interested / Not interested.
-- Run once in Supabase: SQL Editor > New query > paste > Run. Safe to run again.
-- A package is shared when its record in docs (coll 'items', m 'bid') has a "share" token.

-- Public details of one shared bid package. Never returns bidders, amounts or internal notes.
create or replace function public.bid_public(t text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare d record; pj jsonb; co jsonb;
begin
  if t is null or length(t) < 20 then return null; end if;
  select org, id, data into d from public.docs
   where coll = 'items' and data->>'m' = 'bid' and data->>'share' = t limit 1;
  if not found then return null; end if;
  select data into pj from public.docs where org = d.org and coll = 'projects' and id = d.data->>'p';
  select data into co from public.docs where org = d.org and coll = 'setup' and id = 'company';
  return jsonb_build_object(
    'org', d.org, 'id', d.id, 'status', d.data->'status',
    'f', coalesce((select jsonb_object_agg(key, value) from jsonb_each(coalesce(d.data->'f', '{}'::jsonb))
                   where key in ('title','trade','due','dueTime','submitTo','prebid','prebidTime','prebidLoc','rfiBy','scope')), '{}'::jsonb),
    'att', coalesce((select jsonb_agg(jsonb_build_object('id', a->>'id', 'name', a->>'name', 'kind', a->>'kind', 'type', a->>'type', 'size', a->'size'))
                     from jsonb_array_elements(case when jsonb_typeof(d.data->'att') = 'array' then d.data->'att' else '[]'::jsonb end) a), '[]'::jsonb),
    'ad', coalesce((select jsonb_agg(jsonb_build_object('no', x->>'no', 'date', x->>'date', 'desc', x->>'desc'))
                    from jsonb_array_elements(case when jsonb_typeof(d.data->'ad') = 'array' then d.data->'ad' else '[]'::jsonb end) x), '[]'::jsonb),
    'project', jsonb_build_object('name', pj->>'name', 'num', pj->>'num', 'addr', pj->>'addr'),
    'company', jsonb_build_object('name', co->>'name', 'email', co->>'email', 'phone', co->>'phone', 'web', co->>'web', 'addr', co->>'addr'));
end $$;

-- A bidder's answer. Matches the bidder by email; adds them to the package's bidder list if new.
create or replace function public.bid_respond(t text, co text, contact text, email text, interest text, note text default '') returns text
language plpgsql security definer set search_path = public as $$
declare d record; cur jsonb; arr jsonb; i int; hit int := -1; st text; em text := lower(trim(coalesce(email, '')));
begin
  if interest not in ('interested', 'not interested') then raise exception 'Choose Interested or Not interested'; end if;
  if em !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then raise exception 'Enter a valid email address'; end if;
  if length(coalesce(co, '')) > 200 or length(coalesce(contact, '')) > 200 or length(em) > 200 or length(coalesce(note, '')) > 2000 then
    raise exception 'That entry is too long'; end if;
  select org, id, data into d from public.docs
   where coll = 'items' and data->>'m' = 'bid' and data->>'share' = t limit 1;
  if not found then raise exception 'This bid link is no longer active'; end if;
  st := case when interest = 'interested' then 'Interested' else 'Not interested' end;
  select data into cur from public.docs where org = d.org and coll = 'bidders' and id = d.id for update;
  arr := case when jsonb_typeof(cur->'bd') = 'array' then cur->'bd' else '[]'::jsonb end;
  for i in 0 .. jsonb_array_length(arr) - 1 loop
    if lower(trim(coalesce(arr->i->>'email', ''))) = em then hit := i; exit; end if;
  end loop;
  if hit >= 0 then
    arr := jsonb_set(arr, array[hit::text], (arr->hit) || jsonb_strip_nulls(jsonb_build_object(
      'st', st, 'resp', now(), 'note', nullif(trim(coalesce(note, '')), ''),
      'co', case when coalesce(arr->hit->>'co', '') = '' then nullif(trim(coalesce(co, '')), '') end,
      'contact', case when coalesce(arr->hit->>'contact', '') = '' then nullif(trim(coalesce(contact, '')), '') end)));
  else
    arr := arr || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'co', nullif(trim(coalesce(co, '')), ''), 'contact', nullif(trim(coalesce(contact, '')), ''), 'email', em, 'st', st,
      'resp', now(), 'note', nullif(trim(coalesce(note, '')), ''), 'via', 'link')));
  end if;
  insert into public.docs (org, coll, id, data)
    values (d.org, 'bidders', d.id, jsonb_build_object('p', d.data->>'p', 'bd', arr, 'u', (extract(epoch from now()) * 1000)::bigint))
  on conflict (org, coll, id) do update
    set data = public.docs.data || jsonb_build_object('bd', arr, 'u', (extract(epoch from now()) * 1000)::bigint), updated_at = now();
  return st;
end $$;

-- Files of a shared package can be downloaded through the link (only those files).
create or replace function public.bid_file_ok(obj text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.docs d
    where d.coll = 'items' and d.data->>'m' = 'bid' and coalesce(d.data->>'share', '') <> ''
      and d.org::text = split_part(obj, '/', 1)
      and d.data->'att' @> jsonb_build_array(jsonb_build_object('id', split_part(obj, '/', 2))))
$$;

drop policy if exists assets_bid_read on storage.objects;
create policy assets_bid_read on storage.objects for select to anon, authenticated
  using (bucket_id = 'assets' and public.bid_file_ok(name));

revoke execute on function public.bid_public(text), public.bid_respond(text,text,text,text,text,text), public.bid_file_ok(text) from public;
grant execute on function public.bid_public(text), public.bid_respond(text,text,text,text,text,text), public.bid_file_ok(text) to anon, authenticated;

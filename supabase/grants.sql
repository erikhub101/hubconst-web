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

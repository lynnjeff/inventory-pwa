-- Admin-arranged inventory order: named sections + a persisted position per item.
-- Additive only. Quantity changes never affect order (nothing here reads quantity after the one-time backfill).
-- Only owners/admins can create/rename/delete/reorder sections or move items; members and anon cannot,
-- not even via the API: no client write grants on item_sections, no client UPDATE/INSERT grant on
-- items.section_id / items.sort_order, and the items guard rejects direct changes to them.

-- ---------------------------------------------------------------- sections
create table if not exists public.item_sections (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (length(trim(name)) > 0 and length(name) <= 60),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null default auth.uid(),
  unique (org_id, id)
);
create index if not exists item_sections_org_order_idx on public.item_sections (org_id, sort_order);
create index if not exists item_sections_created_by_idx on public.item_sections (created_by);

alter table public.item_sections enable row level security;
alter table public.item_sections force row level security;
revoke all on public.item_sections from public, anon, authenticated;
grant select on public.item_sections to authenticated;          -- writes only via the RPCs below
drop policy if exists sections_select on public.item_sections;
create policy sections_select on public.item_sections for select to authenticated
  using ((select private.is_org_member(org_id)));

-- ---------------------------------------------------------------- items: section + position
-- sort_order is added and backfilled together, once: a re-run never recomputes positions.
do $$ begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'items' and column_name = 'sort_order') then
    alter table public.items add column sort_order integer not null default 0;
    alter table public.items disable trigger items_touch;   -- keep updated_at / updated_by as they were
    -- One-time backfill: freeze today's on-screen order (needs-ordering first, then name, as the
    -- current client sorts), so the first load after this looks the same. Never recomputed afterwards.
    update public.items i set sort_order = o.pos
    from (
      select id, (row_number() over (partition by org_id
               order by (target_quantity - quantity > 0) desc, name, id) - 1)::int as pos
      from public.items
    ) o
    where i.id = o.id;
    alter table public.items enable trigger items_touch;
  end if;
end $$;
alter table public.items add column if not exists section_id uuid;
-- Composite FK keeps an item's section inside the item's own org; deleting a section only clears section_id.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'items_section_fk') then
    alter table public.items add constraint items_section_fk foreign key (org_id, section_id)
      references public.item_sections (org_id, id) on delete set null (section_id);
  end if;
end $$;
create index if not exists items_org_section_order_idx on public.items (org_id, section_id, sort_order);


-- Client INSERT limited to the columns the app sends (section_id / sort_order excluded, as are
-- server-owned created_at / updated_at / updated_by). Existing table-level grant is replaced.
revoke insert on public.items from authenticated;
grant insert (id, org_id, barcode, part_number, brand, name, quantity, target_quantity, location, notes)
  on public.items to authenticated;
-- UPDATE stays exactly as before (no section_id / sort_order / quantity / org_id):
revoke update on public.items from authenticated;
grant update (barcode, part_number, brand, name, target_quantity, location, notes) on public.items to authenticated;

-- New items from clients go to the end of the unsectioned group.
create or replace function private.items_place_new() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user in ('authenticated', 'anon') then
    new.section_id := null;
    select coalesce(max(sort_order) + 1, 0) into new.sort_order
      from public.items where org_id = new.org_id and section_id is null;
  end if;
  return new;
end $$;
revoke all on function private.items_place_new() from public, anon, authenticated;
drop trigger if exists items_place_new on public.items;
create trigger items_place_new before insert on public.items
  for each row execute function private.items_place_new();

-- Items guard: same as live, plus position/section are RPC-only (defense in depth behind the grants).
create or replace function private.items_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.org_id is distinct from old.org_id then
    raise exception 'org_id cannot be changed' using errcode = '42501';
  end if;
  if new.quantity is distinct from old.quantity and current_user in ('authenticated', 'anon') then
    raise exception 'quantity can only be changed through adjust_quantity' using errcode = '42501';
  end if;
  if (new.section_id is distinct from old.section_id or new.sort_order is distinct from old.sort_order)
     and current_user in ('authenticated', 'anon') then
    raise exception 'item order can only be changed by an owner or admin' using errcode = '42501';
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------- RPCs (owner/admin only)
create or replace function private.require_org_admin(p_org uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_org is null or not private.has_org_role(p_org, array['owner','admin']::public.org_role[]) then
    raise exception 'only an owner or admin can organize the list' using errcode = '42501';
  end if;
end $$;
revoke all on function private.require_org_admin(uuid) from public, anon, authenticated;

-- Renumber one group (a section, or unsectioned when p_section is null) to 0..n-1 in its current order.
create or replace function private.renumber_items(p_org uuid, p_section uuid) returns void
language sql security definer set search_path = '' as $$
  update public.items i set sort_order = o.pos
  from (select id, (row_number() over (order by sort_order, name, id) - 1)::int as pos
        from public.items where org_id = p_org and section_id is not distinct from p_section) o
  where i.id = o.id and i.sort_order <> o.pos;
$$;
revoke all on function private.renumber_items(uuid, uuid) from public, anon, authenticated;

create or replace function private.renumber_sections(p_org uuid) returns void
language sql security definer set search_path = '' as $$
  update public.item_sections s set sort_order = o.pos
  from (select id, (row_number() over (order by sort_order, name, id) - 1)::int as pos
        from public.item_sections where org_id = p_org) o
  where s.id = o.id and s.sort_order <> o.pos;
$$;
revoke all on function private.renumber_sections(uuid) from public, anon, authenticated;

create or replace function public.create_item_section(p_org_id uuid, p_name text) returns public.item_sections
language plpgsql security definer set search_path = '' as $$
declare v public.item_sections;
begin
  perform private.require_org_admin(p_org_id);
  if (select count(*) from public.item_sections where org_id = p_org_id) >= 100 then
    raise exception 'section limit reached (100)' using errcode = '54000';
  end if;
  perform 1 from public.organizations where id = p_org_id for update;   -- serialize appends per org
  insert into public.item_sections (org_id, name, sort_order, created_by)
    values (p_org_id, trim(p_name),
            (select coalesce(max(sort_order) + 1, 0) from public.item_sections where org_id = p_org_id),
            (select auth.uid()))
    returning * into v;
  return v;
end $$;

create or replace function public.rename_item_section(p_section_id uuid, p_name text) returns public.item_sections
language plpgsql security definer set search_path = '' as $$
declare v public.item_sections;
begin
  select * into v from public.item_sections where id = p_section_id;
  if not found or not private.is_org_member(v.org_id) then
    raise exception 'section not found' using errcode = 'P0002';
  end if;
  perform private.require_org_admin(v.org_id);
  update public.item_sections set name = trim(p_name) where id = p_section_id returning * into v;
  return v;
end $$;

-- Delete a section; its items move, in order, to the end of the unsectioned group. No item is deleted.
create or replace function public.delete_item_section(p_section_id uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare v public.item_sections; v_base int; v_n int;
begin
  select * into v from public.item_sections where id = p_section_id;
  if not found or not private.is_org_member(v.org_id) then
    raise exception 'section not found' using errcode = 'P0002';
  end if;
  perform private.require_org_admin(v.org_id);
  perform 1 from public.organizations where id = v.org_id for update;
  select coalesce(max(sort_order) + 1, 0) into v_base from public.items where org_id = v.org_id and section_id is null;
  update public.items i set section_id = null, sort_order = v_base + o.pos
  from (select id, (row_number() over (order by sort_order, name, id) - 1)::int as pos
        from public.items where org_id = v.org_id and section_id = p_section_id) o
  where i.id = o.id;
  get diagnostics v_n = row_count;
  delete from public.item_sections where id = p_section_id;
  perform private.renumber_sections(v.org_id);
  return v_n;
end $$;

-- Move a section one step up (-1) or down (+1).
create or replace function public.move_item_section(p_section_id uuid, p_direction integer) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.item_sections; v_other public.item_sections;
begin
  if p_direction not in (-1, 1) then raise exception 'direction must be -1 or 1' using errcode = '22023'; end if;
  select * into v from public.item_sections where id = p_section_id;
  if not found or not private.is_org_member(v.org_id) then
    raise exception 'section not found' using errcode = 'P0002';
  end if;
  perform private.require_org_admin(v.org_id);
  perform 1 from public.organizations where id = v.org_id for update;
  perform private.renumber_sections(v.org_id);
  select * into v from public.item_sections where id = p_section_id;
  select * into v_other from public.item_sections where org_id = v.org_id and sort_order = v.sort_order + p_direction;
  if not found then return; end if;                         -- already first/last
  update public.item_sections set sort_order = v.sort_order where id = v_other.id;
  update public.item_sections set sort_order = v_other.sort_order where id = v.id;
end $$;

-- Move an item one step up (-1) or down (+1) within its group.
create or replace function public.move_item(p_item_id uuid, p_direction integer) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.items; v_other uuid; v_other_pos int;
begin
  if p_direction not in (-1, 1) then raise exception 'direction must be -1 or 1' using errcode = '22023'; end if;
  select * into v from public.items where id = p_item_id;
  if not found or not private.is_org_member(v.org_id) then
    raise exception 'item not found' using errcode = 'P0002';
  end if;
  perform private.require_org_admin(v.org_id);
  perform 1 from public.organizations where id = v.org_id for update;
  perform private.renumber_items(v.org_id, v.section_id);
  select * into v from public.items where id = p_item_id;
  select id, sort_order into v_other, v_other_pos from public.items
    where org_id = v.org_id and section_id is not distinct from v.section_id and sort_order = v.sort_order + p_direction;
  if v_other is null then return; end if;
  update public.items set sort_order = v.sort_order where id = v_other;
  update public.items set sort_order = v_other_pos where id = v.id;
end $$;

-- Put an item at the end of a section (p_section_id null = unsectioned). Same org only.
create or replace function public.set_item_section(p_item_id uuid, p_section_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.items; v_old uuid;
begin
  select * into v from public.items where id = p_item_id;
  if not found or not private.is_org_member(v.org_id) then
    raise exception 'item not found' using errcode = 'P0002';
  end if;
  perform private.require_org_admin(v.org_id);
  if p_section_id is not null and not exists (
    select 1 from public.item_sections where id = p_section_id and org_id = v.org_id) then
    raise exception 'section not found' using errcode = 'P0002';
  end if;
  if v.section_id is not distinct from p_section_id then return; end if;
  perform 1 from public.organizations where id = v.org_id for update;
  v_old := v.section_id;
  update public.items set section_id = p_section_id,
    sort_order = (select coalesce(max(sort_order) + 1, 0) from public.items
                  where org_id = v.org_id and section_id is not distinct from p_section_id)
    where id = p_item_id;
  perform private.renumber_items(v.org_id, v_old);
end $$;

revoke all on function public.create_item_section(uuid, text) from public, anon;
revoke all on function public.rename_item_section(uuid, text) from public, anon;
revoke all on function public.delete_item_section(uuid) from public, anon;
revoke all on function public.move_item_section(uuid, integer) from public, anon;
revoke all on function public.move_item(uuid, integer) from public, anon;
revoke all on function public.set_item_section(uuid, uuid) from public, anon;
grant execute on function public.create_item_section(uuid, text) to authenticated;
grant execute on function public.rename_item_section(uuid, text) to authenticated;
grant execute on function public.delete_item_section(uuid) to authenticated;
grant execute on function public.move_item_section(uuid, integer) to authenticated;
grant execute on function public.move_item(uuid, integer) to authenticated;
grant execute on function public.set_item_section(uuid, uuid) to authenticated;

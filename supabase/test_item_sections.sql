-- Item sections / admin-only ordering. Runs in one transaction and always ends with RAISE, so nothing persists.
-- Uses throwaway users/orgs (test.invalid). Read the RESULTS line: every check should say "ok".
do $t$
declare
  uo uuid := gen_random_uuid(); ua uuid := gen_random_uuid(); um uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
  oa uuid := gen_random_uuid(); ob uuid := gen_random_uuid();
  i1 uuid := gen_random_uuid(); i2 uuid := gen_random_uuid(); i3 uuid := gen_random_uuid(); ibx uuid := gen_random_uuid();
  inew uuid := gen_random_uuid();
  s1 public.item_sections; s2 public.item_sections; sb public.item_sections;
  res text := ''; n int; q int; ord text; ok boolean;
begin
  insert into auth.users (id,email,aud,role) values
    (uo,'o@test.invalid','authenticated','authenticated'),(ua,'ad@test.invalid','authenticated','authenticated'),
    (um,'m@test.invalid','authenticated','authenticated'),(ub,'b@test.invalid','authenticated','authenticated');
  insert into public.organizations (id,name,created_by) values (oa,'TEST A',uo),(ob,'TEST B',ub);
  insert into public.org_members (org_id,user_id,role) values (oa,uo,'owner'),(oa,ua,'admin'),(oa,um,'member'),(ob,ub,'owner');
  insert into public.items (id,org_id,name,quantity,target_quantity,sort_order) values
    (i1,oa,'zeta',1,10,0),(i2,oa,'alpha',50,10,1),(i3,oa,'mid',3,3,2),(ibx,ob,'b item',1,1,0);
  insert into public.item_sections (org_id,name,sort_order) values (ob,'B shelf',0) returning * into sb;

  -- ---------------- member: can count, cannot organize
  perform set_config('request.jwt.claims', json_build_object('sub',um,'email','m@test.invalid','role','authenticated')::text, true);
  set local role authenticated;
  begin perform public.create_item_section(oa,'x'); res:=res||'M1 FAIL;'; exception when insufficient_privilege then res:=res||'M1 ok member cannot create section;'; end;
  begin update public.items set sort_order=99 where id=i1; res:=res||'M2 FAIL;'; exception when insufficient_privilege then res:=res||'M2 ok member cannot update sort_order;'; end;
  begin update public.items set section_id=null where id=i1; res:=res||'M3 FAIL;'; exception when insufficient_privilege then res:=res||'M3 ok member cannot update section_id;'; end;
  begin perform public.move_item(i1,1); res:=res||'M4 FAIL;'; exception when insufficient_privilege then res:=res||'M4 ok member cannot move item;'; end;
  begin perform public.set_item_section(i1,null); res:=res||'M5 FAIL;'; exception when insufficient_privilege then res:=res||'M5 ok member cannot set section;'; end;
  begin insert into public.item_sections (org_id,name) values (oa,'x'); res:=res||'M6 FAIL;'; exception when insufficient_privilege then res:=res||'M6 ok no direct section insert;'; end;
  begin insert into public.items (id,org_id,name,sort_order) values (gen_random_uuid(),oa,'x',-5); res:=res||'M7 FAIL;'; exception when insufficient_privilege then res:=res||'M7 ok member cannot insert with sort_order;'; end;
  begin insert into public.items (id,org_id,name,quantity,target_quantity) values (i1,oa,'zeta',1,10) on conflict (id) do update set sort_order=-1; res:=res||'M8 FAIL;'; exception when insufficient_privilege then res:=res||'M8 ok upsert cannot touch sort_order;'; end;
  -- normal app insert (same columns the client sends) still works and lands at the end, unsectioned
  insert into public.items (id,org_id,barcode,part_number,brand,name,quantity,target_quantity,location,notes)
    values (inew,oa,null,'P1','Br','new one',0,5,null,null) on conflict (id) do nothing;
  -- quantity changes do not move anything
  perform public.adjust_quantity(i1, 20, 'received', null, gen_random_uuid());
  perform public.mark_order_received(oa);
  update public.items set name='zeta renamed', target_quantity=11 where id=i1; get diagnostics n=row_count;
  res:=res||case when n=1 then 'M9 ok edit-form update still works;' else 'M9 FAIL;' end;
  reset role;
  select string_agg(name||':'||sort_order, ',' order by sort_order) into ord from public.items where org_id=oa and section_id is null;
  res:=res||case when ord='zeta renamed:0,alpha:1,mid:2,new one:3' then 'Q1 ok qty changes kept order, new item appended;' else 'Q1 FAIL '||ord||';' end;
  -- member sees zero writes to section/order through any path
  perform set_config('request.jwt.claims', json_build_object('sub',um,'email','m@test.invalid','role','authenticated')::text, true);
  set local role authenticated;
  begin perform public.rename_item_section(sb.id,'hack'); res:=res||'M10 FAIL;'; exception when sqlstate 'P0002' then res:=res||'M10 ok cannot rename other-org section;'; end;
  reset role;

  -- ---------------- admin: organize
  perform set_config('request.jwt.claims', json_build_object('sub',ua,'email','ad@test.invalid','role','authenticated')::text, true);
  set local role authenticated;
  s1 := public.create_item_section(oa,'  Shelf 1 ');
  s2 := public.create_item_section(oa,'Bins');
  res:=res||case when s1.sort_order=0 and s2.sort_order=1 and s1.name='Shelf 1' then 'A1 ok sections appended in order;' else 'A1 FAIL;' end;
  perform public.move_item_section(s2.id,-1);
  select string_agg(name, ',' order by sort_order) into ord from public.item_sections where org_id=oa;
  res:=res||case when ord='Bins,Shelf 1' then 'A2 ok section moved up;' else 'A2 FAIL '||ord||';' end;
  perform public.move_item_section(s2.id,-1);   -- already first: no-op
  perform public.set_item_section(i3, s1.id);
  perform public.set_item_section(i2, s1.id);
  select string_agg(name, ',' order by sort_order) into ord from public.items where section_id=s1.id;
  res:=res||case when ord='mid,alpha' then 'A3 ok items appended to section;' else 'A3 FAIL '||ord||';' end;
  select string_agg(name||':'||sort_order, ',' order by sort_order) into ord from public.items where org_id=oa and section_id is null;
  res:=res||case when ord='zeta renamed:0,new one:1' then 'A4 ok old group renumbered;' else 'A4 FAIL '||ord||';' end;
  perform public.move_item(i2,-1);
  select string_agg(name, ',' order by sort_order) into ord from public.items where section_id=s1.id;
  res:=res||case when ord='alpha,mid' then 'A5 ok item moved up;' else 'A5 FAIL '||ord||';' end;
  perform public.move_item(i2,-1);   -- already first: no-op
  perform public.rename_item_section(s1.id,'Shelf A');
  begin perform public.create_item_section(oa,'   '); res:=res||'A6 FAIL;'; exception when check_violation then res:=res||'A6 ok blank name rejected;'; end;
  -- cross-org
  select count(*) into n from public.item_sections where org_id=ob; res:=res||case when n=0 then 'X1 ok cannot see org B sections;' else 'X1 FAIL;' end;
  begin perform public.set_item_section(i1, sb.id); res:=res||'X2 FAIL;'; exception when sqlstate 'P0002' then res:=res||'X2 ok cannot use org B section;'; end;
  begin perform public.move_item(ibx,1); res:=res||'X3 FAIL;'; exception when sqlstate 'P0002' then res:=res||'X3 ok cannot move org B item;'; end;
  begin perform public.create_item_section(ob,'x'); res:=res||'X4 FAIL;'; exception when insufficient_privilege then res:=res||'X4 ok cannot create in org B;'; end;
  begin perform public.delete_item_section(sb.id); res:=res||'X5 FAIL;'; exception when sqlstate 'P0002' then res:=res||'X5 ok cannot delete org B section;'; end;
  -- admin direct writes still blocked (RPC only)
  begin update public.items set sort_order=7 where id=i1; res:=res||'A7 FAIL;'; exception when insufficient_privilege then res:=res||'A7 ok admin direct sort_order write blocked;'; end;
  -- quantity change inside a section does not move it
  perform public.adjust_quantity(i2, -40, 'used', null, gen_random_uuid());
  select string_agg(name, ',' order by sort_order) into ord from public.items where section_id=s1.id;
  res:=res||case when ord='alpha,mid' then 'Q2 ok qty change in section kept order;' else 'Q2 FAIL '||ord||';' end;
  -- delete section: items go to end of unsectioned, in order; none deleted
  n := public.delete_item_section(s1.id);
  reset role;
  select string_agg(name||':'||sort_order, ',' order by sort_order) into ord from public.items where org_id=oa and section_id is null;
  res:=res||case when n=2 and ord='zeta renamed:0,new one:1,alpha:2,mid:3' then 'A8 ok delete section kept items in order;' else 'A8 FAIL '||n||' '||ord||';' end;
  select count(*) into n from public.item_sections where org_id=oa; res:=res||case when n=1 then 'A9 ok section removed;' else 'A9 FAIL;' end;

  -- ---------------- owner allowed too
  perform set_config('request.jwt.claims', json_build_object('sub',uo,'email','o@test.invalid','role','authenticated')::text, true);
  set local role authenticated;
  perform public.move_item(i1, 1);
  reset role;
  select string_agg(name, ',' order by sort_order) into ord from public.items where org_id=oa and section_id is null;
  res:=res||case when ord='new one,zeta renamed,alpha,mid' then 'O1 ok owner can move;' else 'O1 FAIL '||ord||';' end;

  -- ---------------- anon
  set local role anon;
  begin perform 1 from public.item_sections; res:=res||'N1 FAIL;'; exception when insufficient_privilege then res:=res||'N1 ok anon cannot read sections;'; end;
  begin perform public.move_item(i1,1); res:=res||'N2 FAIL;'; exception when insufficient_privilege then res:=res||'N2 ok anon cannot call RPC;'; end;
  reset role;

  raise exception 'RESULTS: %', res;
exception when others then
  if sqlerrm like 'RESULTS%' then raise; end if;
  raise exception 'RESULTS: % ERROR: % %', res, sqlstate, sqlerrm;
end $t$;

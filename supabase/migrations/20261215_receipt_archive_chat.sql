-- ארכיון קבלות: המקור של כל קבלה, בתיקייה הפרטית של משק הבית
create table if not exists hh.receipt_files (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references hh.households(id) on delete cascade,
  purchase_id uuid references hh.purchases(id) on delete set null,   -- null = הרכישה נמחקה, הקובץ ינוקה בריצה הבאה
  inbox_id bigint references hh.inbox(id) on delete set null,
  path text not null unique, mime text not null,
  role text not null check (role in ('pdf','photo','page','email','text')),
  title text, size integer, sha text not null,
  created_at timestamptz not null default now(),
  unique (purchase_id, sha));
create index if not exists receipt_files_hh on hh.receipt_files (household_id);
create index if not exists receipt_files_inbox on hh.receipt_files (inbox_id);
alter table hh.receipt_files enable row level security;

alter table hh.inbox add column if not exists archived_at timestamptz, add column if not exists archive_tries smallint not null default 0;
alter table hh.purchases add column if not exists archive_tries smallint not null default 0;
create index if not exists inbox_to_archive on hh.inbox (id) where status = 'done' and archived_at is null;

-- מגבלת שימוש לצ'אט (רק מונה – בלי תוכן השאלות)
create table if not exists hh.chat_log (
  id bigint generated always as identity primary key,
  household_id uuid not null references hh.households(id) on delete cascade,
  member_id uuid references hh.members(id) on delete set null,
  at timestamptz not null default now(), ms integer, model text, ok boolean);
create index if not exists chat_log_hh_at on hh.chat_log (household_id, at);
create index if not exists chat_log_member on hh.chat_log (member_id);
alter table hh.chat_log enable row level security;

-- קריאת קבצים: רק מהתיקייה של משק הבית של המשתמש המחובר
create or replace function public.hh_owns_folder(p_folder text) returns boolean language sql stable security definer set search_path to 'hh','public' as
$$ select exists (select 1 from hh.members where user_id = auth.uid() and household_id::text = p_folder) $$;
revoke all on function public.hh_owns_folder(text) from public, anon;
grant execute on function public.hh_owns_folder(text) to authenticated;
drop policy if exists "household reads own receipts" on storage.objects;
create policy "household reads own receipts" on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and public.hh_owns_folder((storage.foldername(name))[1]));

-- הקבצים של קבלה אחת
create or replace function public.hh_receipt(p_id uuid) returns jsonb language plpgsql stable security definer set search_path to 'hh','public' as $$
declare hid uuid;
begin
  select household_id into hid from hh.members where user_id = auth.uid() order by created_at limit 1;
  if hid is null then return null; end if;
  return (select jsonb_build_object('id', p.id, 'merchant', p.merchant, 'date', p.date, 'link', p.link,
    'pending', exists (select 1 from hh.inbox i where i.id = p.inbox_id and i.archived_at is null and i.archive_tries < 4),
    'files', coalesce((select jsonb_agg(jsonb_build_object('path', f.path, 'mime', f.mime, 'role', f.role, 'title', f.title, 'size', f.size)
       order by array_position(array['pdf','photo','page','email','text'], f.role), f.created_at, f.title) from hh.receipt_files f where f.purchase_id = p.id and f.household_id = hid), '[]'))
    from hh.purchases p where p.id = p_id and p.household_id = hid);
end $$;
revoke all on function public.hh_receipt(uuid) from public, anon;
grant execute on function public.hh_receipt(uuid) to authenticated;

-- hh_data: סימון רכישות שהמקור שלהן שמור
do $$ declare d text := pg_get_functiondef('public.hh_data(date)'::regprocedure); begin
  if position('receipt_files' in d) = 0 then
    d := replace(d, '''link'', p.link, ''trip''', '''link'', p.link, ''file'', exists (select 1 from hh.receipt_files f where f.purchase_id = p.id), ''trip''');
    if position('receipt_files' in d) = 0 then raise exception 'hh_data not patched'; end if;
    execute d;
  end if; end $$;

-- כל 2 דקות, ורק כשבאמת יש מה לשמור או לנקות
select cron.schedule('hh-archive', '*/2 * * * *', $c$
  select net.http_post(url := 'https://dsolzfolmpfkthgmtjph.supabase.co/functions/v1/archive',
    headers := jsonb_build_object('Content-Type','application/json','x-worker-secret',(select value from hh.config where key='worker_secret')),
    body := '{"action":"run"}'::jsonb, timeout_milliseconds := 120000)
  where exists (select 1 from hh.inbox where status = 'done' and archived_at is null and archive_tries < 4 and (result ? 'purchase' or result ? 'duplicate'))
     or exists (select 1 from hh.receipt_files where purchase_id is null)
     or exists (select 1 from hh.purchases p where p.inbox_id is null and p.archive_tries < 2 and coalesce(p.link,'') not in ('manual','')
        and p.link not like '%rami-levy%' and p.link not like '%drive.google%' and not exists (select 1 from hh.receipt_files f where f.purchase_id = p.id));
$c$);

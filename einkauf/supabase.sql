-- Einkaufsliste: Datenbank-Schema für Supabase
-- Einmal im SQL Editor ausführen (New query → einfügen → Run).
-- Voraussetzung: Authentication → Sign In / Providers → "Allow anonymous sign-ins" an.

-- ---------- Tabellen ----------
create table public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'Familie',
  code text not null unique default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
  created_at timestamptz not null default now()
);

create table public.members (
  household_id uuid not null references public.households on delete cascade,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  created_at timestamptz not null default now(),
  primary key (household_id, user_id)
);

create table public.lists (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);

create table public.items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.lists on delete cascade,
  household_id uuid not null references public.households on delete cascade,
  name text not null,
  qty text not null default '',
  cat text not null default 'sonst',
  note text not null default '',
  done boolean not null default false,
  done_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index on public.members (user_id);
create index on public.lists (household_id);
create index on public.items (household_id);
create index on public.items (list_id);

-- updated_at automatisch setzen
create function public.touch_updated_at() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;
create trigger items_touch before update on public.items for each row execute function public.touch_updated_at();

-- ---------- Zugriffsregeln (Row Level Security) ----------
create function public.is_member(h uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members where household_id = h and user_id = auth.uid());
$$;

alter table public.households enable row level security;
alter table public.members    enable row level security;
alter table public.lists      enable row level security;
alter table public.items      enable row level security;

create policy "Familie sehen"      on public.households for select to authenticated using (public.is_member(id));
create policy "Familie umbenennen" on public.households for update to authenticated using (public.is_member(id)) with check (public.is_member(id));

create policy "Mitglieder sehen"   on public.members for select to authenticated using (public.is_member(household_id));
create policy "Familie verlassen"  on public.members for delete to authenticated using (user_id = auth.uid());

create policy "Listen der Familie" on public.lists for all to authenticated
  using (public.is_member(household_id)) with check (public.is_member(household_id));

create policy "Artikel der Familie" on public.items for all to authenticated
  using (public.is_member(household_id))
  with check (
    public.is_member(household_id)
    and exists (select 1 from public.lists l where l.id = list_id and l.household_id = items.household_id)
  );

grant select, update                 on public.households to authenticated;
grant select, delete                 on public.members    to authenticated;
grant select, insert, update, delete on public.lists      to authenticated;
grant select, insert, update, delete on public.items      to authenticated;

-- ---------- Familie anlegen / beitreten ----------
create function public.create_household(p_name text default 'Familie') returns public.households
language plpgsql security definer set search_path = '' as $$
declare h public.households;
begin
  if auth.uid() is null then raise exception 'nicht angemeldet'; end if;
  insert into public.households (name) values (coalesce(nullif(trim(p_name), ''), 'Familie')) returning * into h;
  insert into public.members (household_id, user_id) values (h.id, auth.uid());
  insert into public.lists (household_id, name) values (h.id, 'Wocheneinkauf');
  return h;
end $$;

create function public.join_household(p_code text) returns public.households
language plpgsql security definer set search_path = '' as $$
declare h public.households;
begin
  if auth.uid() is null then raise exception 'nicht angemeldet'; end if;
  select * into h from public.households where code = upper(trim(p_code));
  if not found then raise exception 'Code unbekannt'; end if;
  insert into public.members (household_id, user_id) values (h.id, auth.uid()) on conflict do nothing;
  return h;
end $$;

revoke execute on function public.create_household(text) from public, anon;
revoke execute on function public.join_household(text)   from public, anon;
revoke execute on function public.is_member(uuid)        from public, anon;
grant  execute on function public.create_household(text) to authenticated;
grant  execute on function public.join_household(text)   to authenticated;
grant  execute on function public.is_member(uuid)        to authenticated;

-- ---------- Live-Abgleich ----------
alter publication supabase_realtime add table public.lists, public.items;

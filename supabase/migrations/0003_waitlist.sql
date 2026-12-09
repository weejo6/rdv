-- ————————————————————————————————————————————————————————————————
-- RDV · migration 0003 : « M'alerter si une place se libère »
-- À exécuter une fois dans Supabase : SQL Editor → New query → coller → Run.
-- ————————————————————————————————————————————————————————————————

create table if not exists public.waitlist (
  event_id uuid not null references public.events on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (event_id, user_id)
);

alter table public.waitlist enable row level security;

drop policy if exists "mes alertes" on public.waitlist;
create policy "mes alertes" on public.waitlist for select to authenticated using (user_id = auth.uid());
drop policy if exists "créer une alerte" on public.waitlist;
create policy "créer une alerte" on public.waitlist for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "retirer une alerte" on public.waitlist;
create policy "retirer une alerte" on public.waitlist for delete to authenticated using (user_id = auth.uid());

grant select, insert, delete on public.waitlist to authenticated;

-- Une place est libre : on prévient toutes les personnes en attente, puis on vide la liste.
create or replace function public.notify_waitlist(e uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  w record;
begin
  select * into ev from events where id = e;
  if not found or ev.cancelled_at is not null or taken(e) >= ev.capacity then
    return;
  end if;
  for w in select user_id from waitlist where event_id = e loop
    perform notify(w.user_id, 'spot', 'Une place s''est libérée ! 🎉',
      '« ' || ev.title || ' » : inscris-toi vite, premier arrivé, premier servi.', e);
  end loop;
  delete from waitlist where event_id = e;
end $$;

revoke execute on function public.notify_waitlist from public, anon, authenticated;

create or replace function public.on_participant_left() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform notify_waitlist(old.event_id);
  return old;
end $$;

drop trigger if exists participants_left on public.participants;
create trigger participants_left after delete on public.participants
  for each row execute function public.on_participant_left();

create or replace function public.on_event_capacity() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.capacity is distinct from old.capacity or new.already_present is distinct from old.already_present then
    perform notify_waitlist(new.id);
  end if;
  return new;
end $$;

drop trigger if exists events_capacity on public.events;
create trigger events_capacity after update on public.events
  for each row execute function public.on_event_capacity();

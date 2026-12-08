-- ————————————————————————————————————————————————————————————————
-- RDV · schéma Supabase (version 1)
-- À exécuter une fois dans Supabase : SQL Editor → New query → coller → Run.
-- ————————————————————————————————————————————————————————————————

create extension if not exists pg_cron;

-- ——— Profils ———————————————————————————————————————————————————————

create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  created_at timestamptz not null default now()
);

-- Profil créé automatiquement à l'inscription (prénom Google, sinon début de l'e-mail).
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, name)
  values (
    new.id,
    left(coalesce(
      nullif(new.raw_user_meta_data->>'name', ''),
      nullif(split_part(new.raw_user_meta_data->>'full_name', ' ', 1), ''),
      split_part(new.email, '@', 1)
    ), 40)
  );
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ——— Événements ————————————————————————————————————————————————————

create type public.event_kind as enum ('event', 'regular', 'live');

create table public.events (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references public.profiles on delete cascade,
  kind public.event_kind not null,
  title text not null check (char_length(title) between 3 and 60),
  emoji text not null default '✨',
  category text not null,
  description text not null default '' check (char_length(description) <= 600),
  capacity int not null check (capacity between 2 and 100),
  already_present int not null check (already_present >= 1 and already_present < capacity),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  place_label text not null check (char_length(place_label) between 1 and 80),
  -- Événement ponctuel et live : début.
  start_at timestamptz,
  -- Régulier : jours (0 = dimanche … 6 = samedi), heure locale et fuseau de l'organisateur.
  recurrence_weekdays int[],
  recurrence_time time,
  tz text not null default 'Europe/Paris',
  duration_min int not null check (duration_min between 15 and 720),
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz not null default now(),
  check (
    (kind = 'regular' and recurrence_weekdays is not null and recurrence_time is not null)
    or (kind <> 'regular' and start_at is not null)
  )
);

create index events_lat_lng on public.events (lat, lng);

-- État de chaque séance : confirmations J-1 / H-1, annulation d'une séance (régulier).
create table public.occurrences (
  event_id uuid not null references public.events on delete cascade,
  starts_at timestamptz not null,
  j1 text check (j1 in ('pending', 'yes', 'no', 'expired')),
  h1 text check (h1 in ('pending', 'yes', 'no', 'expired')),
  cancelled_reason text,
  primary key (event_id, starts_at)
);

create table public.participants (
  event_id uuid not null references public.events on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (event_id, user_id)
);
-- Pour que le temps réel transmette aussi les désinscriptions complètes.
alter table public.participants replica identity full;

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  text text not null check (char_length(text) between 1 and 500),
  created_at timestamptz not null default now()
);
create index messages_event on public.messages (event_id, created_at);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  kind text not null,
  title text not null,
  body text,
  event_id uuid references public.events on delete cascade,
  person_id uuid references public.profiles on delete set null,
  -- Demande de confirmation : { "occ": "<début de séance>", "stage": "j1" | "h1" }
  confirm jsonb,
  read boolean not null default false,
  created_at timestamptz not null default now()
);
create index notifications_user on public.notifications (user_id, created_at desc);

create table public.event_media (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events on delete cascade,
  path text not null,
  kind text not null check (kind in ('image', 'video')),
  position int not null default 0
);

-- ——— Fonctions utilitaires ——————————————————————————————————————————

create function public.is_member(e uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from events where id = e and organizer_id = auth.uid())
      or exists (select 1 from participants where event_id = e and user_id = auth.uid());
$$;

create function public.notify(
  uid uuid, kind text, title text, body text, eid uuid,
  person uuid default null, confirm jsonb default null
) returns void
language sql security definer set search_path = public as $$
  insert into notifications (user_id, kind, title, body, event_id, person_id, confirm)
  values (uid, kind, title, body, eid, person, confirm);
$$;

-- Début de la séance en cours ou de la prochaine (ignore les séances annulées).
create function public.next_start(ev public.events, at timestamptz default now()) returns timestamptz
language plpgsql stable set search_path = public as $$
declare
  d int;
  day date;
  s timestamptz;
begin
  if ev.kind <> 'regular' then
    return ev.start_at;
  end if;
  for d in -1..400 loop
    day := (at at time zone ev.tz)::date + d;
    if extract(dow from day)::int = any (ev.recurrence_weekdays) then
      s := (day + ev.recurrence_time) at time zone ev.tz;
      if s + make_interval(mins => ev.duration_min) > at
         and not exists (
           select 1 from occurrences o
           where o.event_id = ev.id and o.starts_at = s and o.cancelled_reason is not null
         ) then
        return s;
      end if;
    end if;
  end loop;
  return null;
end $$;

-- Nombre de places prises (déjà présents + inscrits).
create function public.taken(e uuid) returns int
language sql stable security definer set search_path = public as $$
  select ev.already_present + (select count(*)::int from participants p where p.event_id = e)
  from events ev where ev.id = e;
$$;

-- ——— Actions (appelées par l'app) ————————————————————————————————————

create function public.join_event(e uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  me uuid := auth.uid();
  who text;
begin
  if me is null then raise exception 'Connexion requise'; end if;
  select * into ev from events where id = e for update;
  if not found or ev.cancelled_at is not null then raise exception 'RDV introuvable ou annulé'; end if;
  if ev.organizer_id = me then raise exception 'Tu organises ce RDV'; end if;
  if exists (select 1 from participants where event_id = e and user_id = me) then return; end if;
  if taken(e) >= ev.capacity then raise exception 'Ce RDV est complet'; end if;
  insert into participants (event_id, user_id) values (e, me);
  select name into who from profiles where id = me;
  perform notify(ev.organizer_id, 'join', who || ' a rejoint « ' || ev.title || ' »',
    taken(e) || '/' || ev.capacity || ' personnes', e, me);
  if taken(e) >= ev.capacity then
    perform notify(ev.organizer_id, 'full', '« ' || ev.title || ' » est complet 🎉',
      'Il n''apparaît plus sur la carte.', e);
  end if;
end $$;

create function public.leave_event(e uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  me uuid := auth.uid();
  who text;
  p record;
begin
  select * into ev from events where id = e;
  delete from participants where event_id = e and user_id = me;
  if not found then return; end if;
  select name into who from profiles where id = me;
  -- L'organisateur et tous les participants sont prévenus.
  for p in
    select ev.organizer_id as uid
    union select user_id from participants where event_id = e
  loop
    perform notify(p.uid, 'leave', who || ' s''est désinscrit·e de « ' || ev.title || ' »',
      'Une place se libère.', e, me);
  end loop;
end $$;

-- scope : 'series' (tout l'événement) ou 'occurrence' (prochaine séance d'un régulier).
create function public.cancel_event(e uuid, scope text default 'series', reason text default 'manual')
returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  s timestamptz;
  p record;
begin
  select * into ev from events where id = e for update;
  if not found or ev.organizer_id <> auth.uid() then raise exception 'Action réservée à l''organisateur'; end if;
  perform cancel_internal(ev, scope, reason);
end $$;

create function public.cancel_internal(ev public.events, scope text, reason text) returns void
language plpgsql security definer set search_path = public as $$
declare
  s timestamptz;
  p record;
  what text;
begin
  if ev.kind = 'regular' and scope = 'occurrence' then
    s := next_start(ev);
    insert into occurrences (event_id, starts_at, cancelled_reason) values (ev.id, s, reason)
    on conflict (event_id, starts_at) do update set cancelled_reason = excluded.cancelled_reason;
    what := 'La séance de « ' || ev.title || ' » est annulée';
  else
    update events set cancelled_at = now(), cancel_reason = reason where id = ev.id;
    what := '« ' || ev.title || ' » est annulé';
  end if;
  for p in select user_id from participants where event_id = ev.id loop
    perform notify(p.user_id, 'cancel', what,
      case reason when 'manual' then 'Annulé par l''organisateur.'
                  else 'L''organisateur n''a pas confirmé sa présence.' end, ev.id);
  end loop;
  if reason <> 'manual' then
    perform notify(ev.organizer_id, 'cancel', what || ' automatiquement',
      'Pas de réponse (ou réponse négative) à la demande de confirmation.', ev.id);
  end if;
end $$;

create function public.respond_confirmation(e uuid, occ timestamptz, stage text, yes boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  o occurrences;
begin
  select * into ev from events where id = e;
  if not found or ev.organizer_id <> auth.uid() then raise exception 'Action réservée à l''organisateur'; end if;
  select * into o from occurrences where event_id = e and starts_at = occ;
  if not found then return; end if;
  if (stage = 'j1' and o.j1 <> 'pending') or (stage = 'h1' and o.h1 <> 'pending') then return; end if;
  if stage = 'j1' then
    update occurrences set j1 = case when yes then 'yes' else 'no' end where event_id = e and starts_at = occ;
  else
    update occurrences set h1 = case when yes then 'yes' else 'no' end where event_id = e and starts_at = occ;
  end if;
  if not yes then perform cancel_internal(ev, 'occurrence', 'declined'); end if;
end $$;

-- ——— Annulation automatique (toutes les 5 minutes) —————————————————————

create function public.process_confirmations() returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  s timestamptz;
  o occurrences;
  label text;
begin
  for ev in select * from events where cancelled_at is null and kind in ('event', 'regular') loop
    s := next_start(ev);
    continue when s is null or s < now() - interval '1 day';
    insert into occurrences (event_id, starts_at) values (ev.id, s) on conflict do nothing;
    select * into o from occurrences where event_id = ev.id and starts_at = s;
    label := '« ' || ev.title || ' »';

    -- J-1 : demande de confirmation (si le RDV a été créé plus de 24 h avant).
    if o.j1 is null and now() >= s - interval '24 hours' and now() < s - interval '1 hour'
       and ev.created_at <= s - interval '24 hours' then
      update occurrences set j1 = 'pending' where event_id = ev.id and starts_at = s;
      perform notify(ev.organizer_id, 'confirm', 'Confirmes-tu ' || label || ' ?',
        'Sans réponse avant H-1, il sera annulé automatiquement.', ev.id, null,
        jsonb_build_object('occ', s, 'stage', 'j1'));
    elsif o.j1 = 'pending' and now() >= s - interval '1 hour' then
      update occurrences set j1 = 'expired' where event_id = ev.id and starts_at = s;
      perform cancel_internal(ev, 'occurrence', 'no-response');
      continue;
    end if;

    -- H-1 : dernière confirmation.
    if o.h1 is null and now() >= s - interval '1 hour' and now() < s
       and ev.created_at <= s - interval '1 hour' then
      update occurrences set h1 = 'pending' where event_id = ev.id and starts_at = s;
      perform notify(ev.organizer_id, 'confirm', 'Dernière confirmation : ' || label,
        'Sans réponse d''ici le début, le RDV sera annulé.', ev.id, null,
        jsonb_build_object('occ', s, 'stage', 'h1'));
    elsif o.h1 = 'pending' and now() >= s then
      update occurrences set h1 = 'expired' where event_id = ev.id and starts_at = s;
      perform cancel_internal(ev, 'occurrence', 'no-response');
    end if;
  end loop;
end $$;

select cron.schedule('rdv-confirmations', '*/5 * * * *', 'select public.process_confirmations()');

-- ——— Notification des nouveaux messages ———————————————————————————————

create function public.on_new_message() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  who text;
  p record;
begin
  select * into ev from events where id = new.event_id;
  select name into who from profiles where id = new.user_id;
  for p in
    select ev.organizer_id as uid
    union select user_id from participants where event_id = new.event_id
  loop
    continue when p.uid = new.user_id;
    perform notify(p.uid, 'message', who || ' · ' || ev.title, left(new.text, 140), new.event_id, new.user_id);
  end loop;
  return new;
end $$;

create trigger messages_notify after insert on public.messages
  for each row execute function public.on_new_message();

-- ——— Sécurité (Row Level Security) ————————————————————————————————————

alter table public.profiles enable row level security;
alter table public.events enable row level security;
alter table public.occurrences enable row level security;
alter table public.participants enable row level security;
alter table public.messages enable row level security;
alter table public.notifications enable row level security;
alter table public.event_media enable row level security;

-- Tout le monde voit la carte (RDV, prénoms, participants).
create policy "profils visibles" on public.profiles for select using (true);
create policy "modifier son profil" on public.profiles for update using (id = auth.uid());

create policy "rdv visibles" on public.events for select using (true);
create policy "créer ses rdv" on public.events for insert to authenticated with check (organizer_id = auth.uid());
create policy "modifier ses rdv" on public.events for update to authenticated using (organizer_id = auth.uid());

create policy "séances visibles" on public.occurrences for select using (true);
create policy "participants visibles" on public.participants for select using (true);
create policy "médias visibles" on public.event_media for select using (true);
create policy "ajouter des médias à ses rdv" on public.event_media for insert to authenticated
  with check (exists (select 1 from events where id = event_id and organizer_id = auth.uid()));

-- Discussion : réservée à l'organisateur et aux inscrits.
create policy "lire la discussion" on public.messages for select to authenticated using (public.is_member(event_id));
create policy "écrire dans la discussion" on public.messages for insert to authenticated
  with check (user_id = auth.uid() and public.is_member(event_id));

-- Notifications : chacun les siennes.
create policy "mes notifications" on public.notifications for select to authenticated using (user_id = auth.uid());
create policy "marquer comme lu" on public.notifications for update to authenticated using (user_id = auth.uid());

-- Accès de l'app aux tables (les règles RLS ci-dessus filtrent ensuite ligne par ligne).
grant usage on schema public to anon, authenticated;
grant select on public.profiles, public.events, public.occurrences, public.participants, public.event_media
  to anon, authenticated;
grant update on public.profiles, public.notifications to authenticated;
grant insert, update on public.events to authenticated;
grant insert on public.event_media to authenticated;
grant select, insert on public.messages to authenticated;
grant select on public.notifications to authenticated;
grant execute on function public.join_event, public.leave_event, public.cancel_event,
  public.respond_confirmation, public.is_member, public.taken, public.next_start to authenticated;

-- Les fonctions internes ne sont pas appelables depuis l'app.
revoke execute on function public.notify, public.cancel_internal, public.process_confirmations
  from public, anon, authenticated;

-- ——— Temps réel ———————————————————————————————————————————————————

alter publication supabase_realtime add table
  public.events, public.participants, public.messages, public.notifications, public.occurrences;

-- ——— Photos & vidéos ———————————————————————————————————————————————

insert into storage.buckets (id, name, public) values ('event-media', 'event-media', true)
on conflict (id) do nothing;

create policy "médias lisibles" on storage.objects for select using (bucket_id = 'event-media');
create policy "déposer ses médias" on storage.objects for insert to authenticated
  with check (bucket_id = 'event-media' and (storage.foldername(name))[1] = auth.uid()::text);

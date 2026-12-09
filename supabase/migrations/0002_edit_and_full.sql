-- ————————————————————————————————————————————————————————————————
-- RDV · migration 0002 : modification des RDV, RDV complets visibles
-- À exécuter une fois dans Supabase : SQL Editor → New query → coller → Run.
-- ————————————————————————————————————————————————————————————————

-- Les inscrits sont prévenus quand l'organisateur modifie son RDV.
create or replace function public.on_event_updated() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  p record;
  what text := '';
begin
  if new.cancelled_at is not null or old.cancelled_at is not null then
    return new;
  end if;
  if new.start_at is distinct from old.start_at
     or new.recurrence_weekdays is distinct from old.recurrence_weekdays
     or new.recurrence_time is distinct from old.recurrence_time
     or new.duration_min is distinct from old.duration_min then
    what := what || 'Nouvel horaire. ';
  end if;
  if new.lat is distinct from old.lat or new.lng is distinct from old.lng
     or new.place_label is distinct from old.place_label then
    what := what || 'Nouveau lieu : ' || new.place_label || '. ';
  end if;
  if new.title is distinct from old.title or new.capacity is distinct from old.capacity
     or new.already_present is distinct from old.already_present
     or new.kind is distinct from old.kind or new.category is distinct from old.category then
    what := what || 'Détails mis à jour. ';
  end if;
  if what = '' and new.description is distinct from old.description then
    what := 'Description mise à jour. ';
  end if;
  if what = '' then
    return new;
  end if;
  for p in select user_id from participants where event_id = new.id loop
    perform notify(p.user_id, 'info', '« ' || new.title || ' » a été modifié', trim(what), new.id, new.organizer_id);
  end loop;
  return new;
end $$;

drop trigger if exists events_updated on public.events;
create trigger events_updated after update on public.events
  for each row execute function public.on_event_updated();

-- L'organisateur peut retirer des photos de son RDV.
drop policy if exists "retirer des médias de ses rdv" on public.event_media;
create policy "retirer des médias de ses rdv" on public.event_media for delete to authenticated
  using (exists (select 1 from events where id = event_id and organizer_id = auth.uid()));
grant delete on public.event_media to authenticated;

-- Un RDV complet reste visible (en gris) : nouveau texte de notification.
create or replace function public.join_event(e uuid) returns void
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
      'Toutes les places sont prises.', e);
  end if;
end $$;

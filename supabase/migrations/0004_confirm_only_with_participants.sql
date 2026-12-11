-- ————————————————————————————————————————————————————————————————
-- RDV · migration 0004 : pas d'annulation automatique sans inscrits
-- Les demandes de confirmation J-1 / H-1 ne sont envoyées que si quelqu'un
-- s'est inscrit ; sans inscrit, une non-réponse n'annule rien.
-- À exécuter une fois dans Supabase : SQL Editor → New query → coller → Run.
-- ————————————————————————————————————————————————————————————————

create or replace function public.process_confirmations() returns void
language plpgsql security definer set search_path = public as $$
declare
  ev events;
  s timestamptz;
  o occurrences;
  label text;
  has_people boolean;
begin
  for ev in select * from events where cancelled_at is null and kind in ('event', 'regular') loop
    s := next_start(ev);
    continue when s is null or s < now() - interval '1 day';
    insert into occurrences (event_id, starts_at) values (ev.id, s) on conflict do nothing;
    select * into o from occurrences where event_id = ev.id and starts_at = s;
    label := '« ' || ev.title || ' »';
    has_people := exists (select 1 from participants where event_id = ev.id);

    -- J-1 : demande de confirmation (s'il y a des inscrits et si le RDV a été créé plus de 24 h avant).
    if o.j1 is null and has_people and now() >= s - interval '24 hours' and now() < s - interval '1 hour'
       and ev.created_at <= s - interval '24 hours' then
      update occurrences set j1 = 'pending' where event_id = ev.id and starts_at = s;
      perform notify(ev.organizer_id, 'confirm', 'Confirmes-tu ' || label || ' ?',
        'Des personnes sont inscrites. Sans réponse avant H-1, le RDV sera annulé automatiquement.', ev.id, null,
        jsonb_build_object('occ', s, 'stage', 'j1'));
    elsif o.j1 = 'pending' and now() >= s - interval '1 hour' then
      update occurrences set j1 = 'expired' where event_id = ev.id and starts_at = s;
      -- Tout le monde s'est désinscrit entre-temps : rien à annuler.
      if has_people then
        perform cancel_internal(ev, 'occurrence', 'no-response');
        continue;
      end if;
    end if;

    -- H-1 : dernière confirmation (s'il y a des inscrits).
    if o.h1 is null and has_people and now() >= s - interval '1 hour' and now() < s
       and ev.created_at <= s - interval '1 hour' then
      update occurrences set h1 = 'pending' where event_id = ev.id and starts_at = s;
      perform notify(ev.organizer_id, 'confirm', 'Dernière confirmation : ' || label,
        'Des personnes t''attendent. Sans réponse d''ici le début, le RDV sera annulé.', ev.id, null,
        jsonb_build_object('occ', s, 'stage', 'h1'));
    elsif o.h1 = 'pending' and now() >= s then
      update occurrences set h1 = 'expired' where event_id = ev.id and starts_at = s;
      if has_people then
        perform cancel_internal(ev, 'occurrence', 'no-response');
      end if;
    end if;
  end loop;
end $$;

revoke execute on function public.process_confirmations from public, anon, authenticated;

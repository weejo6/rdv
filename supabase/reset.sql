-- ————————————————————————————————————————————————————————————————
-- RDV · remise à zéro du schéma (supprime toutes les données RDV !)
-- À utiliser seulement pour réinstaller 0001_init.sql proprement.
-- ————————————————————————————————————————————————————————————————

do $$
begin
  perform cron.unschedule('rdv-confirmations');
exception when others then
  null; -- tâche absente ou pg_cron non installé
end $$;

drop trigger if exists on_auth_user_created on auth.users;

drop policy if exists "médias lisibles" on storage.objects;
drop policy if exists "déposer ses médias" on storage.objects;

drop table if exists
  public.event_media, public.notifications, public.messages,
  public.participants, public.occurrences, public.events, public.profiles
  cascade;

drop type if exists public.event_kind cascade;

drop function if exists
  public.handle_new_user, public.is_member, public.notify, public.taken,
  public.join_event, public.leave_event, public.cancel_event, public.respond_confirmation,
  public.process_confirmations, public.on_new_message
  cascade;

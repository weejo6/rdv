import type { CancelReason, ChatMessage, EventKind, CategoryId, Notif, NotifKind, RdvEvent } from '../types';
import type { CreateDraft } from '../store/store';
import { CATEGORIES } from '../lib/categories';
import { registerPerson } from '../lib/people';
import { DAY } from '../lib/time';
import { MEDIA_BUCKET, mediaUrl, supabase } from './supabase';

/**
 * Accès à la base Supabase (mode réel) : lecture et conversion des RDV,
 * actions (inscription, annulation…), discussion et notifications.
 */

interface ProfileRow {
  id: string;
  name: string;
}

interface EventRow {
  id: string;
  organizer_id: string;
  kind: EventKind;
  title: string;
  emoji: string;
  category: CategoryId;
  description: string;
  capacity: number;
  already_present: number;
  lat: number;
  lng: number;
  place_label: string;
  start_at: string | null;
  recurrence_weekdays: number[] | null;
  recurrence_time: string | null;
  duration_min: number;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_at: string;
  organizer: ProfileRow | null;
  participants: { user_id: string; profile: ProfileRow | null }[];
  occurrences: { starts_at: string; j1: string | null; h1: string | null; cancelled_reason: string | null }[];
  event_media: { id: string; path: string; kind: 'image' | 'video'; position: number }[];
}

const EVENT_SELECT =
  '*, organizer:profiles!events_organizer_id_fkey(id,name), participants(user_id, profile:profiles!participants_user_id_fkey(id,name)), occurrences(*), event_media(*)';

/** Message d'erreur lisible. */
export const errorText = (err: unknown) =>
  err && typeof err === 'object' && 'message' in err ? String((err as { message: string }).message) : 'Erreur inattendue';

/** Convertit une ligne de la base en RDV de l'app ('me' = l'utilisateur connecté). */
export function mapEvent(row: EventRow, myId: string | null): RdvEvent {
  const toId = (uid: string) => (uid === myId ? 'me' : uid);
  if (row.organizer) registerPerson(row.organizer.id, row.organizer.name);
  for (const p of row.participants) if (p.profile) registerPerson(p.profile.id, p.profile.name);
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    emoji: row.emoji,
    category: row.category in CATEGORIES ? row.category : 'autre',
    description: row.description,
    capacity: row.capacity,
    alreadyPresent: row.already_present,
    participants: row.participants.map((p) => toId(p.user_id)),
    place: { lat: row.lat, lng: row.lng, label: row.place_label },
    startAt: row.start_at ? Date.parse(row.start_at) : undefined,
    recurrence:
      row.kind === 'regular' && row.recurrence_weekdays && row.recurrence_time
        ? { weekdays: row.recurrence_weekdays, time: row.recurrence_time.slice(0, 5) }
        : undefined,
    durationMin: row.duration_min,
    organizerId: toId(row.organizer_id),
    createdAt: Date.parse(row.created_at),
    occ: Object.fromEntries(
      row.occurrences.map((o) => [
        String(Date.parse(o.starts_at)),
        {
          j1: (o.j1 ?? undefined) as RdvEvent['occ'][string]['j1'],
          h1: (o.h1 ?? undefined) as RdvEvent['occ'][string]['h1'],
          cancelled: (o.cancelled_reason ?? undefined) as CancelReason | undefined,
        },
      ]),
    ),
    cancelled: row.cancelled_at
      ? { at: Date.parse(row.cancelled_at), reason: (row.cancel_reason ?? 'manual') as CancelReason }
      : undefined,
    media: [...row.event_media]
      .sort((a, b) => a.position - b.position)
      .map((m) => ({ id: m.id, kind: m.kind, name: m.path.split('/').pop() ?? '', url: mediaUrl(m.path) })),
  };
}

/** RDV en cours, à venir, ou annulés depuis moins d'un jour. */
export async function fetchEvents(myId: string | null): Promise<RdvEvent[]> {
  const since = new Date(Date.now() - DAY).toISOString();
  const { data, error } = await supabase
    .from('events')
    .select(EVENT_SELECT)
    .or(`cancelled_at.is.null,cancelled_at.gt.${since}`)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) throw error;
  return (data as unknown as EventRow[]).map((r) => mapEvent(r, myId));
}

export async function fetchEvent(id: string, myId: string | null): Promise<RdvEvent | null> {
  const { data, error } = await supabase.from('events').select(EVENT_SELECT).eq('id', id).maybeSingle();
  if (error) throw error;
  return data ? mapEvent(data as unknown as EventRow, myId) : null;
}

/** Publie un RDV (et ses photos / vidéos) ; renvoie son identifiant. */
export async function createEvent(d: CreateDraft, myId: string): Promise<string> {
  const now = Date.now();
  const { data, error } = await supabase
    .from('events')
    .insert({
      organizer_id: myId,
      kind: d.kind,
      title: d.title.trim(),
      emoji: CATEGORIES[d.category].emoji,
      category: d.category,
      description: d.description.trim(),
      capacity: d.capacity,
      already_present: d.alreadyPresent,
      lat: d.place.lat,
      lng: d.place.lng,
      place_label: d.place.label.trim(),
      start_at: d.kind === 'live' ? new Date(now).toISOString() : d.kind === 'event' && d.startAt ? new Date(d.startAt).toISOString() : null,
      recurrence_weekdays: d.kind === 'regular' ? d.recurrence?.weekdays : null,
      recurrence_time: d.kind === 'regular' ? `${d.recurrence?.time}:00` : null,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Paris',
      duration_min: d.durationMin,
    })
    .select('id')
    .single();
  if (error) throw error;
  const id = (data as { id: string }).id;

  // Photos et vidéos : envoyées dans le stockage, puis rattachées au RDV.
  const rows: { event_id: string; path: string; kind: string; position: number }[] = [];
  for (const [i, m] of d.media.entries()) {
    if (!m.blob) continue;
    const safe = m.name.replace(/[^\w.-]+/g, '_').slice(-60) || 'media';
    const path = `${myId}/${id}/${i}-${safe}`;
    const up = await supabase.storage.from(MEDIA_BUCKET).upload(path, m.blob, { contentType: m.blob.type || undefined });
    if (!up.error) rows.push({ event_id: id, path, kind: m.kind, position: i });
  }
  if (rows.length) {
    await supabase.from('event_media').insert(rows);
    // « Touche » le RDV pour que les autres le rechargent avec ses photos (temps réel).
    await supabase.from('events').update({ description: d.description.trim() }).eq('id', id);
  }
  return id;
}

/** Enregistre les modifications d'un RDV (champs, photos ajoutées ou retirées). */
export async function updateEvent(id: string, d: CreateDraft, myId: string, previous: RdvEvent): Promise<void> {
  const { error } = await supabase
    .from('events')
    .update({
      kind: d.kind,
      title: d.title.trim(),
      emoji: d.category === previous.category ? previous.emoji : CATEGORIES[d.category].emoji,
      category: d.category,
      description: d.description.trim(),
      capacity: d.capacity,
      already_present: d.alreadyPresent,
      lat: d.place.lat,
      lng: d.place.lng,
      place_label: d.place.label.trim(),
      start_at:
        d.kind === 'live'
          ? new Date(previous.kind === 'live' && previous.startAt ? previous.startAt : Date.now()).toISOString()
          : d.kind === 'event' && d.startAt
            ? new Date(d.startAt).toISOString()
            : null,
      recurrence_weekdays: d.kind === 'regular' ? d.recurrence?.weekdays : null,
      recurrence_time: d.kind === 'regular' ? `${d.recurrence?.time}:00` : null,
      duration_min: d.durationMin,
    })
    .eq('id', id);
  if (error) throw error;

  // Photos retirées (nécessite la migration 0002) puis photos ajoutées.
  const keptIds = new Set(d.media.map((m) => m.id));
  const removed = previous.media.filter((m) => !keptIds.has(m.id)).map((m) => m.id);
  if (removed.length) await supabase.from('event_media').delete().in('id', removed);
  const added = d.media.filter((m) => m.blob && !m.url);
  const rows: { event_id: string; path: string; kind: string; position: number }[] = [];
  for (const [i, m] of added.entries()) {
    const safe = m.name.replace(/[^\w.-]+/g, '_').slice(-60) || 'media';
    const path = `${myId}/${id}/${Date.now()}-${i}-${safe}`;
    const up = await supabase.storage.from(MEDIA_BUCKET).upload(path, m.blob!, { contentType: m.blob!.type || undefined });
    if (!up.error) rows.push({ event_id: id, path, kind: m.kind, position: previous.media.length + i });
  }
  if (rows.length) await supabase.from('event_media').insert(rows);
  // Les autres rechargent le RDV avec ses photos à jour (temps réel).
  if (rows.length || removed.length) {
    await supabase.from('events').update({ description: d.description.trim() }).eq('id', id);
  }
}

const rpc = async (fn: string, args: Record<string, unknown>) => {
  const { error } = await supabase.rpc(fn, args);
  if (error) throw error;
};

export const joinEvent = (id: string) => rpc('join_event', { e: id });
export const leaveEvent = (id: string) => rpc('leave_event', { e: id });
export const cancelEvent = (id: string, scope: 'occurrence' | 'series') => rpc('cancel_event', { e: id, scope });
export const respondConfirmation = (id: string, occKey: string, stage: 'j1' | 'h1', yes: boolean) =>
  rpc('respond_confirmation', { e: id, occ: new Date(Number(occKey)).toISOString(), stage, yes });

// ——— Discussion ———

interface MessageRow {
  id: string;
  event_id: string;
  user_id: string;
  text: string;
  created_at: string;
  profile?: ProfileRow | null;
}

export const mapMessage = (m: MessageRow, myId: string | null): ChatMessage => {
  if (m.profile) registerPerson(m.profile.id, m.profile.name);
  return { id: m.id, from: m.user_id === myId ? 'me' : m.user_id, text: m.text, at: Date.parse(m.created_at) };
};

export async function fetchMessages(eventId: string, myId: string | null): Promise<ChatMessage[]> {
  const { data, error } = await supabase
    .from('messages')
    .select('*, profile:profiles!messages_user_id_fkey(id,name)')
    .eq('event_id', eventId)
    .order('created_at')
    .limit(300);
  if (error) throw error;
  return (data as MessageRow[]).map((m) => mapMessage(m, myId));
}

export async function sendMessage(eventId: string, text: string, myId: string): Promise<ChatMessage> {
  const { data, error } = await supabase
    .from('messages')
    .insert({ event_id: eventId, user_id: myId, text })
    .select('*')
    .single();
  if (error) throw error;
  return mapMessage(data as MessageRow, myId);
}

/** Prénom d'une personne (messages reçus en temps réel). */
export async function fetchProfile(id: string): Promise<string | null> {
  const { data } = await supabase.from('profiles').select('id,name').eq('id', id).maybeSingle();
  if (!data) return null;
  registerPerson(data.id, data.name);
  return data.name as string;
}

export async function updateProfileName(myId: string, name: string) {
  const { error } = await supabase.from('profiles').update({ name }).eq('id', myId);
  if (error) throw error;
}

// ——— Alertes « une place se libère » (migration 0003) ———

export async function fetchAlerts(): Promise<Record<string, boolean>> {
  const { data, error } = await supabase.from('waitlist').select('event_id');
  if (error) return {};
  return Object.fromEntries((data as { event_id: string }[]).map((r) => [r.event_id, true]));
}

export async function addAlert(eventId: string, myId: string) {
  const { error } = await supabase.from('waitlist').upsert({ event_id: eventId, user_id: myId });
  if (error) throw error;
}

export async function removeAlert(eventId: string, myId: string) {
  const { error } = await supabase.from('waitlist').delete().eq('event_id', eventId).eq('user_id', myId);
  if (error) throw error;
}

// ——— Notifications ———

interface NotificationRow {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  event_id: string | null;
  person_id: string | null;
  confirm: { occ: string; stage: 'j1' | 'h1' } | null;
  read: boolean;
  created_at: string;
}

export const mapNotification = (n: NotificationRow): Notif => ({
  id: n.id,
  at: Date.parse(n.created_at),
  kind: n.kind as NotifKind,
  title: n.title,
  body: n.body ?? undefined,
  eventId: n.event_id ?? undefined,
  personId: n.person_id ?? undefined,
  read: n.read,
  confirm:
    n.confirm && n.event_id
      ? { eventId: n.event_id, occKey: String(Date.parse(n.confirm.occ)), stage: n.confirm.stage }
      : undefined,
});

export async function fetchNotifications(): Promise<Notif[]> {
  const { data, error } = await supabase
    .from('notifications')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;
  return (data as NotificationRow[]).map(mapNotification);
}

export async function markNotificationsRead(myId: string) {
  await supabase.from('notifications').update({ read: true }).eq('user_id', myId).eq('read', false);
}

export async function fetchMyName(myId: string): Promise<string | null> {
  return fetchProfile(myId);
}

export type { EventRow, MessageRow, NotificationRow };

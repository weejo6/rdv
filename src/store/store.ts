import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  CancelReason,
  CategoryId,
  EventKind,
  Filters,
  LatLng,
  MapViewState,
  MediaItem,
  Notif,
  OccurrenceState,
  Place,
  RdvEvent,
  Recurrence,
} from '../types';
import { CATEGORIES } from '../lib/categories';
import { distanceKm, fmtDistance } from '../lib/geo';
import { PEOPLE, WELCOME_MESSAGES, firstNameOf, getPerson } from '../lib/people';
import { chance, pick, rand, uid } from '../lib/random';
import {
  makeLiveEvent,
  makeSeedContext,
  makePlannedEvent,
  regularsFor,
  seedWorld,
  welcomeNotifs,
  type SeedContext,
} from '../lib/seed';
import { fetchPlacePool, type PoolPlace } from '../lib/places';
import { ambientMessage, chatMembers, greeting, replyTo, unreadCount } from '../lib/chat';
import { REGIONS, guessRegion, parseRegion, regionInCity, type RegionId } from '../lib/regions';

/** Ville de démo par défaut : Montréal pour un navigateur au Québec / en Ontario, sinon Grenoble. */
const FALLBACK_REGION: RegionId = guessRegion();
import { DEFAULT_FILTERS, inBounds, matchesFilters } from '../lib/selectors';
import { isActive, isFull, isJoined, isMine, phaseOf, remainingSpots, takenCount, timing } from '../lib/status';
import { plural, quoted } from '../lib/text';
import { DAY, HOUR, MIN, fmtDay, fmtTime, simNow, type Clock } from '../lib/time';
import { useNow } from './now';
import { createIdbStorage } from './persist';
import type { RealtimeChannel, Session } from '@supabase/supabase-js';
import { supabase } from '../live/supabase';
import * as api from '../live/api';

export type Panel = 'list' | 'notifs' | 'mine' | 'demo' | null;
export type ToastTone = 'success' | 'info' | 'warn' | 'danger' | 'live' | 'brand';

export interface Toast {
  id: string;
  tone: ToastTone;
  title: string;
  body?: string;
  eventId?: string;
  /** Message de discussion : « Répondre » ouvre la discussion. */
  chat?: boolean;
}

export interface FlyTarget extends LatLng {
  zoom?: number;
  /** Sur mobile, décale la cible vers le haut pour qu'elle reste visible au-dessus du panneau. */
  offset?: boolean;
  key: number;
}

export interface CreateDraft {
  kind: EventKind;
  title: string;
  category: CategoryId;
  capacity: number;
  alreadyPresent: number;
  place: Place;
  startAt?: number;
  recurrence?: Recurrence;
  durationMin: number;
  description: string;
  media: MediaItem[];
}

type NotifInput = Omit<Notif, 'id' | 'at' | 'read'>;
type ToastInput = Omit<Toast, 'id'>;

interface PersistedState {
  seededAt: number;
  simOffset: number;
  me: { name: string };
  myPos: Place;
  /** 'auto' : suit la géolocalisation (par défaut) · 'demo' : ville de démo forcée. */
  posMode: 'auto' | 'demo';
  /** Ville de démo (forcée, ou de secours sans géolocalisation). */
  demoRegion: RegionId;
  /** Zones peuplées de RDV simulés : villes faites main, chez toi, lieux explorés. */
  areas: SeedArea[];
  introSeen: boolean;
  events: Record<string, RdvEvent>;
  notifs: Notif[];
  simEnabled: boolean;
  filters: Filters;
  /** 'live' : vrais RDV partagés (Supabase) · 'demo' : RDV et habitants simulés. */
  mode: 'live' | 'demo';
  /** Mode réel : dernière lecture de chaque discussion. */
  liveChatRead: Record<string, number>;
  /** Démo : RDV complets pour lesquels on veut être alerté d'une place libre. */
  alerts: Record<string, boolean>;
}

/** Compte connecté (mode réel). */
export interface AuthUser {
  id: string;
  name: string;
  anonymous: boolean;
  email?: string;
}

interface UiState {
  auth: AuthUser | null;
  loginOpen: boolean;
  liveLoading: boolean;
  /** Données de la démo mises de côté pendant le mode réel. */
  demoEvents: Record<string, RdvEvent>;
  demoNotifs: Notif[];
  hydrated: boolean;
  clock: Clock;
  toasts: Toast[];
  panel: Panel;
  selectedId: string | null;
  createOpen: boolean;
  createPreset: LatLng | null;
  flyTarget: FlyTarget | null;
  locating: boolean;
  /** Génération des RDV d'une zone en cours. */
  seeding: boolean;
  /** Zone affichée par la carte. */
  view: MapViewState | null;
  /** Discussion du RDV sélectionné ouverte. */
  chatOpen: boolean;
  /** RDV en cours de modification (formulaire ouvert). */
  editId: string | null;
  /** Mode réel : alertes « place libre » (stockées dans Supabase). */
  liveAlerts: Record<string, boolean>;
}

/** Zone peuplée de RDV simulés. */
export interface SeedArea {
  id: string;
  center: LatLng;
  label: string;
  /** Ta zone : contient ton tournoi de démo et tes inscriptions. */
  home: boolean;
  /** Ville faite main (contenu fait main). */
  city: RegionId | null;
  /** Vrais lieux alentour (OpenStreetMap), hors ville faite main. */
  places: PoolPlace[] | null;
}

interface Actions {
  afterHydrate: () => void;
  setMode: (mode: 'live' | 'demo') => void;
  openLogin: () => void;
  closeLogin: () => void;
  signOut: () => Promise<void>;
  nowSim: () => number;
  tick: () => void;

  // UI
  select: (id: string | null, opts?: { fly?: boolean }) => void;
  togglePanel: (p: Exclude<Panel, null>) => void;
  closeDrawer: () => void;
  openCreate: (preset?: LatLng) => void;
  closeCreate: () => void;
  flyTo: (p: LatLng, zoom?: number, offset?: boolean) => void;
  setFilters: (f: Partial<Filters>) => void;
  resetFilters: () => void;
  setView: (v: MapViewState) => void;
  toast: (t: ToastInput) => void;
  dismissToast: (id: string) => void;
  markAllRead: () => void;
  setMeName: (name: string) => void;
  dismissIntro: () => void;

  // Événements
  createEvent: (d: CreateDraft) => void;
  openEdit: (id: string) => void;
  /** Active / désactive « M'alerter si une place se libère ». */
  toggleAlert: (id: string) => void;
  updateEvent: (id: string, d: CreateDraft) => void;
  join: (id: string) => void;
  leave: (id: string) => void;
  cancelEvent: (id: string, scope?: 'occurrence' | 'series') => void;
  respondConfirm: (id: string, occKey: string, stage: 'j1' | 'h1', yes: boolean) => void;

  // Simulation
  setSimEnabled: (on: boolean) => void;
  simJoin: (targetId?: string) => void;
  simLeave: (force?: boolean) => void;
  /** Un participant écrit spontanément dans la discussion d'un de tes RDV. */
  simChat: () => void;

  // Discussion
  openChat: (id: string) => void;
  closeChat: () => void;
  sendMessage: (id: string, text: string) => void;
  markChatRead: (id: string) => void;
  spawnLive: (force?: boolean) => void;
  spawnPlanned: () => void;
  jump: (ms: number) => void;
  jumpTo: (ts: number) => void;
  setSpeed: (speed: number) => void;
  resetClock: () => void;
  resetDemo: () => void;

  // Position & zones
  /** Au démarrage : villes faites main + géolocalisation, puis RDV autour de toi. */
  bootstrap: () => void;
  useRealPosition: () => void;
  useDemoPosition: (region: RegionId) => void;
  /** Définit « chez toi » et y génère tes RDV (si ce n'est pas déjà fait). */
  setHome: (p: LatLng & { label?: string }) => Promise<void>;
  /** Va voir un lieu (recherche) ; s'il est vide, y génère des RDV de démo. */
  exploreAt: (p: Place, zoom?: number) => Promise<void>;
}

/** Au-delà de cette distance, on régénère les RDV autour de la nouvelle position. */
const RESEED_DISTANCE_KM = 15;

/** Position actuelle (null si refusée / indisponible). */
function requestPosition(highAccuracy = false): Promise<LatLng | null> {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: highAccuracy, timeout: 12_000, maximumAge: 5 * 60_000 },
    );
  });
}

/** Évite qu'une génération ancienne écrase une plus récente. */
let seedToken = 0;

export type StoreState = PersistedState & UiState & Actions;

const MAX_NOTIFS = 200;

const orgName = (e: RdvEvent) => firstNameOf(e.organizerId, 'toi');

/** Annule une séance (régulier) ou l'événement entier. */
function cancelOccurrence(
  e: RdvEvent,
  key: string,
  occ: OccurrenceState,
  reason: CancelReason,
  now: number,
  scope: 'occurrence' | 'series',
): RdvEvent {
  const sim = e.sim ? { ...e.sim, willCancel: undefined } : undefined;
  if (e.kind === 'regular' && scope === 'occurrence') {
    return { ...e, sim, occ: { ...e.occ, [key]: { ...occ, cancelled: reason } } };
  }
  return { ...e, sim, occ: { ...e.occ, [key]: occ }, cancelled: { at: now, reason } };
}

export const useStore = create<StoreState>()(
  persist(
    (set, get) => {
      const nowSim = () => simNow(get().clock);

      const patchEvent = (e: RdvEvent) => set((s) => ({ events: { ...s.events, [e.id]: e } }));

      const notify = (items: NotifInput[], at = nowSim()) => {
        if (!items.length) return;
        const list: Notif[] = items.map((n) => ({ ...n, id: uid('n'), at, read: false })).reverse();
        set((s) => ({ notifs: [...list, ...s.notifs].slice(0, MAX_NOTIFS) }));
      };

      const toast = (t: ToastInput) => {
        const id = uid('t');
        set((s) => ({ toasts: [...s.toasts, { ...t, id }].slice(-4) }));
      };

      // ——————————————————— Mode réel (Supabase) ———————————————————

      const live = () => get().mode === 'live';
      const myId = () => get().auth?.id ?? null;
      const liveFail = (err: unknown) => toast({ tone: 'danger', title: 'Oups, ça n’a pas marché', body: api.errorText(err) });

      /** Mode réel sans compte : on propose de se connecter. Renvoie true si l'action doit s'arrêter. */
      const needAuth = () => {
        if (get().auth) return false;
        set({ loginOpen: true });
        return true;
      };

      /** Remplace (ou retire) un RDV réel, en gardant sa discussion déjà chargée. */
      const putLive = (e: RdvEvent | null, id: string) => {
        if (!live()) return;
        set((s) => {
          const events = { ...s.events };
          if (e) events[e.id] = { ...e, chat: s.events[e.id]?.chat, chatReadAt: s.liveChatRead[e.id] };
          else delete events[id];
          return { events };
        });
      };

      const refreshLive = async (id: string) => {
        try {
          putLive(await api.fetchEvent(id, myId()), id);
        } catch {
          /* réseau : la prochaine mise à jour rattrapera */
        }
      };

      const loadLive = async () => {
        set({ liveLoading: true });
        try {
          const list = await api.fetchEvents(myId());
          if (!live()) return;
          const s = get();
          set({
            events: Object.fromEntries(
              list.map((e) => [e.id, { ...e, chat: s.events[e.id]?.chat, chatReadAt: s.liveChatRead[e.id] }]),
            ),
          });
        } catch (err) {
          liveFail(err);
        } finally {
          set({ liveLoading: false });
        }
        if (!live()) return;
        if (get().auth) {
          try {
            set({ notifs: await api.fetchNotifications() });
          } catch {
            /* sans notifications */
          }
          set({ liveAlerts: await api.fetchAlerts() });
        } else set({ notifs: [], liveAlerts: {} });
      };

      let channel: RealtimeChannel | null = null;
      let channelReady = false;

      const onLiveMessage = async (row: api.MessageRow) => {
        const e = get().events[row.event_id];
        if (!e?.chat || e.chat.some((m) => m.id === row.id)) return;
        if (row.user_id !== myId() && !getPerson(row.user_id)) await api.fetchProfile(row.user_id);
        const cur = get().events[row.event_id];
        if (!cur?.chat || cur.chat.some((m) => m.id === row.id)) return;
        const s = get();
        const reading = s.chatOpen && s.selectedId === cur.id;
        patchEvent({ ...cur, chat: [...cur.chat, api.mapMessage(row, myId())] });
        if (reading) get().markChatRead(cur.id);
      };

      const onLiveNotif = (row: api.NotificationRow) => {
        const n = api.mapNotification(row);
        set((s) => ({ notifs: [n, ...s.notifs.filter((x) => x.id !== n.id)].slice(0, MAX_NOTIFS) }));
        // L'alerte « place libre » est consommée côté serveur.
        if (n.kind === 'spot' && n.eventId) {
          const evId = n.eventId;
          set((s) => ({ liveAlerts: { ...s.liveAlerts, [evId]: false } }));
        }
        const s = get();
        // Message dans la discussion qu'on est en train de lire : pas besoin d'alerte.
        if (n.kind === 'message' && s.chatOpen && s.selectedId === n.eventId) return;
        toast({
          tone:
            n.kind === 'cancel' ? 'danger' : n.kind === 'confirm' ? 'brand' : n.kind === 'full' || n.kind === 'spot' ? 'success' : 'info',
          title: n.kind === 'message' ? `💬 ${n.title}` : n.title,
          body: n.body,
          eventId: n.eventId,
          chat: n.kind === 'message',
        });
      };

      /** Écoute en temps réel : RDV, inscriptions, séances, médias, messages et notifications. */
      const subscribeLive = () => {
        if (channel) void supabase.removeChannel(channel);
        channelReady = false;
        const uid = myId();
        type Change = { new: Record<string, unknown> | null; old: Record<string, unknown> | null };
        const refreshFrom = (key: string) => (p: Change) => {
          const id = (p.new?.[key] ?? p.old?.[key]) as string | undefined;
          if (id) void refreshLive(id);
        };
        let ch = supabase
          .channel(`rdv-${uid ?? 'visiteur'}-${Date.now()}`)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, refreshFrom('id'))
          .on('postgres_changes', { event: '*', schema: 'public', table: 'participants' }, refreshFrom('event_id'))
          .on('postgres_changes', { event: '*', schema: 'public', table: 'occurrences' }, refreshFrom('event_id'));
        // Attention : n'écouter que des tables publiées en temps réel (voir le schéma),
        // sinon Supabase refuse tout le canal sans prévenir.
        if (uid) {
          ch = ch
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (p) =>
              void onLiveMessage(p.new as api.MessageRow),
            )
            .on(
              'postgres_changes',
              { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${uid}` },
              (p) => onLiveNotif(p.new as api.NotificationRow),
            );
        }
        channel = ch.subscribe((status, err) => {
          if (status === 'CHANNEL_ERROR') console.warn('[RDV] Temps réel indisponible', err);
          // Reconnexion après une coupure : on recharge pour ne rien manquer.
          if (status === 'SUBSCRIBED' && channelReady) void loadLive();
          if (status === 'SUBSCRIBED') channelReady = true;
        });
      };

      const stopLive = () => {
        if (channel) void supabase.removeChannel(channel);
        channel = null;
      };

      const startLive = () => {
        subscribeLive();
        void loadLive();
      };

      /** Session Supabase reçue (connexion, déconnexion, rechargement). */
      const applySession = async (session: Session | null) => {
        const prev = get().auth?.id ?? null;
        if (!session) {
          set({ auth: null });
          if (live() && prev !== null) startLive();
          return;
        }
        const u = session.user;
        const meta = (u.user_metadata ?? {}) as { name?: string };
        const name = (await api.fetchMyName(u.id)) ?? meta.name ?? u.email?.split('@')[0] ?? 'Moi';
        set({ auth: { id: u.id, name, anonymous: !!u.is_anonymous, email: u.email ?? undefined }, me: { name } });
        if (live() && prev !== u.id) startLive();
      };

      /** Mode réel : position réelle (ou ville demandée par le lien), sans générer de RDV. */
      const locateLive = () => {
        if (typeof window !== 'undefined') {
          const url = new URL(window.location.href);
          const forced = parseRegion(url.searchParams.get('ville'));
          if (forced) {
            url.searchParams.delete('ville');
            window.history.replaceState(null, '', url.pathname + url.search + url.hash);
            const home = REGIONS[forced].home;
            set({ myPos: home });
            get().flyTo(home, 13);
            return;
          }
        }
        void requestPosition().then((p) => {
          if (!p) return;
          set({ myPos: { ...p, label: 'Ma position' } });
          get().flyTo(p, 14);
        });
      };

      let nameTimer: ReturnType<typeof setTimeout> | undefined;

      /** Action en mode réel : appel à la base, puis mise à jour du RDV et confirmation. */
      const liveAction = (id: string, run: () => Promise<void>, done: ToastInput) => {
        void run()
          .then(async () => {
            await refreshLive(id);
            toast(done);
          })
          .catch(liveFail);
      };

      /** Ajoute un message dans la discussion d'un RDV (et prévient si elle n'est pas ouverte). */
      const postChat = (eventId: string, from: string, text: string) => {
        const e = get().events[eventId];
        if (!e) return;
        const now = nowSim();
        const s = get();
        const reading = s.chatOpen && s.selectedId === eventId;
        patchEvent({
          ...e,
          chat: [...(e.chat ?? []), { id: uid('c'), from, text, at: now }],
          chatReadAt: reading ? now : e.chatReadAt,
        });
        if (reading) return;
        const who = `${firstNameOf(from)}${from === e.organizerId ? ' (orga)' : ''}`;
        notify([{ kind: 'message', title: `${who} · ${e.title}`, body: text, eventId, personId: from }], now);
        toast({ tone: 'info', title: `💬 ${who} · ${e.title}`, body: text, eventId, chat: true });
      };

      // ——————————————————— Zones de démo ———————————————————

      const areaCtx = (a: SeedArea): SeedContext => makeSeedContext(a.center, a.places);
      const homeArea = () => get().areas.find((a) => a.home) ?? null;
      const openEventsOf = (areaId: string, now: number) =>
        Object.values(get().events).filter((e) => e.areaId === areaId && isActive(e, now) && !isFull(e));

      /** (Re)génère les RDV d'une zone : ses anciens RDV de démo sont remplacés. */
      const fillArea = (area: SeedArea) => {
        const now = nowSim();
        const fresh = seedWorld(areaCtx(area), now, { home: area.home, areaId: area.id });
        set((s) => ({
          events: {
            ...Object.fromEntries(Object.entries(s.events).filter(([, e]) => e.areaId !== area.id)),
            ...fresh,
          },
          areas: [...s.areas.filter((a) => a.id !== area.id), area],
          seededAt: s.seededAt || Date.now(),
        }));
        if (area.home && !get().notifs.length) set({ notifs: welcomeNotifs(fresh, now) });
      };

      const dropArea = (id: string) =>
        set((s) => ({
          areas: s.areas.filter((a) => a.id !== id),
          events: Object.fromEntries(Object.entries(s.events).filter(([, e]) => e.areaId !== id)),
        }));

      /** Grenoble et Montréal sont toujours peuplées. */
      const ensureCityAreas = () => {
        for (const r of Object.values(REGIONS)) {
          if (get().areas.some((a) => a.city === r.id)) continue;
          fillArea({ id: `city-${r.id}`, center: r.home, label: r.name, home: false, city: r.id, places: null });
        }
      };

      /** Zone où faire vivre la simulation : surtout chez toi, sinon la zone regardée. */
      const pickArea = (): SeedArea | null => {
        const s = get();
        if (!s.areas.length) return null;
        const home = s.areas.find((a) => a.home);
        const r = Math.random();
        if (home && r < 0.55) return home;
        const v = s.view?.center;
        if (v && r < 0.85) {
          const near = s.areas
            .map((a) => ({ a, d: distanceKm(a.center, v) }))
            .filter((x) => x.d < 40)
            .sort((x, y) => x.d - y.d)[0];
          if (near) return near.a;
        }
        return pick(s.areas);
      };

      /** Après un saut dans le temps, on regarnit chaque zone (sans notifications). */
      const replenish = () => {
        if (get().seeding || live()) return;
        const now = nowSim();
        const added: RdvEvent[] = [];
        for (const area of get().areas) {
          const open = openEventsOf(area.id, now);
          const lives = open.filter((e) => e.kind === 'live').length;
          const ctx = areaCtx(area);
          for (let i = lives; i < 3; i++) added.push({ ...makeLiveEvent(ctx, now), areaId: area.id });
          for (let i = open.length - lives; i < 12; i++) added.push({ ...makePlannedEvent(ctx, now), areaId: area.id });
        }
        if (added.length) set((st) => ({ events: { ...st.events, ...Object.fromEntries(added.map((e) => [e.id, e])) } }));
      };

      const setClock = (clock: Clock) => {
        set({ clock });
        get().tick();
        replenish();
      };

      return {
        // — État sauvegardé —
        seededAt: 0,
        simOffset: 0,
        me: { name: 'Jo' },
        myPos: REGIONS[FALLBACK_REGION].home,
        posMode: 'auto',
        demoRegion: FALLBACK_REGION,
        areas: [],
        introSeen: false,
        events: {},
        notifs: [],
        simEnabled: true,
        filters: DEFAULT_FILTERS,
        mode: 'live',
        liveChatRead: {},
        alerts: {},
        liveAlerts: {},

        // — État d'interface —
        auth: null,
        loginOpen: false,
        liveLoading: false,
        demoEvents: {},
        demoNotifs: [],
        hydrated: false,
        clock: { anchorReal: Date.now(), anchorSim: Date.now(), speed: 1 },
        toasts: [],
        panel: null,
        selectedId: null,
        createOpen: false,
        createPreset: null,
        flyTarget: null,
        locating: false,
        seeding: false,
        view: null,
        chatOpen: false,
        editId: null,

        afterHydrate: () => {
          const s = get();
          const real = Date.now();
          const stale = !s.seededAt || real - s.seededAt > 12 * HOUR || !s.areas.length;
          const clockOffset = s.mode === 'live' || stale ? 0 : s.simOffset || 0;
          set({ clock: { anchorReal: real, anchorSim: real + clockOffset, speed: 1 } });
          // En mode réel, les données de la démo sont mises de côté.
          if (s.mode === 'live') set({ demoEvents: s.events, demoNotifs: s.notifs, events: {}, notifs: [] });
          useNow.setState({ now: nowSim() });
          set({ hydrated: true });

          // Compte Supabase : la session est restaurée (ou reçue via le lien e-mail).
          let first = true;
          supabase.auth.onAuthStateChange((_event, session) => {
            // Pas d'appel Supabase directement dans ce rappel (recommandation de la bibliothèque).
            setTimeout(() => {
              void applySession(session).then(() => {
                if (first && live() && !session) startLive();
                first = false;
              });
            }, 0);
          });

          if (s.mode === 'live') locateLive();
          else get().bootstrap();
        },

        setMode: (mode) => {
          const s = get();
          if (s.mode === mode) return;
          if (mode === 'live') {
            set({
              mode,
              demoEvents: s.events,
              demoNotifs: s.notifs,
              events: {},
              notifs: [],
              selectedId: null,
              panel: null,
              chatOpen: false,
              toasts: [],
              clock: { anchorReal: Date.now(), anchorSim: Date.now(), speed: 1 },
            });
            useNow.setState({ now: Date.now() });
            startLive();
            toast({ tone: 'success', title: 'Mode réel', body: 'Les vrais RDV, partagés avec tout le monde.' });
          } else {
            stopLive();
            set({
              mode,
              events: s.demoEvents,
              notifs: s.demoNotifs,
              demoEvents: {},
              demoNotifs: [],
              selectedId: null,
              panel: null,
              chatOpen: false,
              toasts: [],
            });
            if (!Object.keys(get().events).length) set({ areas: [], seededAt: 0 });
            get().bootstrap();
            toast({ tone: 'info', title: 'Mode démo', body: 'RDV et habitants simulés, pour présenter l’app.' });
          }
        },

        openLogin: () => set({ loginOpen: true }),
        closeLogin: () => set({ loginOpen: false }),
        signOut: async () => {
          await supabase.auth.signOut();
          set({ auth: null, panel: null, notifs: live() ? [] : get().notifs });
          toast({ tone: 'info', title: 'Tu es déconnecté·e' });
        },

        nowSim,

        /**
         * Appelé chaque seconde : confirmations J-1 / H-1, annulations automatiques,
         * passages en live, rappels, fins d'événements, rotation des séances régulières.
         */
        tick: () => {
          const s = get();
          const now = simNow(s.clock);
          useNow.setState({ now });
          // En mode réel, c'est la base qui gère confirmations et annulations.
          if (!s.hydrated || s.mode === 'live') return;

          let events = s.events;
          let changed = false;
          const notifs: NotifInput[] = [];
          const toasts: ToastInput[] = [];
          const put = (e: RdvEvent) => {
            if (!changed) {
              events = { ...events };
              changed = true;
            }
            events[e.id] = e;
          };
          const drop = (id: string) => {
            if (!changed) {
              events = { ...events };
              changed = true;
            }
            delete events[id];
          };

          for (const e0 of Object.values(s.events)) {
            let e = e0;
            const mine = isMine(e);
            const joined = isJoined(e);
            const label = quoted(e.title);

            if (e.cancelled) {
              if (!mine && !joined && now - e.cancelled.at > HOUR) drop(e.id);
              continue;
            }

            const t = timing(e, now);
            // Régulier sans plus aucune séance : rien à planifier.
            if (!Number.isFinite(t.start)) continue;

            // Nouvelle séance d'un événement régulier : les inscriptions repartent (sauf la tienne).
            if (e.kind === 'regular' && e.occurrenceKey !== t.start) {
              let occMap = e.occ;
              // Saut dans le temps par-dessus une séance dont la confirmation était en attente :
              // sans réponse, cette séance est annulée automatiquement.
              if (mine && e.occurrenceKey !== undefined && e.occurrenceKey < t.start) {
                const prevKey = String(e.occurrenceKey);
                const prev = e.occ[prevKey];
                if (prev && !prev.cancelled && (prev.j1 === 'pending' || prev.h1 === 'pending')) {
                  occMap = {
                    ...e.occ,
                    [prevKey]: {
                      ...prev,
                      j1: prev.j1 === 'pending' ? 'expired' : prev.j1,
                      h1: prev.h1 === 'pending' ? 'expired' : prev.h1,
                      cancelled: 'no-response',
                    },
                  };
                  notifs.push({
                    kind: 'cancel',
                    title: `La séance de ${label} (${fmtDay(e.occurrenceKey, now).toLowerCase()} ${fmtTime(e.occurrenceKey)}) a été annulée automatiquement`,
                    body: "Tu n'as pas répondu à la demande de confirmation.",
                    eventId: e.id,
                  });
                }
              }
              const fresh = mine ? [] : regularsFor(e);
              e = {
                ...e,
                occ: occMap,
                occurrenceKey: t.start,
                participants: joined ? ['me', ...fresh] : fresh,
                fullAt: undefined,
              };
              put(e);
            }

            const key = String(t.start);
            const occ: OccurrenceState = { ...(e.occ[key] ?? {}) };
            let occChanged = false;
            let cancelReason: CancelReason | null = null;

            // Annulation automatique : demandes de confirmation à l'organisateur (toi).
            // Les confirmations ne concernent que les RDV avec des inscrits (sinon personne à prévenir).
            const hasPeople = e.participants.some((p) => p !== 'me');
            if (mine && e.kind !== 'live') {
              if (
                occ.j1 === undefined &&
                hasPeople &&
                now >= t.start - DAY &&
                now < t.start - HOUR &&
                e.createdAt <= t.start - DAY
              ) {
                occ.j1 = 'pending';
                occChanged = true;
                notifs.push({
                  kind: 'confirm',
                  title: `Confirmes-tu ${label} ?`,
                  body: `Ton RDV a lieu ${fmtDay(t.start, now).toLowerCase()} à ${fmtTime(t.start)}. Sans réponse avant H-1, il sera annulé automatiquement.`,
                  eventId: e.id,
                  confirm: { eventId: e.id, occKey: key, stage: 'j1' },
                });
                toasts.push({
                  tone: 'brand',
                  title: 'Demande de confirmation (J-1)',
                  body: `Confirmes-tu ${label} ? Réponds depuis les notifications 🔔`,
                  eventId: e.id,
                });
              }
              if (occ.j1 === 'pending' && now >= t.start - HOUR) {
                occ.j1 = 'expired';
                occChanged = true;
                if (hasPeople) cancelReason = 'no-response';
              } else if (
                occ.h1 === undefined &&
                hasPeople &&
                now >= t.start - HOUR &&
                now < t.start &&
                e.createdAt <= t.start - HOUR
              ) {
                occ.h1 = 'pending';
                occChanged = true;
                notifs.push({
                  kind: 'confirm',
                  title: `Dernière confirmation : ${label}`,
                  body: `Ça commence à ${fmtTime(t.start)}. Sans réponse d'ici là, le RDV sera annulé.`,
                  eventId: e.id,
                  confirm: { eventId: e.id, occKey: key, stage: 'h1' },
                });
                toasts.push({
                  tone: 'brand',
                  title: 'Confirmation H-1',
                  body: `${label} commence dans 1 h. Tu confirmes ?`,
                  eventId: e.id,
                });
              }
              if (!cancelReason && occ.h1 === 'pending' && now >= t.start) {
                occ.h1 = 'expired';
                occChanged = true;
                if (hasPeople) cancelReason = 'no-response';
              }
            }

            // Organisateurs fictifs qui ne confirment pas.
            if (!mine && e.sim?.willCancel && e.kind !== 'live' && now < t.start) {
              const threshold = e.sim.willCancel === 'j1' ? t.start - DAY + 3 * HOUR : t.start - 45 * MIN;
              if (now >= threshold) cancelReason = 'organizer';
            }

            if (cancelReason) {
              const n = e.participants.filter((p) => p !== 'me').length;
              const series = e.kind === 'regular';
              const updated = cancelOccurrence(e, key, occ, cancelReason, now, 'occurrence');
              put(updated);
              const what = series
                ? `La séance de ${label} (${fmtDay(t.start, now).toLowerCase()} ${fmtTime(t.start)})`
                : label;
              if (mine) {
                notifs.push({
                  kind: 'cancel',
                  title: `${what} a été annulé${series ? 'e' : ''} automatiquement`,
                  body: `Tu n'as pas répondu à la demande de confirmation. ${plural(n, 'participant prévenu', 'participants prévenus')}.`,
                  eventId: e.id,
                });
                toasts.push({ tone: 'danger', title: `${label} annulé`, body: "Pas de réponse à la demande de confirmation.", eventId: e.id });
              } else if (joined) {
                notifs.push({
                  kind: 'cancel',
                  title: `${what} est annulé${series ? 'e' : ''}`,
                  body: `${orgName(e)} (orga) n'a pas confirmé sa présence. Désolé !`,
                  eventId: e.id,
                });
                toasts.push({ tone: 'danger', title: `${label} est annulé`, body: `${orgName(e)} n'a pas confirmé.`, eventId: e.id });
              }
              continue;
            }

            const phase = now < t.start ? 'upcoming' : now < t.end ? 'live' : 'ended';
            if (mine || joined) {
              if (phase === 'live' && e.kind !== 'live' && !occ.liveNotified) {
                occ.liveNotified = true;
                occChanged = true;
                notifs.push({
                  kind: 'live',
                  title: `${label} passe en live 🟢`,
                  body: mine
                    ? 'Ton RDV commence : il apparaît maintenant en vert sur la carte.'
                    : `C'est parti ! Rendez-vous ${e.place.label}.`,
                  eventId: e.id,
                });
                toasts.push({ tone: 'live', title: `${label} est en direct`, body: 'Il passe au vert sur la carte.', eventId: e.id });
              }
              if (joined && !mine && e.kind !== 'live' && !occ.reminderSent && now >= t.start - HOUR && now < t.start) {
                occ.reminderSent = true;
                occChanged = true;
                notifs.push({
                  kind: 'reminder',
                  title: `Rappel : ${label} dans 1 h`,
                  body: `${fmtTime(t.start)} · ${e.place.label}`,
                  eventId: e.id,
                });
              }
              if (phase === 'ended' && e.kind !== 'regular' && !occ.endedNotified) {
                occ.endedNotified = true;
                occChanged = true;
                notifs.push({
                  kind: 'ended',
                  title: `${label} est terminé`,
                  body: mine
                    ? `Merci d'avoir organisé ! ${plural(takenCount(e), 'personne a participé', 'personnes ont participé')}.`
                    : 'On espère que c’était top 🙌',
                  eventId: e.id,
                });
              }
            } else if (phase === 'ended' && now - t.end > 2 * HOUR) {
              drop(e.id);
              continue;
            }

            if (occChanged) put({ ...e, occ: { ...e.occ, [key]: occ } });
          }

          // Alertes « place libre » : une place s'est libérée dans un RDV complet suivi.
          let alerts = s.alerts;
          for (const id of Object.keys(s.alerts)) {
            const e = events[id];
            if (e && isActive(e, now) && isFull(e)) continue;
            if (alerts === s.alerts) alerts = { ...s.alerts };
            delete alerts[id];
            if (e && isActive(e, now)) {
              notifs.push({
                kind: 'spot',
                title: 'Une place s’est libérée ! 🎉',
                body: `${quoted(e.title)} : inscris-toi vite, premier arrivé, premier servi.`,
                eventId: id,
              });
              toasts.unshift({ tone: 'success', title: 'Une place s’est libérée ! 🎉', body: `${quoted(e.title)} : fonce !`, eventId: id });
            }
          }
          if (alerts !== s.alerts) set({ alerts });

          if (changed) set({ events });
          notify(notifs, now);
          toasts.slice(0, 3).forEach(toast);
        },

        // ——————————————————— Interface ———————————————————

        select: (id, opts) => {
          set({ selectedId: id, chatOpen: false });
          if (id && opts?.fly) {
            const e = get().events[id];
            if (e) get().flyTo(e.place, undefined, true);
          }
        },
        togglePanel: (p) =>
          set((s) => ({ panel: s.panel === p && !s.selectedId ? null : p, selectedId: null, chatOpen: false })),
        closeDrawer: () => set({ panel: null, selectedId: null, chatOpen: false }),

        // ——————————————————— Discussion ———————————————————

        openChat: (id) => {
          set({ selectedId: id, chatOpen: true });
          const e = get().events[id];
          if (live() && e && get().auth && (isMine(e) || isJoined(e))) {
            void api
              .fetchMessages(id, myId())
              .then((chat) => {
                const cur = get().events[id];
                if (cur) patchEvent({ ...cur, chat });
                get().markChatRead(id);
              })
              .catch(liveFail);
            return;
          }
          get().markChatRead(id);
        },
        closeChat: () => set({ chatOpen: false }),
        markChatRead: (id) => {
          const e = get().events[id];
          if (!e) return;
          if (live()) {
            const at = Date.now();
            set((s) => ({ liveChatRead: { ...s.liveChatRead, [id]: at } }));
            if (unreadCount(e) > 0 || !e.chatReadAt) patchEvent({ ...e, chatReadAt: at });
            return;
          }
          if (unreadCount(e) > 0) patchEvent({ ...e, chatReadAt: nowSim() });
        },
        sendMessage: (id, text) => {
          const e = get().events[id];
          const body = text.trim();
          if (!e || !body || !(isMine(e) || isJoined(e))) return;
          if (live()) {
            const uidNow = myId();
            if (!uidNow) return void needAuth();
            void api
              .sendMessage(id, body, uidNow)
              .then((m) => {
                const cur = get().events[id];
                if (cur && !cur.chat?.some((x) => x.id === m.id)) patchEvent({ ...cur, chat: [...(cur.chat ?? []), m] });
                get().markChatRead(id);
              })
              .catch(liveFail);
            return;
          }
          const now = nowSim();
          patchEvent({ ...e, chat: [...(e.chat ?? []), { id: uid('c'), from: 'me', text: body, at: now }], chatReadAt: now });
          if (!get().simEnabled) return;
          // Quelqu'un répond au bout de quelques secondes (parfois deux personnes).
          const answer = (delay: number, follow: boolean) =>
            setTimeout(() => {
              const cur = get().events[id];
              if (!cur) return;
              const r = follow ? ambientMessage(cur) : replyTo(body, cur, nowSim(), get().me.name);
              if (r) postChat(id, r.from, r.text);
            }, delay);
          answer(rand(2000, 4500), false);
          if (chance(0.3)) answer(rand(7000, 12000), true);
        },
        simChat: () => {
          const now = nowSim();
          const mineOrJoined = Object.values(get().events).filter(
            (e) => (isMine(e) || isJoined(e)) && isActive(e, now) && chatMembers(e).length > 0,
          );
          if (!mineOrJoined.length) return;
          const e = pick(mineOrJoined);
          const r = ambientMessage(e);
          if (r) postChat(e.id, r.from, r.text);
        },
        openCreate: (preset) => {
          if (live() && needAuth()) return;
          set({ createOpen: true, createPreset: preset ?? null, editId: null });
        },
        closeCreate: () => set({ createOpen: false, createPreset: null, editId: null }),
        openEdit: (id) => {
          const e = get().events[id];
          if (!e || !isMine(e) || e.cancelled) return;
          set({ createOpen: true, createPreset: null, editId: id });
        },
        toggleAlert: (id) => {
          const e = get().events[id];
          if (!e) return;
          if (live()) {
            const uidNow = myId();
            if (!uidNow) return void needAuth();
            const on = !get().liveAlerts[id];
            set((s) => ({ liveAlerts: { ...s.liveAlerts, [id]: on } }));
            void (on ? api.addAlert(id, uidNow) : api.removeAlert(id, uidNow))
              .then(() =>
                toast(
                  on
                    ? { tone: 'success', title: '🔔 Alerte activée', body: `Tu seras prévenu dès qu’une place se libère dans ${quoted(e.title)}.` }
                    : { tone: 'info', title: 'Alerte désactivée' },
                ),
              )
              .catch((err) => {
                set((s) => ({ liveAlerts: { ...s.liveAlerts, [id]: !on } }));
                liveFail(err);
              });
            return;
          }
          const on = !get().alerts[id];
          set((s) => {
            const alerts = { ...s.alerts };
            if (on) alerts[id] = true;
            else delete alerts[id];
            return { alerts };
          });
          toast(
            on
              ? { tone: 'success', title: '🔔 Alerte activée', body: `Tu seras prévenu dès qu’une place se libère dans ${quoted(e.title)}.` }
              : { tone: 'info', title: 'Alerte désactivée' },
          );
        },
        flyTo: (p, zoom, offset) =>
          set((s) => ({ flyTarget: { lat: p.lat, lng: p.lng, zoom, offset, key: (s.flyTarget?.key ?? 0) + 1 } })),
        setFilters: (f) => set((s) => ({ filters: { ...s.filters, ...f } })),
        resetFilters: () => set((s) => ({ filters: { ...DEFAULT_FILTERS, hideFull: s.filters.hideFull } })),
        setView: (view) => set({ view }),
        toast,
        dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
        markAllRead: () => {
          const hadUnread = get().notifs.some((n) => !n.read);
          set((s) => (hadUnread ? { notifs: s.notifs.map((n) => (n.read ? n : { ...n, read: true })) } : s));
          const uidNow = myId();
          if (hadUnread && live() && uidNow) void api.markNotificationsRead(uidNow);
        },
        setMeName: (name) => {
          set({ me: { name } });
          const a = get().auth;
          if (!live() || !a || !name.trim()) return;
          // Enregistré dans le profil après une courte pause dans la frappe.
          clearTimeout(nameTimer);
          nameTimer = setTimeout(() => {
            void api
              .updateProfileName(a.id, name.trim().slice(0, 40))
              .then(() => set((s) => ({ auth: s.auth ? { ...s.auth, name: name.trim() } : s.auth })))
              .catch(liveFail);
          }, 800);
        },
        dismissIntro: () => set({ introSeen: true }),

        // ——————————————————— Événements ———————————————————

        createEvent: (d) => {
          if (live()) {
            const uidNow = myId();
            if (!uidNow) return void needAuth();
            toast({ tone: 'info', title: 'Publication en cours…' });
            void api
              .createEvent(d, uidNow)
              .then(async (id) => {
                await refreshLive(id);
                set({ createOpen: false, createPreset: null, panel: null, selectedId: id, chatOpen: false });
                get().flyTo(d.place, 16, true);
                toast({ tone: 'success', title: 'RDV publié ! 🎉', body: 'Il est visible par tout le monde sur la carte.', eventId: id });
              })
              .catch(liveFail);
            return;
          }
          const now = nowSim();
          const e: RdvEvent = {
            id: uid('e'),
            kind: d.kind,
            title: d.title.trim(),
            emoji: CATEGORIES[d.category].emoji,
            category: d.category,
            description: d.description.trim(),
            capacity: d.capacity,
            alreadyPresent: d.alreadyPresent,
            participants: [],
            place: { ...d.place, label: d.place.label.trim() },
            startAt: d.kind === 'live' ? now : d.kind === 'event' ? d.startAt : undefined,
            recurrence: d.kind === 'regular' ? d.recurrence : undefined,
            durationMin: d.durationMin,
            organizerId: 'me',
            createdAt: now,
            occ: {},
            media: d.media,
          };
          if (e.kind === 'regular') e.occurrenceKey = timing(e, now).start;

          const s = get();
          // Si les filtres actifs masquent le nouveau RDV, on les réinitialise.
          const filters = matchesFilters(e, s.filters, now) ? s.filters : DEFAULT_FILTERS;
          set({ events: { ...s.events, [e.id]: e }, createOpen: false, createPreset: null, panel: null, selectedId: e.id, filters });
          get().flyTo(e.place, 16, true);

          const missing = remainingSpots(e);
          const t = timing(e, now);
          toast({
            tone: e.kind === 'live' ? 'live' : 'success',
            title: 'RDV publié ! 🎉',
            body:
              e.kind === 'live'
                ? `Ton live est en vert sur la carte. Il manque ${plural(missing, 'personne')}.`
                : `Les gens du coin peuvent le rejoindre. Il manque ${plural(missing, 'personne')}.`,
            eventId: e.id,
          });
          notify([
            {
              kind: 'info',
              title: `Ton RDV ${quoted(e.title)} est en ligne`,
              body:
                e.kind === 'live'
                  ? `Il est visible en vert jusqu'à ${fmtTime(t.end)}. Une fois complet, il s'affichera « Complet ».`
                  : `Si des personnes s'inscrivent, tu devras confirmer 24 h puis 1 h avant (${fmtDay(t.start, now).toLowerCase()} à ${fmtTime(t.start)}). Sans réponse, il serait annulé pour ne pas les faire venir pour rien.`,
              eventId: e.id,
            },
          ]);
          if (s.simEnabled) {
            setTimeout(() => get().simJoin(e.id), rand(2500, 4000));
            setTimeout(() => get().simJoin(e.id), rand(7000, 10000));
          }
        },

        updateEvent: (id, d) => {
          const e = get().events[id];
          if (!e || !isMine(e)) return;
          const others = e.participants.filter((p) => p !== 'me').length;
          const done: ToastInput = {
            tone: 'success',
            title: 'RDV modifié ✏️',
            body: others ? `${plural(others, 'participant prévenu', 'participants prévenus')}.` : 'Les modifications sont en ligne.',
            eventId: id,
          };
          if (live()) {
            const uidNow = myId();
            if (!uidNow) return void needAuth();
            void api
              .updateEvent(id, d, uidNow, e)
              .then(async () => {
                await refreshLive(id);
                set({ createOpen: false, editId: null });
                toast(done);
              })
              .catch(liveFail);
            return;
          }
          const now = nowSim();
          const updated: RdvEvent = {
            ...e,
            kind: d.kind,
            title: d.title.trim(),
            // On garde l'emoji choisi (ex. 🐺) si la catégorie ne change pas.
            emoji: d.category === e.category ? e.emoji : CATEGORIES[d.category].emoji,
            category: d.category,
            description: d.description.trim(),
            capacity: d.capacity,
            alreadyPresent: d.alreadyPresent,
            place: { ...d.place, label: d.place.label.trim() },
            startAt: d.kind === 'live' ? (e.kind === 'live' ? e.startAt : now) : d.kind === 'event' ? d.startAt : undefined,
            recurrence: d.kind === 'regular' ? d.recurrence : undefined,
            durationMin: d.durationMin,
            media: d.media,
            fullAt: undefined,
          };
          if (updated.kind === 'regular') updated.occurrenceKey = timing(updated, now).start;
          patchEvent(updated);
          set({ createOpen: false, editId: null });
          toast(done);
        },

        join: (id) => {
          const e = get().events[id];
          const now = nowSim();
          if (!e || isMine(e) || isJoined(e) || isFull(e) || !isActive(e, now)) return;
          if (live()) {
            if (needAuth()) return;
            liveAction(id, () => api.joinEvent(id), {
              tone: 'success',
              title: `Tu participes à ${quoted(e.title)}`,
              body: 'L’organisateur est prévenu. La discussion est ouverte !',
              eventId: id,
            });
            return;
          }
          const becameFull = remainingSpots(e) === 1;
          patchEvent({ ...e, participants: [...e.participants, 'me'], fullAt: becameFull ? Date.now() : e.fullAt });

          const t = timing(e, now);
          const when = phaseOf(e, now) === 'live' ? 'maintenant' : `${fmtDay(t.start, now).toLowerCase()} à ${fmtTime(t.start)}`;
          toast(
            becameFull
              ? { tone: 'success', title: 'Tu as eu la dernière place ! 🎉', body: `${quoted(e.title)} est maintenant complet.`, eventId: id }
              : { tone: 'success', title: `Tu participes à ${quoted(e.title)}`, body: `Rendez-vous ${when} · ${e.place.label}` },
          );
          notify([
            {
              kind: 'success',
              title: `Inscription confirmée : ${quoted(e.title)}`,
              body: `Rendez-vous ${when} · ${e.place.label}. ${orgName(e)} est au courant.`,
              eventId: id,
            },
          ]);

          if (get().simEnabled) {
            const org = e.organizerId;
            setTimeout(() => {
              const cur = get().events[id];
              if (!cur || !isJoined(cur)) return;
              postChat(id, org, pick(WELCOME_MESSAGES));
            }, rand(2500, 5000));
          }
        },

        leave: (id) => {
          const e = get().events[id];
          if (!e || !isJoined(e)) return;
          if (live()) {
            liveAction(id, () => api.leaveEvent(id), {
              tone: 'warn',
              title: `Désinscription de ${quoted(e.title)}`,
              body: 'L’organisateur et les participants ont été prévenus.',
            });
            return;
          }
          const wasFull = isFull(e);
          patchEvent({ ...e, participants: e.participants.filter((p) => p !== 'me'), fullAt: undefined });
          const others = e.participants.filter((p) => p !== 'me').length;
          const who = `${orgName(e)} (orga) et ${plural(others, 'participant')}`;
          toast({
            tone: 'warn',
            title: `Désinscription de ${quoted(e.title)}`,
            body: `Notification envoyée à ${who}.${wasFull ? ' Une place se libère.' : ''}`,
          });
          notify([{ kind: 'leave', title: `Tu t’es retiré·e de ${quoted(e.title)}`, body: `${who} ont été prévenus.`, eventId: id }]);
        },

        cancelEvent: (id, scope = 'series') => {
          const e = get().events[id];
          const now = nowSim();
          if (!e || !isMine(e) || e.cancelled) return;
          if (live()) {
            liveAction(id, () => api.cancelEvent(id, scope), {
              tone: 'danger',
              title: e.kind === 'regular' && scope === 'occurrence' ? 'Séance annulée' : `${quoted(e.title)} est annulé`,
              body: 'Les participants ont été prévenus.',
              eventId: id,
            });
            return;
          }
          const t = timing(e, now);
          const key = String(t.start);
          const n = e.participants.length;
          const updated = cancelOccurrence(e, key, { ...(e.occ[key] ?? {}) }, 'manual', now, scope);
          patchEvent(updated);
          const prevenus = plural(n, 'participant prévenu', 'participants prévenus');
          if (e.kind === 'regular' && scope === 'occurrence') {
            const next = timing(updated, now).start;
            const title = `Séance annulée (${fmtDay(t.start, now).toLowerCase()} ${fmtTime(t.start)})`;
            const body = `${prevenus}. Prochaine séance : ${fmtDay(next, now).toLowerCase()} à ${fmtTime(next)}.`;
            toast({ tone: 'warn', title, body, eventId: id });
            notify([{ kind: 'cancel', title: `${quoted(e.title)} · ${title.toLowerCase()}`, body, eventId: id }]);
          } else {
            toast({ tone: 'danger', title: `${quoted(e.title)} est annulé`, body: `${prevenus}.`, eventId: id });
            notify([{ kind: 'cancel', title: `Tu as annulé ${quoted(e.title)}`, body: `${prevenus}.`, eventId: id }]);
          }
        },

        respondConfirm: (id, occKey, stage, yes) => {
          const e = get().events[id];
          const now = nowSim();
          if (!e || e.cancelled) return;
          const occ: OccurrenceState = { ...(e.occ[occKey] ?? {}) };
          if (occ[stage] !== 'pending') return;
          if (live()) {
            liveAction(
              id,
              () => api.respondConfirmation(id, occKey, stage, yes),
              yes
                ? { tone: 'success', title: 'RDV confirmé ✅', body: `${quoted(e.title)} est maintenu.`, eventId: id }
                : { tone: 'danger', title: `${quoted(e.title)} annulé`, body: 'Les participants ont été prévenus.', eventId: id },
            );
            return;
          }
          if (String(timing(e, now).start) !== occKey) {
            occ[stage] = 'expired';
            patchEvent({ ...e, occ: { ...e.occ, [occKey]: occ } });
            toast({ tone: 'info', title: 'Cette demande a expiré' });
            return;
          }
          if (yes) {
            occ[stage] = 'yes';
            patchEvent({ ...e, occ: { ...e.occ, [occKey]: occ } });
            toast({ tone: 'success', title: 'RDV confirmé ✅', body: `${quoted(e.title)} est maintenu.`, eventId: id });
            notify([
              {
                kind: 'success',
                title: `${quoted(e.title)} confirmé`,
                body: stage === 'j1' ? 'Une dernière confirmation te sera demandée 1 h avant.' : 'Bon RDV ! 🙌',
                eventId: id,
              },
            ]);
          } else {
            occ[stage] = 'no';
            const n = e.participants.length;
            patchEvent(cancelOccurrence(e, occKey, occ, 'declined', now, 'occurrence'));
            const prevenus = plural(n, 'participant prévenu', 'participants prévenus');
            toast({ tone: 'danger', title: `${quoted(e.title)} annulé`, body: `${prevenus}.`, eventId: id });
            notify([{ kind: 'cancel', title: `${quoted(e.title)} annulé`, body: `Tu as répondu « non » à la confirmation. ${prevenus}.`, eventId: id }]);
          }
        },

        // ——————————————————— Simulation ———————————————————

        setSimEnabled: (on) => set({ simEnabled: on }),

        /** Un habitant fictif rejoint un RDV (en priorité les tiens). */
        simJoin: (targetId) => {
          const s = get();
          const now = nowSim();
          let target = targetId ? s.events[targetId] : undefined;
          if (!targetId) {
            const active = Object.values(s.events).filter(
              (e) =>
                isActive(e, now) &&
                !isFull(e) &&
                (distanceKm(s.myPos, e.place) <= 60 || (!!s.view && inBounds(e.place, s.view.bounds))),
            );
            // Tes RDV tout juste créés se remplissent vite (effet démo) ; les plus anciens, tranquillement.
            const mineOpen = active.filter(isMine);
            const fresh = mineOpen.filter((e) => now - e.createdAt < 15 * MIN);
            if (fresh.length && chance(0.7)) target = pick(fresh);
            else if (mineOpen.length && chance(0.12)) target = pick(mineOpen);
            else {
              // On évite de vider la carte trop vite : remplir la dernière place reste plus rare.
              const others = active.filter((e) => !isMine(e) && (remainingSpots(e) > 1 || chance(0.3)));
              if (others.length) target = pick(others);
            }
          }
          if (!target || !isActive(target, now) || isFull(target)) return;
          const e = target;
          const candidates = PEOPLE.filter((p) => p.id !== e.organizerId && !e.participants.includes(p.id));
          if (!candidates.length) return;
          const person = pick(candidates);
          const becameFull = remainingSpots(e) === 1;
          const updated: RdvEvent = {
            ...e,
            participants: [...e.participants, person.id],
            fullAt: becameFull ? Date.now() : e.fullAt,
          };
          patchEvent(updated);

          const label = quoted(e.title);
          if (isMine(e) && chance(0.35)) setTimeout(() => postChat(e.id, person.id, greeting()), rand(1500, 4000));
          if (isMine(e)) {
            const rem = remainingSpots(updated);
            notify([
              {
                kind: 'join',
                title: `${person.firstName} a rejoint ${label}`,
                body: `${takenCount(updated)}/${updated.capacity} · ${becameFull ? 'complet !' : plural(rem, 'place restante', 'places restantes')}`,
                eventId: e.id,
                personId: person.id,
              },
            ]);
            if (becameFull) {
              notify([
                {
                  kind: 'full',
                  title: `${label} est complet 🎉`,
                  body: 'Il s’affiche « Complet » sur la carte. Tous les participants ont été prévenus.',
                  eventId: e.id,
                },
              ]);
              toast({ tone: 'success', title: `${label} est complet ! 🎉`, body: 'Toutes les places sont prises 🙌', eventId: e.id });
            } else {
              toast({ tone: 'info', title: `${person.firstName} a rejoint ton RDV`, body: `${label} · ${plural(rem, 'place restante', 'places restantes')}`, eventId: e.id });
            }
          } else if (isJoined(e) && becameFull) {
            notify([{ kind: 'full', title: `${label} est complet`, body: 'Tu as eu ta place à temps 😉', eventId: e.id }]);
          }
        },

        /** Un habitant fictif se désinscrit (notification à l'orga et aux participants). */
        simLeave: (force) => {
          const s = get();
          const now = nowSim();
          const withSims = (e: RdvEvent) => e.participants.some((p) => p !== 'me');
          // RDV complets que tu surveilles : parfois quelqu'un se désiste (l'alerte part au tick suivant).
          const watched = Object.values(s.events).filter(
            (e) => s.alerts[e.id] && isActive(e, now) && isFull(e) && withSims(e),
          );
          if (watched.length && (force || chance(0.5))) {
            const w = pick(watched);
            const pid = pick(w.participants.filter((p) => p !== 'me'));
            patchEvent({ ...w, participants: w.participants.filter((p) => p !== pid), fullAt: undefined });
            return;
          }
          const involved = Object.values(s.events).filter(
            (e) => isActive(e, now) && (isMine(e) || isJoined(e)) && withSims(e),
          );
          if (!involved.length) {
            if (!force) return;
            const others = Object.values(s.events).filter((e) => isActive(e, now) && withSims(e));
            if (!others.length) return;
            const e = pick(others);
            const pid = pick(e.participants.filter((p) => p !== 'me'));
            patchEvent({ ...e, participants: e.participants.filter((p) => p !== pid), fullAt: undefined });
            toast({ tone: 'warn', title: `${firstNameOf(pid)} s'est désinscrit·e de ${quoted(e.title)}`, body: 'L’orga et les participants ont été prévenus.', eventId: e.id });
            return;
          }
          const e = pick(involved);
          const pid = pick(e.participants.filter((p) => p !== 'me'));
          const wasFull = isFull(e);
          const updated = { ...e, participants: e.participants.filter((p) => p !== pid), fullAt: undefined };
          patchEvent(updated);
          const rem = remainingSpots(updated);
          const body = wasFull
            ? 'Une place se libère : le RDV n’est plus complet.'
            : `${plural(rem, 'place restante', 'places restantes')}.${isMine(e) ? '' : ' L’orga et les participants ont été prévenus.'}`;
          notify([
            {
              kind: 'leave',
              title: `${firstNameOf(pid)} a annulé sa participation à ${quoted(e.title)}`,
              body,
              eventId: e.id,
              personId: pid,
            },
          ]);
          toast({ tone: 'warn', title: `${firstNameOf(pid)} s'est désinscrit·e`, body: `${quoted(e.title)} · ${body}`, eventId: e.id });
        },

        /** Un habitant fictif lance un live (surtout près de toi, parfois dans la zone regardée). */
        spawnLive: (force) => {
          const s = get();
          const now = nowSim();
          const area = force ? homeArea() ?? pickArea() : pickArea();
          if (!area || s.seeding) return;
          const lives = openEventsOf(area.id, now).filter((e) => e.kind === 'live');
          if (!force && lives.length >= 6) return;
          const e: RdvEvent = { ...makeLiveEvent(areaCtx(area), now), areaId: area.id };
          patchEvent(e);
          const km = distanceKm(s.myPos, e.place);
          // On ne prévient que pour les lives près de toi.
          if (km > 25) return;
          const dist = fmtDistance(km);
          const missing = remainingSpots(e);
          notify([
            {
              kind: 'live',
              title: `Nouveau live à ${dist} : ${e.title}`,
              body: `${e.place.label} · il manque ${plural(missing, 'personne')}`,
              eventId: e.id,
            },
          ]);
          toast({
            tone: 'live',
            title: `🟢 Live à ${dist} : ${e.title}`,
            body: `${firstNameOf(e.organizerId)} cherche ${plural(missing, 'personne')} · ${e.place.label}`,
            eventId: e.id,
          });
        },

        /** Garde un stock d'événements planifiés dans chaque zone. */
        spawnPlanned: () => {
          const now = nowSim();
          const area = pickArea();
          if (!area || get().seeding) return;
          const planned = openEventsOf(area.id, now).filter((e) => e.kind !== 'live');
          if (planned.length >= 16) return;
          patchEvent({ ...makePlannedEvent(areaCtx(area), now), areaId: area.id });
        },

        jump: (ms) => setClock({ anchorReal: Date.now(), anchorSim: nowSim() + ms, speed: get().clock.speed }),
        jumpTo: (ts) => setClock({ anchorReal: Date.now(), anchorSim: ts, speed: get().clock.speed }),
        setSpeed: (speed) => setClock({ anchorReal: Date.now(), anchorSim: nowSim(), speed }),
        resetClock: () => setClock({ anchorReal: Date.now(), anchorSim: Date.now(), speed: 1 }),

        resetDemo: () => {
          const real = Date.now();
          seedToken++;
          set({
            clock: { anchorReal: real, anchorSim: real, speed: 1 },
            filters: DEFAULT_FILTERS,
            selectedId: null,
            panel: null,
            simEnabled: true,
            toasts: [],
            events: {},
            areas: [],
            notifs: [],
            seededAt: real,
            seeding: false,
          });
          useNow.setState({ now: real });
          ensureCityAreas();
          const pos = get().myPos;
          get().flyTo(pos, 14);
          void get()
            .setHome(pos)
            .then(() => toast({ tone: 'info', title: 'Démo réinitialisée', body: 'Nouveaux RDV générés.' }));
        },

        // ——————————————————— Position ———————————————————

        bootstrap: () => {
          // Lien direct vers une ville de démo : …/rdv/?ville=montreal
          if (typeof window !== 'undefined') {
            const url = new URL(window.location.href);
            const forced = parseRegion(url.searchParams.get('ville'));
            if (forced) {
              url.searchParams.delete('ville');
              window.history.replaceState(null, '', url.pathname + url.search + url.hash);
              get().useDemoPosition(forced);
              return;
            }
          }

          const s = get();
          const stale = !s.seededAt || Date.now() - s.seededAt > 12 * HOUR || !s.areas.length;
          if (stale) {
            // Monde neuf (on garde seulement les RDV que tu as créés).
            set((st) => ({
              areas: [],
              seededAt: Date.now(),
              events: Object.fromEntries(Object.entries(st.events).filter(([, e]) => isMine(e) && !e.areaId)),
            }));
          }
          // Grenoble et Montréal sont toujours peuplées.
          ensureCityAreas();

          if (s.posMode === 'demo') {
            void get().setHome(REGIONS[s.demoRegion].home);
            return;
          }

          // Sans réponse à la demande de position (fenêtre ignorée…), on n'attend pas indéfiniment.
          const fallback = setTimeout(() => {
            if (!homeArea()) void get().setHome(get().myPos);
          }, 12_000);

          void requestPosition().then(async (p) => {
            clearTimeout(fallback);
            if (!p) {
              if (!homeArea()) {
                await get().setHome(get().myPos);
                const city = regionInCity(get().myPos);
                toast({
                  tone: 'info',
                  title: 'Position non disponible',
                  body: `Tu es placé ${city ? `à ${city.name}` : 'à ta dernière position connue'}. Autorise la géolocalisation pour voir des RDV autour de toi.`,
                });
              }
              return;
            }
            const before = homeArea();
            await get().setHome(p);
            if (before && homeArea()?.id !== before.id) {
              toast({ tone: 'info', title: '📍 Nouvelle position', body: 'Des RDV ont été générés autour de toi.' });
            }
            get().flyTo(p, 14);
          });
        },

        setHome: async (p) => {
          const token = ++seedToken;
          const pos: Place = { lat: p.lat, lng: p.lng, label: p.label ?? 'Ma position' };
          set({ myPos: pos });
          const current = homeArea();
          if (current && distanceKm(current.center, pos) < RESEED_DISTANCE_KM) return;

          // L'ancienne zone « chez toi » : une ville redevient une zone d'arrière-plan, le reste disparaît.
          if (current) {
            if (current.city) fillArea({ ...current, home: false });
            else dropArea(current.id);
          }

          const city = regionInCity(pos);
          if (city) {
            fillArea({ id: `city-${city.id}`, center: city.home, label: city.name, home: true, city: city.id, places: null });
            return;
          }
          // Un lieu déjà exploré tout près devient « chez toi ».
          const explored = get().areas.find((a) => !a.city && distanceKm(a.center, pos) < RESEED_DISTANCE_KM);
          if (explored?.places) {
            fillArea({ ...explored, home: true, label: 'Autour de toi' });
            return;
          }

          set({ seeding: true });
          try {
            const pool = await fetchPlacePool(pos);
            if (token !== seedToken) return;
            if (explored) dropArea(explored.id);
            fillArea({ id: uid('area'), center: { lat: pos.lat, lng: pos.lng }, label: 'Autour de toi', home: true, city: null, places: pool?.places ?? null });
          } finally {
            if (token === seedToken) set({ seeding: false });
          }
        },

        exploreAt: async (p, zoom = 13) => {
          get().flyTo(p, zoom);
          // Mode réel : on montre les vrais RDV du lieu, sans en inventer.
          if (live()) return;
          const now = nowSim();
          const busy = Object.values(get().events).some((e) => isActive(e, now) && distanceKm(e.place, p) < 8);
          if (busy || regionInCity(p)) return;

          const token = ++seedToken;
          set({ seeding: true });
          try {
            const pool = await fetchPlacePool(p);
            if (token !== seedToken) return;
            fillArea({ id: uid('area'), center: { lat: p.lat, lng: p.lng }, label: p.label, home: false, city: null, places: pool?.places ?? null });
            // On garde au plus 4 lieux explorés (les plus anciens disparaissent).
            const explored = get().areas.filter((a) => !a.city && !a.home);
            explored.slice(0, Math.max(0, explored.length - 4)).forEach((a) => dropArea(a.id));
            toast({ tone: 'info', title: `RDV de démo autour de ${p.label}`, body: 'Des habitants simulés y organisent aussi des RDV.' });
          } finally {
            if (token === seedToken) set({ seeding: false });
          }
        },

        useRealPosition: () => {
          set({ locating: true });
          void requestPosition(true).then(async (p) => {
            if (!p) {
              set({ locating: false });
              toast({
                tone: 'danger',
                title: 'Géolocalisation impossible',
                body: 'Autorise l’accès à ta position dans le navigateur, puis réessaie.',
              });
              return;
            }
            set({ posMode: 'auto' });
            get().flyTo(p, 14);
            const before = homeArea()?.id;
            await get().setHome(p);
            toast(
              homeArea()?.id !== before
                ? { tone: 'success', title: '📍 RDV générés autour de toi', body: 'Avec les vrais lieux de ton quartier.' }
                : { tone: 'success', title: '📍 Position mise à jour' },
            );
            set({ locating: false });
          });
        },

        useDemoPosition: (regionId) => {
          const home = REGIONS[regionId].home;
          set({ posMode: 'demo', demoRegion: regionId });
          get().flyTo(home, 14);
          void get().setHome(home);
        },
      };
    },
    {
      name: 'rdv-demo',
      version: 5,
      storage: createIdbStorage<PersistedState>(),
      partialize: (s): PersistedState => ({
        seededAt: s.seededAt,
        simOffset: s.mode === 'live' ? 0 : simNow(s.clock) - Date.now(),
        me: s.me,
        myPos: s.myPos,
        posMode: s.posMode,
        demoRegion: s.demoRegion,
        areas: s.areas,
        introSeen: s.introSeen,
        // On ne sauvegarde que la démo : en mode réel, les données vivent dans Supabase.
        events: s.mode === 'live' ? s.demoEvents : s.events,
        notifs: s.mode === 'live' ? s.demoNotifs : s.notifs,
        simEnabled: s.simEnabled,
        filters: s.filters,
        mode: s.mode,
        liveChatRead: s.liveChatRead,
        alerts: s.alerts,
      }),
      // Ancienne version : on garde le prénom et l'accueil, et on repart d'une démo neuve
      // (géolocalisée par défaut).
      migrate: (persisted) => {
        const old = (persisted ?? {}) as Partial<PersistedState>;
        const kept: Partial<PersistedState> = {};
        if (old.me) kept.me = old.me;
        if (old.introSeen) kept.introSeen = old.introSeen;
        return kept as PersistedState;
      },
      onRehydrateStorage: () => (state) => {
        (state ?? useStore.getState()).afterHydrate();
      },
    },
  ),
);

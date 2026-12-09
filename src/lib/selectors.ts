import type { Filters, LatLng, MapViewState, RdvEvent } from '../types';
import { displayKind, isActive, isFull } from './status';

export const DEFAULT_FILTERS: Filters = { kinds: [], categories: [], hideFull: false };

export function matchesFilters(e: RdvEvent, f: Filters, now: number): boolean {
  if (f.kinds.length && !f.kinds.includes(displayKind(e, now))) return false;
  if (f.categories.length && !f.categories.includes(e.category)) return false;
  return true;
}

export interface MapItem {
  e: RdvEvent;
  full: boolean;
  /** Vient de devenir complet : petite animation sur l'épingle. */
  justFilled: boolean;
}

const FILLED_ANIMATION_MS = 2500;

/** Événements affichés sur la carte : actifs et correspondant aux filtres (complets en gris). */
export function mapItems(events: Record<string, RdvEvent>, f: Filters, now: number, realNow: number): MapItem[] {
  const out: MapItem[] = [];
  for (const e of Object.values(events)) {
    if (!isActive(e, now)) continue;
    const full = isFull(e);
    if (full && f.hideFull) continue;
    if (!matchesFilters(e, f, now)) continue;
    const justFilled = full && realNow > 0 && !!e.fullAt && realNow - e.fullAt < FILLED_ANIMATION_MS;
    out.push({ e, full, justFilled });
  }
  return out;
}

export const inBounds = (p: LatLng, b: MapViewState['bounds']) =>
  p.lat >= b[0] && p.lat <= b[2] && p.lng >= b[1] && p.lng <= b[3];

/** RDV visibles dans la zone affichée (pour la liste et le compteur). */
export function itemsInView(
  events: Record<string, RdvEvent>,
  f: Filters,
  view: MapViewState | null,
  now: number,
): RdvEvent[] {
  const all = mapItems(events, f, now, 0).map((i) => i.e);
  return view ? all.filter((e) => inBounds(e.place, view.bounds)) : all;
}

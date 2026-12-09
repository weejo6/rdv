import { useMemo } from 'react';
import { Bell, Eye, EyeOff, List } from 'lucide-react';
import type { CategoryId, EventKind } from '../types';
import { useStore } from '../store/store';
import { useNow } from '../store/now';
import { CATEGORIES, CATEGORY_ORDER, KINDS, KIND_ORDER } from '../lib/categories';
import { itemsInView } from '../lib/selectors';
import { Avatar, Logo, cssVars } from './ui';
import { SearchBox } from './SearchBox';

export function TopBar() {
  const filters = useStore((s) => s.filters);
  const setFilters = useStore((s) => s.setFilters);
  const resetFilters = useStore((s) => s.resetFilters);
  const panel = useStore((s) => s.panel);
  const togglePanel = useStore((s) => s.togglePanel);
  const notifs = useStore((s) => s.notifs);
  const events = useStore((s) => s.events);
  const view = useStore((s) => s.view);
  const now = useNow((s) => s.now);

  const unread = useMemo(() => notifs.filter((n) => !n.read).length, [notifs]);
  const count = useMemo(() => itemsInView(events, filters, view, now).length, [events, filters, view, now]);

  const toggleKind = (k: EventKind) =>
    setFilters({ kinds: filters.kinds.includes(k) ? filters.kinds.filter((x) => x !== k) : [...filters.kinds, k] });
  const toggleCat = (c: CategoryId) =>
    setFilters({
      categories: filters.categories.includes(c) ? filters.categories.filter((x) => x !== c) : [...filters.categories, c],
    });
  const noFilter = !filters.kinds.length && !filters.categories.length;

  return (
    <div className="topbar">
      <div className="searchbar">
        <div className="brand">
          <Logo size={26} />
          <span>RDV</span>
        </div>
        <SearchBox />
        <button
          type="button"
          className={`icon-btn${panel === 'list' ? ' is-active' : ''}`}
          onClick={() => togglePanel('list')}
          aria-label="Liste des RDV de la zone"
          title="Liste des RDV de la zone affichée"
        >
          <List size={20} />
          <span className="badge-count badge-count--muted">{count > 99 ? '99+' : count}</span>
        </button>
        <button
          type="button"
          className={`icon-btn${panel === 'notifs' ? ' is-active' : ''}`}
          onClick={() => togglePanel('notifs')}
          aria-label="Notifications"
          title="Notifications"
        >
          <Bell size={20} />
          {unread > 0 && <span className="badge-count">{unread > 9 ? '9+' : unread}</span>}
        </button>
        <button
          type="button"
          className={`icon-btn icon-btn--avatar${panel === 'mine' ? ' is-active' : ''}`}
          onClick={() => togglePanel('mine')}
          aria-label="Mes RDV"
          title="Mes RDV"
        >
          <Avatar id="me" size={32} />
        </button>
      </div>

      <div className="chips" role="toolbar" aria-label="Filtres">
        <button type="button" className={`chip${noFilter ? ' is-on' : ''}`} onClick={resetFilters}>
          Tout
        </button>
        {KIND_ORDER.map((k) => (
          <button
            key={k}
            type="button"
            className={`chip chip--kind${filters.kinds.includes(k) ? ' is-on' : ''}`}
            style={cssVars({ '--c': KINDS[k].color })}
            onClick={() => toggleKind(k)}
          >
            <span className={`chip__dot${k === 'live' ? ' is-live' : ''}`} />
            {KINDS[k].plural}
          </button>
        ))}
        <button
          type="button"
          className={`chip${filters.hideFull ? ' is-on' : ''}`}
          onClick={() => setFilters({ hideFull: !filters.hideFull })}
          aria-pressed={!!filters.hideFull}
          title="Masquer les RDV complets"
        >
          {filters.hideFull ? <EyeOff size={14} /> : <Eye size={14} />}
          {filters.hideFull ? 'Complets masqués' : 'Masquer les complets'}
        </button>
        <span className="chip-sep" />
        {CATEGORY_ORDER.map((c) => (
          <button
            key={c}
            type="button"
            className={`chip${filters.categories.includes(c) ? ' is-on' : ''}`}
            onClick={() => toggleCat(c)}
          >
            <span aria-hidden="true">{CATEGORIES[c].emoji}</span>
            {CATEGORIES[c].label}
          </button>
        ))}
      </div>
    </div>
  );
}

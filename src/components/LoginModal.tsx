import { useEffect, useState } from 'react';
import { LoaderCircle, Mail, User, X } from 'lucide-react';
import { useStore } from '../store/store';
import { supabase } from '../live/supabase';
import { Logo } from './ui';

/**
 * Connexion au mode réel :
 * - express : un prénom suffit (compte lié à ce navigateur) ;
 * - par e-mail : lien de connexion, pour retrouver son compte partout.
 */
export function LoginModal() {
  const close = useStore((s) => s.closeLogin);
  const meName = useStore((s) => s.me.name);
  const toast = useStore((s) => s.toast);
  const [tab, setTab] = useState<'quick' | 'email'>('quick');
  const [name, setName] = useState(meName === 'Jo' ? '' : meName);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => ev.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  const quick = async () => {
    const n = name.trim();
    if (!n) return setError('Choisis un prénom.');
    setBusy(true);
    setError(null);
    const { error: err } = await supabase.auth.signInAnonymously({ options: { data: { name: n.slice(0, 40) } } });
    setBusy(false);
    if (err) {
      setError(
        /anonymous/i.test(err.message)
          ? 'La connexion express n’est pas encore activée sur le serveur. Utilise l’e-mail, ou réessaie plus tard.'
          : err.message,
      );
      return;
    }
    close();
    toast({ tone: 'success', title: `Bienvenue ${n} ! 👋`, body: 'Tu peux créer et rejoindre des RDV.' });
  };

  const byEmail = async () => {
    const e = email.trim();
    if (!/^\S+@\S+\.\S+$/.test(e)) return setError('Adresse e-mail invalide.');
    setBusy(true);
    setError(null);
    const { error: err } = await supabase.auth.signInWithOtp({
      email: e,
      options: { emailRedirectTo: window.location.origin + import.meta.env.BASE_URL },
    });
    setBusy(false);
    if (err) return setError(err.message);
    setSent(true);
  };

  return (
    <div className="modal-backdrop" onMouseDown={(ev) => ev.target === ev.currentTarget && close()}>
      <div className="modal login" role="dialog" aria-labelledby="login-title">
        <button type="button" className="icon-btn login__close" onClick={close} aria-label="Fermer">
          <X size={20} />
        </button>
        <div className="login__hero">
          <Logo size={48} />
          <h2 id="login-title">Rejoins la communauté RDV</h2>
          <p>Pour créer un RDV, t’inscrire et discuter avec les participants.</p>
        </div>

        <nav className="tabs login__tabs">
          <button type="button" className={`tab${tab === 'quick' ? ' is-on' : ''}`} onClick={() => setTab('quick')}>
            <User size={15} /> Express
          </button>
          <button type="button" className={`tab${tab === 'email' ? ' is-on' : ''}`} onClick={() => setTab('email')}>
            <Mail size={15} /> Par e-mail
          </button>
        </nav>

        {tab === 'quick' ? (
          <form
            className="login__form"
            onSubmit={(ev) => {
              ev.preventDefault();
              void quick();
            }}
          >
            <label className="field__label" htmlFor="login-name">
              Ton prénom
            </label>
            <input
              id="login-name"
              className="input"
              value={name}
              onChange={(ev) => setName(ev.target.value)}
              placeholder="Ex : Jo"
              maxLength={40}
              autoFocus
            />
            <p className="hint">Sans e-mail ni mot de passe. Ton compte reste lié à ce navigateur.</p>
            {error && <div className="error">{error}</div>}
            <button type="submit" className="btn btn--brand btn--block btn--lg" disabled={busy}>
              {busy && <LoaderCircle size={18} className="spin" />} C’est parti
            </button>
          </form>
        ) : sent ? (
          <div className="login__sent">
            <span>📬</span>
            <b>Lien envoyé !</b>
            <p>Ouvre l’e-mail reçu sur cet appareil et clique sur le lien pour te connecter.</p>
          </div>
        ) : (
          <form
            className="login__form"
            onSubmit={(ev) => {
              ev.preventDefault();
              void byEmail();
            }}
          >
            <label className="field__label" htmlFor="login-email">
              Ton adresse e-mail
            </label>
            <input
              id="login-email"
              className="input"
              type="email"
              value={email}
              onChange={(ev) => setEmail(ev.target.value)}
              placeholder="prenom@exemple.fr"
              autoFocus
            />
            <p className="hint">Tu recevras un lien de connexion, sans mot de passe.</p>
            {error && <div className="error">{error}</div>}
            <button type="submit" className="btn btn--brand btn--block btn--lg" disabled={busy}>
              {busy && <LoaderCircle size={18} className="spin" />} Recevoir le lien
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

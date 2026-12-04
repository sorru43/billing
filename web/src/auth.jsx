import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api, setUnauthorizedHandler } from './api.js';
import { useI18n } from './i18n.jsx';

const AuthContext = createContext(null);

// Modules that tied staff never open (see can below).
const ADMIN_ONLY = new Set(['settings', 'roles']);
// A Location Manager (the one role that doesn't see prices) never bills: they view these, nothing more
// (server locationScope.js notManager).
const BILLING = new Set(['invoices', 'invoices_unpaid', 'invoices_paid', 'quotations', 'returns']);

export function AuthProvider({ children }) {
  const [state, setState] = useState({ loading: true, user: null, permissions: {}, company: {}, seesPrices: true });
  // Logo versions are public (the login page needs them), so they're tracked outside the session state.
  const [logos, setLogos] = useState({ dashboard: null, invoice: null, watermark: null });
  const refreshLogos = useCallback(async () => {
    try {
      const { data } = await api.get('/branding');
      setLogos(data.logos);
    } catch {
      /* keep defaults */
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { data } = await api.get('/auth/me');
      // seesPrices: false for the Location Manager role (no cost or price levels)
      setState({ loading: false, user: data.user, permissions: data.permissions, company: data.company || {}, seesPrices: data.seesPrices !== false, ownLocation: data.ownLocation || null });
    } catch {
      setState({ loading: false, user: null, permissions: {}, company: {} });
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => setState((s) => (s.user ? { loading: false, user: null, permissions: {}, company: {} } : s)));
    refresh();
    refreshLogos();
  }, [refresh, refreshLogos]);

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setState({ loading: false, user: null, permissions: {}, company: {} });
    }
  }, []);

  // Mirrors the server check. The server is the real gate; this only hides UI. Settings and Roles are
  // never for staff tied to a location (server locationScope.js untiedOnly), whatever their role holds.
  const can = useCallback(
    (slug, action = 'view') => state.user?.user_type === 1
      || (!(state.ownLocation && ADMIN_ONLY.has(slug))
        && !(!state.seesPrices && action !== 'view' && BILLING.has(slug))
        && Boolean(state.permissions?.[slug]?.[action])),
    [state.user, state.permissions, state.ownLocation, state.seesPrices],
  );

  // The location a staff user is tied to, as the server holds it (locationScope.js ownLocation, sent by
  // /auth/me): where they adjust stock and set alerts, whatever the location settings let them see. A
  // Location Manager with no location gets an id that matches none.
  const ownLocation = state.user ? state.ownLocation || null : null;
  const value = useMemo(
    () => ({ ...state, refresh, logout, can, logos, refreshLogos, ownLocation }),
    [state, refresh, logout, can, logos, refreshLogos, ownLocation],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);

export function useMoney() {
  const { lang } = useI18n();
  return useCallback(
    (n, decimals = 2) => {
      const num = Number(n || 0);
      const formatted = Math.abs(num).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
      // A reversed payment is negative: show -$70.00, not $-70.00.
      const sign = num < 0 ? '-' : '';
      return lang === 'fr' ? `${sign}${formatted} €` : `${sign}$${formatted}`;
    },
    [lang],
  );
}

export const formatDate = (d, explicitLang) => {
  if (!d) return '-';
  const lang = explicitLang || (typeof window !== 'undefined' ? localStorage.getItem('billing_lang') : 'en') || 'en';
  return new Date(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00` : d).toLocaleDateString(
    lang === 'fr' ? 'fr-FR' : 'en-GB',
    { day: '2-digit', month: 'short', year: 'numeric' },
  );
};

// A date with the time, in the same style as formatDate.
export const formatDateTime = (d, explicitLang) => {
  if (!d) return '-';
  const lang = explicitLang || (typeof window !== 'undefined' ? localStorage.getItem('billing_lang') : 'en') || 'en';
  return new Date(d).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

// Custom logo if one is uploaded, else the bundled Wise logo.
export const logoUrl = (kind, v) => (v ? `/api/branding/logo/${kind}?v=${v}` : '/static/wise-logo.svg');

export function Logo({ kind, className = 'w-32', alt = 'Logo' }) {
  const { logos } = useAuth();
  const v = logos?.[kind];
  // Custom logos keep their aspect ratio inside the same footprint as the default.
  return v ? (
    <img src={logoUrl(kind, v)} alt={alt} className={`${className} h-auto max-h-14 object-contain object-left`} />
  ) : (
    <img src={logoUrl(kind)} alt={alt} className={className} />
  );
}

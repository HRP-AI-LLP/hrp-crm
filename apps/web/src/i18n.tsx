/**
 * Internationalisation foundation.
 *
 * Gives the app a locale context, a `t()` translation function with {var} interpolation, and
 * locale-aware Intl formatters for numbers, dates and currency. The active locale is remembered per
 * device in localStorage. English is the base; any key missing from another locale falls back to
 * English, then to the key itself — so screens migrate to `t()` incrementally without breaking.
 *
 * To translate a screen: replace a literal string with `t('some.key')` and add the key to CATALOG.
 * To add a language: add its code to LOCALES and a (partial) catalog entry; untranslated keys fall
 * back to English automatically.
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

export type Locale = 'en' | 'hi';

export const LOCALES: { code: Locale; label: string; intl: string }[] = [
  { code: 'en', label: 'English', intl: 'en-IN' },
  { code: 'hi', label: 'हिन्दी', intl: 'hi-IN' },
];

/** Message catalog. English is the base; other locales may be partial. Keep keys dotted by area. */
const CATALOG: Record<Locale, Record<string, string>> = {
  en: {
    'nav.home': 'Home',
    'nav.search': 'Search',
    'nav.settings': 'Settings',
    'nav.signOut': 'Sign out',
    'action.save': 'Save',
    'action.cancel': 'Cancel',
    'action.delete': 'Delete',
    'action.create': 'Create',
    'action.edit': 'Edit',
    'action.close': 'Close',
    'common.loading': 'Loading…',
    'common.search': 'Search',
    'common.language': 'Language',
    'common.yes': 'Yes',
    'common.no': 'No',
    'common.saved': 'Saved',
  },
  hi: {
    'nav.home': 'होम',
    'nav.search': 'खोज',
    'nav.settings': 'सेटिंग्स',
    'nav.signOut': 'साइन आउट',
    'action.save': 'सहेजें',
    'action.cancel': 'रद्द करें',
    'action.delete': 'हटाएँ',
    'action.create': 'बनाएँ',
    'action.edit': 'संपादित करें',
    'action.close': 'बंद करें',
    'common.loading': 'लोड हो रहा है…',
    'common.search': 'खोजें',
    'common.language': 'भाषा',
    'common.yes': 'हाँ',
    'common.no': 'नहीं',
    'common.saved': 'सहेजा गया',
  },
};

const STORAGE_KEY = 'synapse.locale';
const intlFor = (l: Locale) => LOCALES.find((x) => x.code === l)?.intl ?? 'en-IN';

function readStored(): Locale {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v && LOCALES.some((l) => l.code === v)) return v as Locale;
    // fall back to the browser's language when it is one we ship
    const nav = (navigator.language || '').slice(0, 2);
    if (LOCALES.some((l) => l.code === nav)) return nav as Locale;
  } catch {
    /* private mode / blocked storage */
  }
  return 'en';
}

export interface I18n {
  locale: Locale;
  setLocale: (l: Locale) => void;
  /** Translate a key, interpolating {name} placeholders. Falls back to English, then the key. */
  t: (key: string, vars?: Record<string, string | number>) => string;
  fmtNumber: (n: number, opts?: Intl.NumberFormatOptions) => string;
  fmtDate: (d: string | number | Date, opts?: Intl.DateTimeFormatOptions) => string;
  fmtCurrency: (n: number, currency?: string) => string;
}

const Ctx = createContext<I18n | null>(null);

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(readStored);
  const setLocale = useCallback((l: Locale) => {
    setLocaleState(l);
    try {
      localStorage.setItem(STORAGE_KEY, l);
      document.documentElement.lang = l;
    } catch {
      /* ignore */
    }
  }, []);
  const value = useMemo<I18n>(() => {
    const intl = intlFor(locale);
    return {
      locale,
      setLocale,
      t: (key, vars) => {
        const raw = CATALOG[locale]?.[key] ?? CATALOG.en[key] ?? key;
        return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`)) : raw;
      },
      fmtNumber: (n, opts) => new Intl.NumberFormat(intl, opts).format(n),
      fmtDate: (d, opts) => new Intl.DateTimeFormat(intl, opts ?? { day: 'numeric', month: 'short', year: 'numeric' }).format(typeof d === 'string' && d.length === 10 ? new Date(`${d}T00:00:00`) : new Date(d)),
      fmtCurrency: (n, currency = 'INR') => new Intl.NumberFormat(intl, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n),
    };
  }, [locale, setLocale]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error('useI18n must be used within <LocaleProvider>');
  return v;
}

/** A compact language selector for the app shell or settings. */
export function LanguagePicker({ className }: { className?: string }) {
  const { locale, setLocale, t } = useI18n();
  return (
    <select className={className ?? 'input sm'} value={locale} onChange={(e) => setLocale(e.target.value as Locale)} aria-label={t('common.language')} title={t('common.language')}>
      {LOCALES.map((l) => (
        <option key={l.code} value={l.code}>{l.label}</option>
      ))}
    </select>
  );
}

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, useNavigate } from 'react-router-dom';
import { useEffect } from 'react';
import { App } from './App';
import { GlobalProgress, ToastProvider } from './components/ui';
import { ApiError } from './lib/api';
import { AuthProvider } from './lib/auth';
import { LocaleProvider } from './i18n';
import { registerServiceWorker } from './lib/pwa';
import { initNativePush } from './lib/native';

/** Registers the service worker once; notification taps route inside the SPA. */
function Pwa() {
  const nav = useNavigate();
  useEffect(() => registerServiceWorker((to) => nav(to)), [nav]);
  useEffect(() => initNativePush((to) => nav(to)), [nav]);
  return null;
}
import './styles.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 2,
      refetchOnWindowFocus: false,
      // Serve cached data for 30s before a background refetch on remount/navigation. Mutations call
      // invalidateQueries (which refetches active queries at once) and realtime pushes live changes,
      // so edits still show immediately; this only removes redundant refetches of unchanged data.
      staleTime: 30_000,
      gcTime: 5 * 60_000,
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Pwa />
        <GlobalProgress />
        <ToastProvider>
          <LocaleProvider>
            <AuthProvider>
              <App />
            </AuthProvider>
          </LocaleProvider>
        </ToastProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);

/**
 * Client helpers for the unified learning layer ("Assist").
 * Suggestions are always optional and fail quietly — they never block a screen.
 */
import { useQuery } from '@tanstack/react-query';
import { get, post } from './api';
import { useAuth } from './auth';
import { canUseArea } from '@synapse/shared';

export interface FieldSuggestion {
  field: string;
  value: string;
  confidence: number;
  hits: number;
  basis: 'you' | 'team';
  because?: { field: string; value: string };
}
export interface NextSuggestion {
  object: string;
  confidence: number;
  hits: number;
}

/** `where` holds the values already on the form, so conditional suggestions can key off them. */
export function useSuggest(object: string | undefined, kinds: 'fields' | 'next' | 'fields,next', where?: Record<string, unknown>) {
  const { me } = useAuth();
  // only simple, non-empty values are worth sending, and sorted so the query key is stable
  const simple = where
    ? Object.fromEntries(
        Object.entries(where)
          .filter(([, v]) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && v !== '')
          .sort(([a], [b]) => a.localeCompare(b)),
      )
    : {};
  const whereStr = Object.keys(simple).length ? JSON.stringify(simple) : '';
  return useQuery({
    queryKey: ['assist', object, kinds, whereStr],
    enabled: !!object && canUseArea(me?.permissions.apps, 'assist'),
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: () => get<{ fields: FieldSuggestion[]; next: NextSuggestion[] }>(`/api/v1/assist/suggest?object=${encodeURIComponent(object!)}&kinds=${kinds}${whereStr ? `&where=${encodeURIComponent(whereStr)}` : ''}`),
  });
}

/** Fire-and-forget: record that a suggestion was taken or dismissed, or that an action happened. */
export function assistSignal(body: {
  kind: 'accept' | 'dismiss' | 'open' | 'run' | 'action';
  object?: string;
  recordId?: string;
  action?: string;
  sig?: string;
  field?: string;
  value?: string;
  context?: Record<string, unknown>;
}) {
  post('/api/v1/assist/signal', body).catch(() => {});
}

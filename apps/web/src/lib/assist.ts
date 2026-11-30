/**
 * Client helpers for the unified learning layer ("Assist").
 * Suggestions are always optional and fail quietly — they never block a screen.
 */
import { useQuery } from '@tanstack/react-query';
import { get, post } from './api';

export interface FieldSuggestion {
  field: string;
  value: string;
  confidence: number;
  hits: number;
  basis: 'you' | 'team';
}
export interface NextSuggestion {
  object: string;
  confidence: number;
  hits: number;
}

export function useSuggest(object: string | undefined, kinds: 'fields' | 'next' | 'fields,next') {
  return useQuery({
    queryKey: ['assist', object, kinds],
    enabled: !!object,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: () => get<{ fields: FieldSuggestion[]; next: NextSuggestion[] }>(`/api/v1/assist/suggest?object=${encodeURIComponent(object!)}&kinds=${kinds}`),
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

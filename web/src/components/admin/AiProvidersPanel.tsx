'use client';

import { useEffect, useState } from 'react';
import { fetchAiProviders, type AiProviderStatus } from '@/lib/admin';
import { cn } from '@/lib/utils';

/**
 * Which AI provider is answering right now. Anthropic is first; when it
 * fails the API switches to the next provider with a key and emails the
 * admins, so this card is where to look when a "fallback" alert arrives.
 */
export default function AiProvidersPanel() {
  const [rows, setRows] = useState<AiProviderStatus[] | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchAiProviders()
      .then((d) => { setRows(d.providers); setOrder(d.order); })
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load the AI provider status.'));
  }, []);

  const configured = rows?.filter((r) => r.configured) ?? [];
  const answering = configured.find((r) => r.state === 'ok') ?? null;

  return (
    <section className="bg-surface rounded-xl border border-stroke">
      <div className="px-5 py-4 border-b border-stroke-soft flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-bold text-ink">AI providers</h2>
        <p className="text-xs text-ink-3">
          {order.length === 0
            ? 'No provider key set'
            : order.length === 1
              ? `Only ${rows?.find((r) => r.provider === order[0])?.label ?? order[0]} is set, so there is no fallback`
              : `Tried in this order: ${order.map((p) => rows?.find((r) => r.provider === p)?.label ?? p).join(', then ')}`}
        </p>
      </div>
      {error && <p className="px-5 py-4 text-sm text-red-600">{error}</p>}
      {rows === null && !error && <p className="px-5 py-4 text-sm text-ink-3">Loading…</p>}
      {rows && (
        <ul className="divide-y divide-stroke-soft">
          {configured.length === 0 && <li className="px-5 py-4 text-sm text-ink-3">Add ANTHROPIC_API_KEY, MISTRAL_API_KEY or OPENAI_API_KEY on the API server.</li>}
          {configured.map((r) => (
            <li key={r.provider} className="px-5 py-3 flex flex-wrap items-start gap-x-4 gap-y-1">
              <span className={cn('mt-1.5 h-2.5 w-2.5 rounded-full shrink-0', r.state === 'ok' ? 'bg-emerald-500' : 'bg-red-500')} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-ink">
                  {r.label}
                  {r.primary && <span className="ml-2 text-[11px] font-normal uppercase tracking-wide text-ink-3">primary</span>}
                  {answering?.provider === r.provider && <span className="ml-2 text-[11px] font-normal uppercase tracking-wide text-emerald-600">answering now</span>}
                </p>
                <p className="text-xs text-ink-3 mt-0.5">
                  {r.state === 'down'
                    ? `Skipped until ${r.downUntil ? new Date(r.downUntil).toLocaleTimeString() : 'the next try'} after a failure${r.lastErrorAt ? ` at ${new Date(r.lastErrorAt).toLocaleTimeString()}` : ''}.`
                    : r.lastSuccessAt
                      ? `Last answered ${new Date(r.lastSuccessAt).toLocaleString()}.`
                      : 'Not used since the server last started.'}
                  {' '}{r.calls} call{r.calls === 1 ? '' : 's'}, {r.failures} failed{r.rescues ? `, covered for another provider ${r.rescues} time${r.rescues === 1 ? '' : 's'}` : ''}.
                </p>
                {r.lastError && <p className="text-xs text-red-600 mt-1 break-words">Last error: {r.lastError}</p>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

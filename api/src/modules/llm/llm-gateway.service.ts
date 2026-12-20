import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { AlertsService } from '../alerts/alerts.service';

/**
 * One door to every text model DockyDoc uses. Anthropic answers first; when
 * it fails (no credit, key revoked, rate limit, outage) the same request goes
 * to the next configured provider, Mistral and then OpenAI, so the assistant,
 * the resolver and field extraction keep working. A provider that failed is
 * skipped for a cooling-off period instead of slowing every call, and the
 * platform admins get one email per quiet period saying what failed and
 * which provider is covering.
 *
 * A workspace that brings its own Anthropic key (BYOK) is served by that key
 * alone: their key, their bill, no silent switch to a provider they did not
 * choose.
 */

export type LlmProviderName = 'anthropic' | 'mistral' | 'openai';

export interface LlmSystemBlock {
  text: string;
  /** Mark the block for prompt caching where the provider supports it. */
  cache?: boolean;
}

export interface LlmRequest<T = unknown> {
  /** An Anthropic model id. Fallback providers map it to a model of the same tier. */
  model: string;
  maxTokens: number;
  system?: string | LlmSystemBlock[];
  user: string;
  /** Structured output: the reply is validated with this schema whichever provider answers. */
  schema?: z.ZodType<T>;
  /** Ask for a JSON object without a strict schema; the caller parses it. */
  json?: boolean;
  /** Reasoning effort for the Anthropic structured-output path. */
  effort?: 'low' | 'medium' | 'high';
  /** A workspace's own Anthropic client. Used alone, without fallback. */
  client?: Anthropic;
  /** Short name for the logs: "assistant", "resolver", "extraction". */
  purpose: string;
}

export interface LlmUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface LlmResult<T = unknown> {
  text: string;
  /** Set when a schema was given and the reply validated. */
  parsed?: T;
  /** The model declined to answer (Anthropic refusal). Not a provider failure. */
  refused: boolean;
  provider: LlmProviderName;
  model: string;
  usage: LlmUsage;
  /** True when an earlier provider failed and this one covered. */
  rescued: boolean;
}

export interface LlmProviderStatus {
  provider: LlmProviderName;
  label: string;
  configured: boolean;
  primary: boolean;
  state: 'ok' | 'down' | 'unconfigured';
  downUntil: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  calls: number;
  failures: number;
  /** Calls this provider answered because an earlier one had failed. */
  rescues: number;
}

export class LlmUnavailableError extends Error {
  constructor(message: string, public readonly attempts: { provider: LlmProviderName; error: string }[]) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

class LlmHttpError extends Error {
  constructor(public readonly status: number, body: string) {
    super(`${status} ${body.slice(0, 300)}`);
    this.name = 'LlmHttpError';
  }
}

type FailureKind = 'billing' | 'auth' | 'rate' | 'server' | 'network' | 'other';

/** How long a provider is skipped after each kind of failure. */
const COOLDOWN_MS: Record<FailureKind, number> = {
  billing: 15 * 60_000,
  auth: 15 * 60_000,
  rate: 60_000,
  server: 2 * 60_000,
  network: 2 * 60_000,
  other: 0,
};

const LABELS: Record<LlmProviderName, string> = { anthropic: 'Anthropic (Claude)', mistral: 'Mistral', openai: 'OpenAI' };

type Tier = 'fast' | 'standard' | 'best';

const FALLBACK_MODELS: Record<Exclude<LlmProviderName, 'anthropic'>, Record<Tier, string>> = {
  mistral: { fast: 'mistral-small-latest', standard: 'mistral-large-latest', best: 'mistral-large-latest' },
  openai: { fast: 'gpt-4o-mini', standard: 'gpt-4o', best: 'gpt-4o' },
};

const ENDPOINTS: Record<Exclude<LlmProviderName, 'anthropic'>, string> = {
  mistral: 'https://api.mistral.ai/v1/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
};

const REQUEST_TIMEOUT_MS = 120_000;

interface ProviderState {
  downUntil: number;
  lastError: string | null;
  lastErrorAt: number | null;
  lastSuccessAt: number | null;
  calls: number;
  failures: number;
  rescues: number;
}

function tierOf(model: string): Tier {
  if (/haiku/i.test(model)) return 'fast';
  if (/opus/i.test(model)) return 'best';
  return 'standard';
}

function blocksOf(system: LlmRequest['system']): LlmSystemBlock[] {
  if (!system) return [];
  return typeof system === 'string' ? [{ text: system }] : system;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Sort an error into the bucket that decides the cooldown and the alert text. */
export function classifyFailure(err: unknown): { kind: FailureKind; status: number | null } {
  const anyErr = err as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  const status = typeof anyErr?.status === 'number' ? anyErr.status : null;
  const message = describeError(err);
  if (status === 402 || /credit balance|billing|insufficient_quota|quota exceeded|purchase credits/i.test(message)) return { kind: 'billing', status };
  if (status === 401 || status === 403) return { kind: 'auth', status };
  if (status === 429) return { kind: 'rate', status };
  if (status !== null && status >= 500) return { kind: 'server', status };
  if (status === null && (anyErr?.name === 'APIConnectionError' || anyErr?.name === 'TimeoutError' || anyErr?.name === 'AbortError' || /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|network/i.test(message))) {
    return { kind: 'network', status };
  }
  return { kind: 'other', status };
}

@Injectable()
export class LlmGatewayService {
  private readonly logger = new Logger(LlmGatewayService.name);
  private readonly anthropic: Anthropic | null;
  private readonly keys: Partial<Record<LlmProviderName, string>> = {};
  private readonly order: LlmProviderName[];
  private readonly states = new Map<LlmProviderName, ProviderState>();
  private readonly modelOverrides: Partial<Record<Exclude<LlmProviderName, 'anthropic'>, string>> = {};

  constructor(private readonly config: ConfigService, @Optional() private readonly alerts?: AlertsService) {
    const anthropicKey = config.get<string>('ANTHROPIC_API_KEY');
    const mistralKey = config.get<string>('MISTRAL_API_KEY');
    const openaiKey = config.get<string>('OPENAI_API_KEY');
    if (anthropicKey) this.keys.anthropic = anthropicKey;
    if (mistralKey) this.keys.mistral = mistralKey;
    if (openaiKey) this.keys.openai = openaiKey;
    this.anthropic = anthropicKey ? new Anthropic({ apiKey: anthropicKey }) : null;

    const mistralModel = config.get<string>('AI_MISTRAL_MODEL');
    const openaiModel = config.get<string>('AI_OPENAI_MODEL');
    if (mistralModel) this.modelOverrides.mistral = mistralModel;
    if (openaiModel) this.modelOverrides.openai = openaiModel;

    const wanted = (config.get<string>('AI_PROVIDER_ORDER') ?? 'anthropic,mistral,openai')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is LlmProviderName => s === 'anthropic' || s === 'mistral' || s === 'openai');
    this.order = [...new Set(wanted)].filter((p) => this.keys[p]);
    for (const p of ['anthropic', 'mistral', 'openai'] as LlmProviderName[]) {
      this.states.set(p, { downUntil: 0, lastError: null, lastErrorAt: null, lastSuccessAt: null, calls: 0, failures: 0, rescues: 0 });
    }

    if (this.order.length === 0) {
      this.logger.warn('No AI provider key is set (ANTHROPIC_API_KEY, MISTRAL_API_KEY, OPENAI_API_KEY): AI features are off');
    } else {
      this.logger.log(`AI providers in order: ${this.order.join(' → ')}${this.order.length === 1 ? ' (no fallback configured)' : ''}`);
    }
  }

  /** True when at least one provider has a key. */
  get isConfigured(): boolean {
    return this.order.length > 0;
  }

  /** True when the platform's own Anthropic key is set (BYOK aside). */
  get hasAnthropic(): boolean {
    return this.anthropic !== null;
  }

  /** The providers in the order they are tried. */
  get providers(): LlmProviderName[] {
    return [...this.order];
  }

  status(): LlmProviderStatus[] {
    const now = Date.now();
    return (['anthropic', 'mistral', 'openai'] as LlmProviderName[]).map((provider) => {
      const s = this.states.get(provider)!;
      const configured = !!this.keys[provider];
      return {
        provider,
        label: LABELS[provider],
        configured,
        primary: this.order[0] === provider,
        state: !configured ? 'unconfigured' : s.downUntil > now ? 'down' : 'ok',
        downUntil: s.downUntil > now ? new Date(s.downUntil).toISOString() : null,
        lastError: s.lastError,
        lastErrorAt: s.lastErrorAt ? new Date(s.lastErrorAt).toISOString() : null,
        lastSuccessAt: s.lastSuccessAt ? new Date(s.lastSuccessAt).toISOString() : null,
        calls: s.calls,
        failures: s.failures,
        rescues: s.rescues,
      };
    });
  }

  /**
   * Run one completion. Tries the providers in order, skipping any in a
   * cooldown, and throws LlmUnavailableError only when every one failed.
   */
  async complete<T = unknown>(req: LlmRequest<T>): Promise<LlmResult<T>> {
    if (req.client) {
      // BYOK: the workspace's own key, no fallback.
      return this.callAnthropic(req.client, req, false);
    }
    if (this.order.length === 0) {
      throw new LlmUnavailableError('No AI provider is configured on this server.', []);
    }

    const now = Date.now();
    const live = this.order.filter((p) => this.states.get(p)!.downUntil <= now);
    // When every provider is cooling off, try them all anyway rather than refuse outright.
    const chain = live.length > 0 ? live : this.order;
    const skipped = this.order.filter((p) => !chain.includes(p));
    if (skipped.length) this.logger.warn(`[${req.purpose}] skipping ${skipped.join(', ')} (cooling off after a failure)`);

    const attempts: { provider: LlmProviderName; error: string }[] = [];
    for (const provider of chain) {
      const state = this.states.get(provider)!;
      state.calls += 1;
      const rescued = attempts.length > 0 || skipped.length > 0;
      try {
        const result = provider === 'anthropic'
          ? await this.callAnthropic(this.anthropic!, req, rescued)
          : await this.callOpenAiCompatible(provider, req, rescued);
        state.lastSuccessAt = Date.now();
        if (rescued) {
          state.rescues += 1;
          this.logger.warn(`[${req.purpose}] answered by ${provider} (${result.model}) after ${attempts.map((a) => a.provider).concat(skipped).join(', ')} failed`);
        }
        return result;
      } catch (err) {
        const message = describeError(err);
        const { kind, status } = classifyFailure(err);
        state.failures += 1;
        state.lastError = message.slice(0, 500);
        state.lastErrorAt = Date.now();
        state.downUntil = COOLDOWN_MS[kind] ? Date.now() + COOLDOWN_MS[kind] : 0;
        attempts.push({ provider, error: message });
        const next = chain[chain.indexOf(provider) + 1];
        this.logger.error(`[${req.purpose}] ${provider} failed (${kind}${status ? ` ${status}` : ''}): ${message.slice(0, 300)}${next ? `; trying ${next}` : ''}`);
        this.alertProviderFailed(provider, kind, message, next ?? null);
      }
    }

    this.alerts?.notify(
      'ai-all-providers-failed',
      'AI is down: every provider failed',
      `Every configured AI provider failed on a "${req.purpose}" call, so people are getting record-only answers.\n\n${attempts.map((a) => `${LABELS[a.provider]}: ${a.error.slice(0, 300)}`).join('\n')}\n\nCheck each provider's console for billing or key problems.`,
    );
    throw new LlmUnavailableError(
      `Every AI provider failed: ${attempts.map((a) => `${a.provider}: ${a.error.slice(0, 120)}`).join(' | ')}`,
      attempts,
    );
  }

  // ---- adapters ------------------------------------------------------- //

  private async callAnthropic<T>(client: Anthropic, req: LlmRequest<T>, rescued: boolean): Promise<LlmResult<T>> {
    const blocks = blocksOf(req.system);
    const system = blocks.length
      ? blocks.map((b) => (b.cache ? { type: 'text' as const, text: b.text, cache_control: { type: 'ephemeral' as const } } : { type: 'text' as const, text: b.text }))
      : undefined;
    const base = {
      model: req.model,
      max_tokens: req.maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: 'user' as const, content: req.user }],
    };

    if (req.schema) {
      const message = await client.messages.parse({
        ...base,
        output_config: { ...(req.effort ? { effort: req.effort } : {}), format: zodOutputFormat(req.schema) },
      });
      const text = message.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('');
      const refused = message.stop_reason === 'refusal' || !message.parsed_output;
      return { text, parsed: refused ? undefined : (message.parsed_output as T), refused, provider: 'anthropic', model: req.model, usage: anthropicUsage(message.usage), rescued };
    }

    const message = await client.messages.create(base);
    const text = message.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('').trim();
    return { text, refused: message.stop_reason === 'refusal', provider: 'anthropic', model: req.model, usage: anthropicUsage(message.usage), rescued };
  }

  private async callOpenAiCompatible<T>(provider: Exclude<LlmProviderName, 'anthropic'>, req: LlmRequest<T>, rescued: boolean): Promise<LlmResult<T>> {
    const tier = tierOf(req.model);
    const model = tier === 'fast' ? FALLBACK_MODELS[provider].fast : (this.modelOverrides[provider] ?? FALLBACK_MODELS[provider][tier]);
    const wantsJson = !!req.schema || !!req.json;

    const systemText = blocksOf(req.system).map((b) => b.text).join('\n\n');
    const schemaNote = req.schema
      ? `\n\nReply with a single JSON object that matches this JSON Schema exactly, and nothing else:\n${JSON.stringify(z.toJSONSchema(req.schema))}`
      : req.json
        ? '\n\nReply with a single JSON object and nothing else.'
        : '';
    const messages = [
      ...(systemText || schemaNote ? [{ role: 'system', content: `${systemText}${schemaNote}`.trim() }] : []),
      { role: 'user', content: req.user },
    ];

    const res = await fetch(ENDPOINTS[provider], {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.keys[provider]}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: req.maxTokens,
        temperature: 0,
        ...(wantsJson ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new LlmHttpError(res.status, await res.text());

    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = (data.choices?.[0]?.message?.content ?? '').trim();
    const usage: LlmUsage = { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0, cacheRead: 0, cacheWrite: 0 };

    if (req.schema) {
      const parsed = req.schema.safeParse(parseJsonObject(text));
      if (!parsed.success) throw new Error(`${provider} reply did not match the expected shape: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      return { text, parsed: parsed.data, refused: false, provider, model, usage, rescued };
    }
    return { text, refused: false, provider, model, usage, rescued };
  }

  // ---- alerts ----------------------------------------------------------- //

  private alertProviderFailed(provider: LlmProviderName, kind: FailureKind, message: string, next: LlmProviderName | null): void {
    if (!this.alerts) return;
    const label = LABELS[provider];
    const covering = next ? `${LABELS[next]} is answering in its place.` : 'No other provider is configured, so people get record-only answers.';
    const fix = kind === 'billing'
      ? `${label} says the account is out of credit. Add credit in its console and the service recovers on its own.`
      : kind === 'auth'
        ? `${label} rejected the API key. Check the key in the hosting settings.`
        : kind === 'rate'
          ? `${label} is rate limiting. Nothing to do unless it continues.`
          : `${label} did not answer. Check its status page; the service retries by itself.`;
    const cooldown = COOLDOWN_MS[kind] ? `${label} is skipped for ${Math.round(COOLDOWN_MS[kind] / 60_000)} minute(s) after each failure, then tried again.` : '';
    this.alerts.notify(
      `ai-provider-failed:${provider}`,
      `AI: ${label} failed${next ? `, ${LABELS[next]} covering` : ''}`,
      `${covering}\n\nWhat ${label} said: ${message.slice(0, 400)}\n\n${fix} ${cooldown}`.trim(),
    );
  }
}

function anthropicUsage(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): LlmUsage {
  return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
}

/** Parse the JSON object in a reply, tolerating text around it. */
export function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('No JSON object in the reply');
    return JSON.parse(match[0]);
  }
}

/** Total tokens of a call, for the per-workspace usage counter. */
export function totalTokens(usage: LlmUsage): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

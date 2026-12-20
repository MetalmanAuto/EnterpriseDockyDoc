import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { LlmGatewayService, LlmUnavailableError, classifyFailure } from './llm-gateway.service';

/**
 * The failover chain with the network replaced: Anthropic is the SDK client
 * (stubbed), the fallbacks are `fetch` (stubbed). Nothing here reaches a
 * real provider. Run with `npm test` in api/.
 */

type AnyFn = (...args: unknown[]) => unknown;

function config(values: Record<string, string>): ConfigService {
  return { get: (k: string) => values[k] } as unknown as ConfigService;
}

function anthropicError(status: number, message: string): Error {
  const err = new Error(`${status} ${message}`) as Error & { status: number };
  err.status = status;
  return err;
}

function okJson(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function chatReply(content: string): Response {
  return okJson({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
}

/** A stub that answers from a queue of results, repeating the last one. */
function queued(results: (() => Promise<unknown>)[]) {
  let i = 0;
  return mock.fn(() => {
    const next = results[Math.min(i, results.length - 1)];
    i += 1;
    return next();
  });
}

const Shape = z.object({ answer: z.string(), score: z.number().min(0).max(1) });

describe('LlmGatewayService', () => {
  const realFetch = global.fetch;
  let fetchMock: ReturnType<typeof queued>;
  let notify: ReturnType<typeof mock.fn>;

  beforeEach(() => {
    fetchMock = queued([() => Promise.reject(new Error('fetch not stubbed'))]);
    global.fetch = fetchMock as unknown as typeof fetch;
    notify = mock.fn();
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  function gateway(keys: Record<string, string>, anthropicImpl?: { parse?: AnyFn; create?: AnyFn }) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = new LlmGatewayService(config(keys), { notify } as any);
    if (anthropicImpl) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (g as any).anthropic = { messages: { parse: anthropicImpl.parse ?? mock.fn(), create: anthropicImpl.create ?? mock.fn() } };
    }
    return g;
  }

  function fetchBody(callIndex: number): Record<string, unknown> {
    return JSON.parse((fetchMock.mock.calls[callIndex].arguments as unknown as [string, { body: string }])[1].body);
  }

  it('lists providers in order and skips those without a key', () => {
    const g = gateway({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', AI_PROVIDER_ORDER: 'anthropic,mistral,openai' });
    assert.deepEqual(g.providers, ['anthropic', 'openai']);
    assert.equal(g.status().find((s) => s.provider === 'mistral')?.state, 'unconfigured');
    assert.equal(g.status().find((s) => s.provider === 'anthropic')?.primary, true);
  });

  it('answers from Anthropic when it works, with the schema parsed and cache marks kept', async () => {
    const parse = mock.fn(() => Promise.resolve({
      content: [{ type: 'text', text: '{"answer":"yes","score":0.9}' }],
      parsed_output: { answer: 'yes', score: 0.9 },
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
    }));
    const g = gateway({ ANTHROPIC_API_KEY: 'a', MISTRAL_API_KEY: 'm' }, { parse });
    const r = await g.complete({ model: 'claude-sonnet-5', maxTokens: 100, user: 'q', schema: Shape, purpose: 'test', system: [{ text: 'rules' }, { text: 'catalogue', cache: true }] });
    assert.equal(r.provider, 'anthropic');
    assert.deepEqual(r.parsed, { answer: 'yes', score: 0.9 });
    assert.deepEqual(r.usage, { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 });
    assert.equal(r.rescued, false);
    assert.equal(fetchMock.mock.calls.length, 0);
    assert.equal(notify.mock.calls.length, 0);
    const sent = (parse.mock.calls[0].arguments as unknown as [{ system: { text: string; cache_control?: unknown }[] }])[0];
    assert.equal(sent.system[0].cache_control, undefined);
    assert.deepEqual(sent.system[1].cache_control, { type: 'ephemeral' });
  });

  it('falls over to Mistral when Anthropic is out of credit, alerts, and cools Anthropic off', async () => {
    const parse = mock.fn(() => Promise.reject(anthropicError(400, '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}')));
    fetchMock = queued([() => Promise.resolve(chatReply('{"answer":"from mistral","score":0.5}'))]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const g = gateway({ ANTHROPIC_API_KEY: 'a', MISTRAL_API_KEY: 'm' }, { parse });

    const r = await g.complete({
      model: 'claude-sonnet-5', maxTokens: 100, user: 'q', schema: Shape, purpose: 'test',
      system: [{ text: 'rules' }, { text: 'catalogue', cache: true }],
    });
    assert.equal(r.provider, 'mistral');
    assert.equal(r.model, 'mistral-large-latest');
    assert.deepEqual(r.parsed, { answer: 'from mistral', score: 0.5 });
    assert.equal(r.rescued, true);

    // The fallback call carried the system text, the schema, and asked for JSON.
    const [url, init] = fetchMock.mock.calls[0].arguments as unknown as [string, { headers: Record<string, string> }];
    assert.equal(url, 'https://api.mistral.ai/v1/chat/completions');
    const body = fetchBody(0) as { response_format: unknown; messages: { role: string; content: string }[] };
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.messages[0].role, 'system');
    assert.ok(body.messages[0].content.includes('rules'));
    assert.ok(body.messages[0].content.includes('catalogue'));
    assert.ok(body.messages[0].content.includes('"score"'));
    assert.equal(init.headers.Authorization, 'Bearer m');

    // One alert, naming both sides and the cause.
    assert.equal(notify.mock.calls.length, 1);
    const [kind, subject, detail] = notify.mock.calls[0].arguments as unknown as string[];
    assert.equal(kind, 'ai-provider-failed:anthropic');
    assert.ok(subject.includes('Mistral covering'));
    assert.ok(detail.includes('out of credit'));

    // Anthropic is marked down and skipped on the next call.
    const st = g.status().find((s) => s.provider === 'anthropic')!;
    assert.equal(st.state, 'down');
    assert.equal(st.failures, 1);
    assert.notEqual(st.downUntil, null);

    await g.complete({ model: 'claude-haiku-4-5-20251001', maxTokens: 100, user: 'q2', purpose: 'test' });
    assert.equal(parse.mock.calls.length, 1);
    assert.equal(fetchMock.mock.calls.length, 2);
    // Haiku-tier calls map to the small fallback model.
    assert.equal(fetchBody(1).model, 'mistral-small-latest');
    assert.equal(g.status().find((s) => s.provider === 'mistral')!.rescues, 2);
  });

  it('tries OpenAI when Mistral also fails, and throws when everyone fails', async () => {
    const create = queued([
      () => Promise.reject(anthropicError(529, 'overloaded')),
    ]);
    fetchMock = queued([
      () => Promise.resolve(new Response('{"message":"Unauthorized"}', { status: 401 })),
      () => Promise.resolve(chatReply('{"ok":true}')),
      () => Promise.resolve(new Response('nope', { status: 503 })),
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const g = gateway({ ANTHROPIC_API_KEY: 'a', MISTRAL_API_KEY: 'm', OPENAI_API_KEY: 'o' }, { create });

    const r = await g.complete({ model: 'claude-sonnet-5', maxTokens: 100, user: 'q', json: true, purpose: 'test' });
    assert.equal(r.provider, 'openai');
    assert.equal(r.model, 'gpt-4o');
    assert.equal(r.text, '{"ok":true}');
    assert.equal((fetchMock.mock.calls[1].arguments as unknown as [string])[0], 'https://api.openai.com/v1/chat/completions');
    assert.equal(g.status().find((s) => s.provider === 'mistral')!.state, 'down');

    // Everyone down: Anthropic and Mistral are cooling off, OpenAI now fails too.
    await assert.rejects(
      g.complete({ model: 'claude-sonnet-5', maxTokens: 100, user: 'q', purpose: 'test' }),
      (err: unknown) => err instanceof LlmUnavailableError,
    );
    assert.ok(notify.mock.calls.some((c) => (c.arguments as unknown as string[])[0] === 'ai-all-providers-failed'));
  });

  it('does not fall over for a BYOK client: their key, their error', async () => {
    const byok = { messages: { create: mock.fn(() => Promise.reject(anthropicError(401, 'invalid x-api-key'))), parse: mock.fn() } };
    const g = gateway({ ANTHROPIC_API_KEY: 'a', MISTRAL_API_KEY: 'm' });
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      g.complete({ model: 'claude-sonnet-5', maxTokens: 10, user: 'q', client: byok as any, purpose: 'test' }),
      /invalid x-api-key/,
    );
    assert.equal(fetchMock.mock.calls.length, 0);
    assert.equal(notify.mock.calls.length, 0);
  });

  it('treats a refusal as an answer, not a failure', async () => {
    const parse = mock.fn(() => Promise.resolve({ content: [], parsed_output: null, stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } }));
    const g = gateway({ ANTHROPIC_API_KEY: 'a', MISTRAL_API_KEY: 'm' }, { parse });
    const r = await g.complete({ model: 'claude-sonnet-5', maxTokens: 10, user: 'q', schema: Shape, purpose: 'test' });
    assert.equal(r.refused, true);
    assert.equal(r.parsed, undefined);
    assert.equal(fetchMock.mock.calls.length, 0);
  });

  it('rejects a fallback reply that does not match the schema and moves on', async () => {
    const parse = mock.fn(() => Promise.reject(anthropicError(429, 'rate limited')));
    fetchMock = queued([
      () => Promise.resolve(chatReply('{"answer":"missing score"}')),
      () => Promise.resolve(chatReply('{"answer":"fine","score":1}')),
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const g = gateway({ ANTHROPIC_API_KEY: 'a', MISTRAL_API_KEY: 'm', OPENAI_API_KEY: 'o' }, { parse });
    const r = await g.complete({ model: 'claude-sonnet-5', maxTokens: 10, user: 'q', schema: Shape, purpose: 'test' });
    assert.equal(r.provider, 'openai');
    assert.deepEqual(r.parsed, { answer: 'fine', score: 1 });
  });

  it('classifies failures', () => {
    assert.equal(classifyFailure(anthropicError(400, 'Your credit balance is too low')).kind, 'billing');
    assert.equal(classifyFailure(anthropicError(401, 'bad key')).kind, 'auth');
    assert.equal(classifyFailure(anthropicError(429, 'slow down')).kind, 'rate');
    assert.equal(classifyFailure(anthropicError(529, 'overloaded')).kind, 'server');
    assert.equal(classifyFailure(new TypeError('fetch failed')).kind, 'network');
    assert.equal(classifyFailure(new Error('reply did not match')).kind, 'other');
  });

  it('throws at once when nothing is configured', async () => {
    const g = gateway({});
    assert.equal(g.isConfigured, false);
    await assert.rejects(
      g.complete({ model: 'claude-sonnet-5', maxTokens: 10, user: 'q', purpose: 'test' }),
      (err: unknown) => err instanceof LlmUnavailableError,
    );
  });
});

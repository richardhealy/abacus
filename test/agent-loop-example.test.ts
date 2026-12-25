import type { LanguageModelV3CallOptions, LanguageModelV3Message } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';
import {
  InMemoryMeterSink,
  defaultPrices,
  usageHandler,
  type UsageReport,
} from '../src/index.js';
import {
  CACHE_TTL_MS,
  LOOKBACK_BLOCKS,
  SimulatedAnthropicCache,
  estimateTokens,
} from '../examples/agent-loop/simulated-anthropic.js';
import { runSupportAgent, tickets } from '../examples/agent-loop/support-agent.js';

const mark = { anthropic: { cacheControl: { type: 'ephemeral' } } };

/** A user message with one text part, optionally carrying a breakpoint. */
function user(text: string, marked = false): LanguageModelV3Message {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    ...(marked ? { providerOptions: mark } : {}),
  };
}

function call(prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions {
  return { prompt };
}

const long = 'x'.repeat(8000); // about 2000 estimated tokens

describe('SimulatedAnthropicCache', () => {
  it('neither reads nor writes when the request has no breakpoints', () => {
    const cache = new SimulatedAnthropicCache();
    const first = cache.process(call([user(long)]));
    const second = cache.process(call([user(long)]));
    expect(second).toEqual(first);
    expect(first.cacheRead + first.cacheWrite).toBe(0);
    expect(first.noCache).toBe(first.total);
    expect(cache.size).toBe(0);
  });

  it('writes a marked prefix once and reads it on the next request', () => {
    const cache = new SimulatedAnthropicCache();
    const prompt = [user(long, true), user('and a question')];
    const first = cache.process(call(prompt));
    const prefix = estimateTokens({ role: 'user', content: [{ type: 'text', text: long }] });
    expect(first).toEqual({ total: first.total, cacheRead: 0, cacheWrite: prefix, noCache: first.total - prefix });
    const second = cache.process(call(prompt));
    expect(second).toEqual({ total: first.total, cacheRead: prefix, cacheWrite: 0, noCache: first.total - prefix });
  });

  it('does not cache a prefix shorter than the minimum', () => {
    const cache = new SimulatedAnthropicCache();
    const prompt = [user('short', true)];
    cache.process(call(prompt));
    expect(cache.process(call(prompt)).cacheRead).toBe(0);
    expect(cache.size).toBe(0);
  });

  it('misses when an earlier block changes, because the cache is keyed by the whole prefix', () => {
    const cache = new SimulatedAnthropicCache();
    cache.process(call([user(long, true)]));
    const changed = cache.process(call([user(`${long}y`, true)]));
    expect(changed.cacheRead).toBe(0);
    expect(changed.cacheWrite).toBe(changed.total);
  });

  it('treats a marker on a message part like one on the message', () => {
    const cache = new SimulatedAnthropicCache();
    const prompt: LanguageModelV3Message[] = [
      { role: 'user', content: [{ type: 'text', text: long, providerOptions: mark }] },
    ];
    expect(cache.process(call(prompt)).cacheWrite).toBeGreaterThan(0);
    expect(cache.process(call(prompt)).cacheRead).toBeGreaterThan(0);
  });

  it('expires entries after five minutes and refreshes them on a hit', () => {
    let now = 0;
    const cache = new SimulatedAnthropicCache({ now: () => now });
    const prompt = [user(long, true)];
    cache.process(call(prompt));
    now = CACHE_TTL_MS - 1;
    expect(cache.process(call(prompt)).cacheRead).toBeGreaterThan(0); // refreshed here
    now = 2 * CACHE_TTL_MS - 2;
    expect(cache.process(call(prompt)).cacheRead).toBeGreaterThan(0);
    now = 3 * CACHE_TTL_MS;
    expect(cache.process(call(prompt)).cacheRead).toBe(0);
  });

  it(`looks back at most ${LOOKBACK_BLOCKS} blocks from a breakpoint for an earlier hit`, () => {
    const cache = new SimulatedAnthropicCache();
    const head = user(long, true);
    cache.process(call([head]));
    const filler = (n: number): LanguageModelV3Message[] =>
      Array.from({ length: n }, (_, i) => user(`turn ${i}`));
    const near = cache.process(call([head, ...filler(LOOKBACK_BLOCKS - 1).slice(0, -1), user('end', true)]));
    expect(near.cacheRead).toBeGreaterThan(0);
    const unmarked = { ...head, providerOptions: {} } as LanguageModelV3Message;
    const far = cache.process(call([unmarked, ...filler(LOOKBACK_BLOCKS), user('end', true)]));
    expect(far.cacheRead).toBe(0);
  });
});

describe('agent loop example (M7, definition of done item 5)', () => {
  async function runBoth() {
    const sink = new InMemoryMeterSink();
    const plain = await runSupportAgent({
      cached: false,
      sink,
      attribution: { tenant: 'acme', feature: 'support-agent' },
    });
    const cached = await runSupportAgent({
      cached: true,
      sink,
      attribution: { tenant: 'acme', feature: 'support-agent-cached' },
    });
    return { sink, plain, cached };
  }

  it('runs a multi-step tool loop per ticket and answers each one', async () => {
    const { plain, cached } = await runBoth();
    expect(cached.steps).toHaveLength(tickets.length * 4);
    expect(cached.replies).toEqual(plain.replies);
    expect(cached.replies[0]).toContain('$129.00');
  });

  it('sends the same input either way, and only the cached run reads from the cache', async () => {
    const { plain, cached } = await runBoth();
    expect(cached.steps.map((s) => s.input.total)).toEqual(plain.steps.map((s) => s.input.total));
    for (const { input } of plain.steps) expect(input.cacheRead + input.cacheWrite).toBe(0);
    const [first, ...rest] = cached.steps;
    expect(first?.input.cacheWrite).toBe(first?.input.total);
    for (const { input } of rest) {
      expect(input.cacheRead).toBeGreaterThan(input.total / 2);
      expect(input.noCache).toBe(0);
    }
  });

  it('carries the tools and system prompt over to the next ticket', async () => {
    const { cached } = await runBoth();
    const secondTicketFirstStep = cached.steps.find((s) => s.ticket === tickets[1]?.orderId && s.step === 1);
    expect(secondTicketFirstStep?.input.cacheRead).toBeGreaterThan(1024);
  });

  it('shows the saving in /usage, attributed to the feature that made it', async () => {
    const { sink } = await runBoth();
    const handler = usageHandler({ source: () => sink.records, prices: defaultPrices });
    const response = await handler(new Request('http://localhost/usage?dimension=feature'));
    expect(response.status).toBe(200);
    const report = (await response.json()) as UsageReport;

    const spend = new Map((report.byDimension.feature ?? []).map((e) => [e.key, e]));
    const cache = new Map((report.cache.byDimension.feature ?? []).map((e) => [e.key, e]));
    const plain = spend.get('support-agent');
    const cached = spend.get('support-agent-cached');
    expect(plain?.usage.inputTokens).toBe(cached?.usage.inputTokens);
    expect(cached?.cost).toBeLessThan((plain?.cost ?? 0) / 2);

    expect(cache.get('support-agent')?.hitRate).toBe(0);
    expect(cache.get('support-agent-cached')?.hitRate).toBeGreaterThan(0.8);
    // The reported saving is exactly the difference in billed spend.
    expect(cache.get('support-agent-cached')?.savings?.net).toBeCloseTo(
      (plain?.cost ?? 0) - (cached?.cost ?? 0),
      8,
    );
  });
});

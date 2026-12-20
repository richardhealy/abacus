import { describe, expect, it } from 'vitest';
import type { MeterRecord, TokenUsage } from '../src/index.js';
import {
  buildUsageReport,
  cacheHitRate,
  cacheSavingsOf,
  defaultPrices,
  summarizeCache,
} from '../src/index.js';

function usage(input: number, read: number, write: number): TokenUsage {
  return {
    inputTokens: input,
    outputTokens: 100,
    totalTokens: input + 100,
    cachedInputTokens: read,
    cacheWriteInputTokens: write,
    reasoningTokens: 0,
  };
}

function record(
  modelId: string,
  input: number,
  read: number,
  write: number,
  overrides: Partial<MeterRecord> = {},
): MeterRecord {
  return {
    modelId,
    provider: 'anthropic',
    timestamp: 1_000,
    latencyMs: 100,
    usage: usage(input, read, write),
    cost: 0.01,
    ...overrides,
  };
}

// A two-step agent loop on Sonnet 4 (input $3, cache read $0.30, cache write
// $3.75 per 1M): step 1 writes the 9,000-token prefix, step 2 reads it back and
// writes the 2,500 tokens the first step added.
const loop = [
  record('anthropic/claude-sonnet-4', 10_000, 0, 9_000),
  record('anthropic/claude-sonnet-4', 12_000, 9_000, 2_500),
];

describe('cacheHitRate', () => {
  it('is the share of input tokens read from the cache', () => {
    expect(cacheHitRate(usage(12_000, 9_000, 2_500))).toBe(0.75);
  });

  it('is 0, not NaN, when there was no input', () => {
    expect(cacheHitRate(usage(0, 0, 0))).toBe(0);
  });
});

describe('cacheSavingsOf', () => {
  it('nets the read discount against the write premium', () => {
    expect(cacheSavingsOf(loop, defaultPrices)).toEqual({
      readSavings: 0.0243, // 9,000 x ($3 - $0.30) / 1M
      writePremium: 0.008625, // 11,500 x ($3.75 - $3) / 1M
      net: 0.015675,
      unpricedCount: 0,
    });
  });

  it('is negative when a call only wrote to the cache', () => {
    const savings = cacheSavingsOf([loop[0] as MeterRecord], defaultPrices);
    expect(savings.readSavings).toBe(0);
    expect(savings.net).toBe(-0.00675);
  });

  it('charges no write premium for a model without a write rate', () => {
    // gpt-4o: input $2.50, cache read $1.25, no write rate.
    const savings = cacheSavingsOf([record('openai/gpt-4o', 4_000, 2_000, 500)], defaultPrices);
    expect(savings).toEqual({ readSavings: 0.0025, writePremium: 0, net: 0.0025, unpricedCount: 0 });
  });

  it('prices each record by its own model', () => {
    const mixed = [...loop, record('openai/gpt-4o', 4_000, 2_000, 0)];
    expect(cacheSavingsOf(mixed, defaultPrices).net).toBe(0.018175);
  });

  it('counts unpriced models instead of guessing a rate', () => {
    const savings = cacheSavingsOf(
      [...loop, record('acme/mystery-model', 50_000, 40_000, 0)],
      defaultPrices,
    );
    expect(savings.net).toBe(0.015675);
    expect(savings.unpricedCount).toBe(1);
  });

  it('treats records stored before cache writes were metered as writing nothing', () => {
    const old = record('anthropic/claude-sonnet-4', 12_000, 9_000, 0);
    // Simulate a record persisted by an earlier version without the field.
    delete (old.usage as Partial<TokenUsage>).cacheWriteInputTokens;
    expect(cacheSavingsOf([old], defaultPrices)).toEqual({
      readSavings: 0.0243,
      writePremium: 0,
      net: 0.0243,
      unpricedCount: 0,
    });
  });
});

describe('summarizeCache', () => {
  it('reports hit rate and token counts, with savings only when priced', () => {
    expect(summarizeCache(loop)).toEqual({
      hitRate: 9_000 / 22_000,
      readTokens: 9_000,
      writeTokens: 11_500,
      savings: null,
    });
    expect(summarizeCache(loop, defaultPrices).savings?.net).toBe(0.015675);
  });
});

describe('buildUsageReport cache section', () => {
  const records = [
    ...loop.map((r) => ({ ...r, attribution: { tenant: 'acme', feature: 'agent' } })),
    record('anthropic/claude-sonnet-4', 8_000, 0, 0, {
      cost: 0.5, // pricier, so globex leads the cost-sorted rollup
      attribution: { tenant: 'globex' },
    }),
  ];

  it('summarizes the whole window', () => {
    const report = buildUsageReport(records, { prices: defaultPrices });
    expect(report.cache.totals.hitRate).toBe(9_000 / 30_000);
    expect(report.cache.totals.savings?.net).toBe(0.015675);
  });

  it('attributes hit rate and savings per dimension value, in rollup order', () => {
    const report = buildUsageReport(records, { prices: defaultPrices });

    expect(report.byDimension.tenant?.map((e) => e.key)).toEqual(['globex', 'acme']);
    expect(report.cache.byDimension.tenant?.map((e) => e.key)).toEqual(['globex', 'acme']);
    const [globex, acme] = report.cache.byDimension.tenant ?? [];
    expect(globex).toMatchObject({ hitRate: 0, readTokens: 0, savings: { net: 0 } });
    expect(acme).toMatchObject({
      hitRate: 9_000 / 22_000,
      readTokens: 9_000,
      writeTokens: 11_500,
      savings: { net: 0.015675 },
    });
    // globex carries no feature, so it falls under the unattributed key.
    expect(report.cache.byDimension.feature?.map((e) => e.key).sort()).toEqual([
      '(unattributed)',
      'agent',
    ]);
  });

  it('honours the window and a custom unattributed key', () => {
    const report = buildUsageReport(
      [...records, record('anthropic/claude-sonnet-4', 9_000, 9_000, 0, { timestamp: 5_000 })],
      { until: 2_000, unattributedKey: 'none', dimensions: ['feature'] },
    );
    expect(report.cache.totals.readTokens).toBe(9_000);
    expect(report.cache.byDimension.feature?.map((e) => e.key).sort()).toEqual(['agent', 'none']);
    expect(Object.keys(report.cache.byDimension)).toEqual(['feature']);
  });

  it('leaves savings null without a price table', () => {
    const report = buildUsageReport(records);
    expect(report.cache.totals.savings).toBeNull();
    expect(report.cache.byDimension.tenant?.every((e) => e.savings === null)).toBe(true);
  });
});

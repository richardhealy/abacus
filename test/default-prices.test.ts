import type {
  LanguageModelV3,
  LanguageModelV3GenerateResult,
  LanguageModelV3Usage,
} from '@ai-sdk/provider';
import { generateText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import type { ModelPrice } from '../src/index.js';
import {
  BudgetLedger,
  InMemoryBudgetStore,
  InMemoryMeterSink,
  computeCost,
  defaultPrices,
  enforcementMiddleware,
  meteringMiddleware,
  priceFor,
} from '../src/index.js';

// Rates as published on 2 January 2027, USD per 1M tokens: base input, output,
// cache hit (read) and 5-minute cache write. Sources:
// https://platform.claude.com/docs/en/about-claude/pricing and
// https://developers.openai.com/api/docs/pricing.
const PUBLISHED: Record<string, ModelPrice> = {
  'claude-opus-5-6': { input: 4, output: 20, cachedInput: 0.2, cacheWriteInput: 5 },
  'claude-sonnet-5-6': { input: 2, output: 10, cachedInput: 0.1, cacheWriteInput: 2.5 },
  'claude-opus-4-6': { input: 5, output: 25, cachedInput: 0.5, cacheWriteInput: 6.25 },
  'claude-sonnet-4-6': { input: 3, output: 15, cachedInput: 0.3, cacheWriteInput: 3.75 },
  'claude-opus-4-5': { input: 5, output: 25, cachedInput: 0.5, cacheWriteInput: 6.25 },
  'claude-sonnet-4-5': { input: 3, output: 15, cachedInput: 0.3, cacheWriteInput: 3.75 },
  'claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.1, cacheWriteInput: 1.25 },
  'claude-opus-4-1': { input: 15, output: 75, cachedInput: 1.5, cacheWriteInput: 18.75 },
  'gpt-4.1': { input: 2, output: 8, cachedInput: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cachedInput: 0.1 },
};

// The ids the Claude API reports for the pre-4.6 models, from
// https://platform.claude.com/docs/en/about-claude/model-deprecations.
const DATED_IDS: Record<string, string> = {
  'claude-opus-4-5-20251101': 'claude-opus-4-5',
  'claude-sonnet-4-5-20250929': 'claude-sonnet-4-5',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
  'claude-opus-4-1-20250805': 'claude-opus-4-1',
};

const AT = Date.UTC(2027, 0, 2);

// 1000 fresh input, 2000 cache reads, 500 cache writes, 400 output tokens.
const usage: LanguageModelV3Usage = {
  inputTokens: { total: 3500, noCache: 1000, cacheRead: 2000, cacheWrite: 500 },
  outputTokens: { total: 400, text: 400, reasoning: 0 },
};

function mockModel(modelId: string): LanguageModelV3 {
  return new MockLanguageModelV3({
    provider: 'anthropic.messages',
    modelId,
    doGenerate: async (): Promise<LanguageModelV3GenerateResult> => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    }),
  });
}

describe('defaultPrices: newer models', () => {
  it.each(Object.entries(PUBLISHED))('prices %s at its published rate', (id, rate) => {
    expect(defaultPrices[id]).toEqual(rate);
  });

  it.each(Object.entries(DATED_IDS))(
    'prices the dated id %s as %s',
    (dated, undated) => {
      expect(priceFor(dated, defaultPrices)).toEqual(PUBLISHED[undated]);
      expect(priceFor(`anthropic/${dated}`, defaultPrices)).toEqual(PUBLISHED[undated]);
    },
  );

  it('keeps each 5-minute cache write at 1.25 times input on the Claude entries', () => {
    for (const [id, rate] of Object.entries(defaultPrices)) {
      if (!id.startsWith('claude-')) continue;
      expect(rate.cacheWriteInput, id).toBeCloseTo(rate.input * 1.25, 9);
    }
  });

  it('leaves Claude Haiku 5.5 unpriced, since its rate depends on prompt length', () => {
    expect(priceFor('claude-haiku-5-5', defaultPrices)).toBeUndefined();
  });

  it('computes a claude-sonnet-4-5 call at the published rates', () => {
    // 1000 × $3 + 2000 × $0.30 + 500 × $3.75 + 400 × $15, per 1M tokens.
    const cost = computeCost(
      'claude-sonnet-4-5-20250929',
      {
        inputTokens: 3500,
        outputTokens: 400,
        cachedInputTokens: 2000,
        cacheWriteInputTokens: 500,
        reasoningTokens: 0,
        totalTokens: 3900,
      },
      defaultPrices,
    );
    expect(cost?.totalCost).toBeCloseTo(0.011475, 9);
  });

  it('meters a claude-sonnet-4-5-20250929 call with a cost and no unpriced warning', async () => {
    const sink = new InMemoryMeterSink();
    const onUnpricedModel = vi.fn();
    const model = wrapLanguageModel({
      model: mockModel('claude-sonnet-4-5-20250929'),
      middleware: meteringMiddleware({ sink, prices: defaultPrices, onUnpricedModel }),
    });

    await generateText({ model, prompt: 'hi' });

    expect(sink.records[0]?.cost).toBeCloseTo(0.011475, 9);
    expect(onUnpricedModel).not.toHaveBeenCalled();
  });

  it('charges a claude-opus-4-6 call to a budget', async () => {
    const ledger = new BudgetLedger({
      store: new InMemoryBudgetStore(),
      budgets: [{ dimension: 'tenant', key: 'acme', window: 'monthly', hard: 1 }],
      now: () => AT,
    });
    const onUnpricedModel = vi.fn();
    const model = wrapLanguageModel({
      model: mockModel('claude-opus-4-6'),
      middleware: enforcementMiddleware({
        ledger,
        policy: {},
        prices: defaultPrices,
        now: () => AT,
        onUnpricedModel,
      }),
    });

    await generateText({ model, prompt: 'hi', providerOptions: { abacus: { tenant: 'acme' } } });

    // 1000 × $5 + 2000 × $0.50 + 500 × $6.25 + 400 × $25, per 1M tokens.
    const [state] = await ledger.check({ tenant: 'acme' }, AT);
    expect(state?.spent).toBeCloseTo(0.019125, 9);
    expect(onUnpricedModel).not.toHaveBeenCalled();
  });
});

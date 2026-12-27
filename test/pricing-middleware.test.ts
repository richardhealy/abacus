import type {
  LanguageModelV3,
  LanguageModelV3GenerateResult,
  LanguageModelV3Usage,
} from '@ai-sdk/provider';
import { generateText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import type { PriceTable } from '../src/index.js';
import { InMemoryMeterSink, defaultPrices, meteringMiddleware } from '../src/index.js';

const sampleUsage: LanguageModelV3Usage = {
  inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function mockModel(
  modelId = 'mock/opus',
  usage: LanguageModelV3Usage = sampleUsage,
): LanguageModelV3 {
  return new MockLanguageModelV3({
    provider: 'mock',
    modelId,
    doGenerate: async (): Promise<LanguageModelV3GenerateResult> => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    }),
  });
}

// 42 input @ $15/M = 0.00063, 8 output @ $75/M = 0.0006 → total 0.00123.
const prices: PriceTable = { 'mock/opus': { input: 15, output: 75 } };

describe('meteringMiddleware pricing', () => {
  it('attaches computed cost to the record when a price table is given', async () => {
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: mockModel(),
      middleware: meteringMiddleware({ sink, prices }),
    });

    await generateText({ model, prompt: 'hi' });

    expect(sink.records[0]?.cost).toBe(0.00123);
  });

  it('prices prompt-cache writes and reads at their own rates', async () => {
    // How Anthropic reports a call that writes 1000 prompt tokens to the cache
    // and reads 2000: total input includes both, noCache is the rest.
    const cachedUsage: LanguageModelV3Usage = {
      inputTokens: { total: 3100, noCache: 100, cacheRead: 2000, cacheWrite: 1000 },
      outputTokens: { total: 50, text: 50, reasoning: 0 },
    };
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: mockModel('mock/opus', cachedUsage),
      middleware: meteringMiddleware({
        sink,
        prices: {
          'mock/opus': { input: 15, output: 75, cachedInput: 1.5, cacheWriteInput: 18.75 },
        },
      }),
    });

    await generateText({ model, prompt: 'hi' });

    // 100 @ $15/M + 2000 @ $1.5/M + 1000 @ $18.75/M + 50 @ $75/M.
    expect(sink.records[0]?.usage.cacheWriteInputTokens).toBe(1000);
    expect(sink.records[0]?.cost).toBe(0.027);
  });

  it('omits cost entirely when no price table is configured', async () => {
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: mockModel(),
      middleware: meteringMiddleware({ sink }),
    });

    await generateText({ model, prompt: 'hi' });

    expect(sink.records[0]?.cost).toBeUndefined();
  });

  it('records without cost and warns once for an unpriced model', async () => {
    const onUnpricedModel = vi.fn();
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: mockModel(),
      middleware: meteringMiddleware({
        sink,
        prices: { 'other-model': { input: 1, output: 1 } },
        onUnpricedModel,
      }),
    });

    await generateText({ model, prompt: 'one' });
    await generateText({ model, prompt: 'two' });

    expect(sink.count).toBe(2);
    expect(sink.records[0]?.cost).toBeUndefined();
    expect(sink.records[1]?.cost).toBeUndefined();
    expect(onUnpricedModel).toHaveBeenCalledOnce();
    expect(onUnpricedModel).toHaveBeenCalledWith('mock/opus');
  });

  it('prices the dated snapshot id a provider reports against defaultPrices', async () => {
    // The Anthropic API reports dated ids such as claude-sonnet-4-20250514;
    // defaultPrices is keyed by claude-sonnet-4.
    const onUnpricedModel = vi.fn();
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: mockModel('claude-sonnet-4-20250514'),
      middleware: meteringMiddleware({ sink, prices: defaultPrices, onUnpricedModel }),
    });

    await generateText({ model, prompt: 'hi' });

    // 42 input @ $3/M = 0.000126, 8 output @ $15/M = 0.00012 → 0.000246.
    expect(sink.records[0]?.cost).toBe(0.000246);
    expect(onUnpricedModel).not.toHaveBeenCalled();
  });

  it('sums cost across records via the sink rollup', async () => {
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: mockModel(),
      middleware: meteringMiddleware({ sink, prices }),
    });

    await generateText({ model, prompt: 'one' });
    await generateText({ model, prompt: 'two' });
    await generateText({ model, prompt: 'three' });

    expect(sink.totalCost()).toBe(0.00369);
  });
});

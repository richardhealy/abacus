/**
 * Prompt-cache hit rate and savings (M7). {@link summarizeCache} turns a set of
 * metered records into a {@link CacheSummary}: the share of input tokens served
 * from the provider's prompt cache, and (given a price table) how much that
 * caching saved against sending every input token at the full input rate, net
 * of the premium Anthropic charges for cache writes.
 *
 * Pure and dependency-free, so the usage report, the dashboard and an offline
 * script all measure caching the same way.
 *
 * @module
 */
import type { MeterRecord, TokenUsage } from '../middleware/types.js';
import { priceFor } from '../pricing/cost.js';
import type { PriceTable } from '../pricing/types.js';

const NANO = 1e9;
const PER_MILLION = 1_000_000;

/**
 * What prompt caching saved over a set of calls, in US dollars, compared with
 * the same calls billed with no cache at all (every input token at the model's
 * full input rate).
 */
export interface CacheSavings {
  /**
   * Saved on cache reads: read tokens times the gap between the input rate and
   * the cache-read rate.
   */
  readSavings: number;
  /**
   * Paid on top for cache writes: write tokens times the gap between the
   * cache-write rate and the input rate. Zero for providers with no write
   * premium (OpenAI, Gemini's implicit caching).
   */
  writePremium: number;
  /** `readSavings - writePremium`. Negative when writes cost more than reads saved. */
  net: number;
  /**
   * Calls whose model is not in the price table. They add nothing to the
   * amounts above, so a non-zero count means the savings are understated.
   */
  unpricedCount: number;
}

/** Prompt-cache figures for a set of metered calls. */
export interface CacheSummary {
  /**
   * Share of input tokens served from the prompt cache:
   * `cachedInputTokens / inputTokens`, from 0 to 1. Cache writes count as
   * misses (they are input the cache did not have). `0` when there was no input.
   */
  hitRate: number;
  /** Input tokens read from the cache. */
  readTokens: number;
  /** Input tokens written to the cache. */
  writeTokens: number;
  /**
   * Dollar savings, or `null` when no price table was given (hit rate needs no
   * prices; savings do).
   */
  savings: CacheSavings | null;
}

/**
 * The share of `usage.inputTokens` served from the prompt cache, from 0 to 1.
 * Returns `0` when there was no input, so an empty window reads as "no hits"
 * rather than `NaN`.
 */
export function cacheHitRate(usage: TokenUsage): number {
  if (usage.inputTokens <= 0) return 0;
  return usage.cachedInputTokens / usage.inputTokens;
}

/**
 * Dollar savings from prompt caching across `records`, priced from `prices`.
 *
 * Each record is priced by its own `modelId` (with the same bare-id fallback as
 * cost metering), so a window that mixes models is measured correctly. A
 * record whose model has no price adds to {@link CacheSavings.unpricedCount}
 * and nothing else. Amounts are rounded to nano-dollar precision once, after
 * summing, so they stay deterministic.
 */
export function cacheSavingsOf(
  records: readonly MeterRecord[],
  prices: PriceTable,
): CacheSavings {
  let readSavings = 0;
  let writePremium = 0;
  let unpricedCount = 0;

  for (const record of records) {
    const price = priceFor(record.modelId, prices);
    if (price === undefined) {
      unpricedCount += 1;
      continue;
    }
    const readRate = price.cachedInput ?? price.input;
    const writeRate = price.cacheWriteInput ?? price.input;
    // `?? 0`: records stored before cache writes were metered lack the field.
    const writeTokens = record.usage.cacheWriteInputTokens ?? 0;
    readSavings += (record.usage.cachedInputTokens * (price.input - readRate)) / PER_MILLION;
    writePremium += (writeTokens * (writeRate - price.input)) / PER_MILLION;
  }

  const round = (amount: number): number => Math.round(amount * NANO) / NANO;
  return {
    readSavings: round(readSavings),
    writePremium: round(writePremium),
    net: round(readSavings - writePremium),
    unpricedCount,
  };
}

/**
 * Summarize prompt caching across `records`: hit rate and token counts always,
 * dollar savings when `prices` is given.
 */
export function summarizeCache(
  records: readonly MeterRecord[],
  prices?: PriceTable,
): CacheSummary {
  let inputTokens = 0;
  let readTokens = 0;
  let writeTokens = 0;
  for (const record of records) {
    inputTokens += record.usage.inputTokens;
    readTokens += record.usage.cachedInputTokens;
    writeTokens += record.usage.cacheWriteInputTokens ?? 0;
  }
  return {
    hitRate: inputTokens > 0 ? readTokens / inputTokens : 0,
    readTokens,
    writeTokens,
    savings: prices === undefined ? null : cacheSavingsOf(records, prices),
  };
}

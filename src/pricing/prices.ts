/**
 * The bundled {@link defaultPrices} table: published-rate list prices, in USD per
 * 1M tokens, so the package prices common models out of the box. Deliberately
 * plain, auditable data — a deployment with negotiated rates passes its own
 * {@link PriceTable} to override it without code changes.
 *
 * @module
 */
import type { PriceTable } from './types.js';

/**
 * Bundled list prices, in **USD per 1M tokens**, keyed by bare model id.
 *
 * These mirror published provider rate cards and exist so the package works out
 * of the box, but they are deliberately plain data: deployments with negotiated
 * rates (or newer models) pass their own {@link PriceTable} to override this
 * without code changes. Treat this table as a starting point and verify it
 * against your provider's current pricing — that verification is the whole point
 * of keeping the numbers in one auditable place.
 *
 * `cachedInput` is the prompt-cache *read* rate and `cacheWriteInput` the
 * prompt-cache *write* rate. The Anthropic write rates are the 5-minute cache
 * (1.25 times input); writes to the 1-hour cache cost 2 times input, so a
 * deployment that uses it should override them. OpenAI and Gemini do not charge
 * extra for writes, so their models leave `cacheWriteInput` out and writes are
 * billed at the input rate.
 *
 * Rates were last checked on 2 January 2027 against
 * https://platform.claude.com/docs/en/about-claude/pricing and
 * https://developers.openai.com/api/docs/pricing; model ids against
 * https://platform.claude.com/docs/en/about-claude/model-deprecations. Claude
 * Haiku 5.5 is left out: its rate depends on prompt length (over 100,000
 * tokens costs five times as much), which a flat {@link ModelPrice} cannot
 * express. The Gemini rates and the older Claude entries were not rechecked.
 */
export const defaultPrices: PriceTable = {
  // --- Anthropic Claude ---
  // Current models (dateless ids are pinned snapshots from the 4.6 generation on).
  'claude-opus-5-6': {
    input: 4,
    output: 20,
    cachedInput: 0.2,
    cacheWriteInput: 5,
  },
  'claude-sonnet-5-6': {
    input: 2,
    output: 10,
    cachedInput: 0.1,
    cacheWriteInput: 2.5,
  },
  'claude-opus-4-6': {
    input: 5,
    output: 25,
    cachedInput: 0.5,
    cacheWriteInput: 6.25,
  },
  'claude-sonnet-4-6': {
    input: 3,
    output: 15,
    cachedInput: 0.3,
    cacheWriteInput: 3.75,
  },
  // 4.5 and 4.1 models, reported by the API under dated ids such as
  // claude-sonnet-4-5-20250929 (Opus 4.1 and Sonnet 4.5 are retired on the
  // Claude API; their rates still price older records).
  'claude-opus-4-5': {
    input: 5,
    output: 25,
    cachedInput: 0.5,
    cacheWriteInput: 6.25,
  },
  'claude-sonnet-4-5': {
    input: 3,
    output: 15,
    cachedInput: 0.3,
    cacheWriteInput: 3.75,
  },
  'claude-haiku-4-5': {
    input: 1,
    output: 5,
    cachedInput: 0.1,
    cacheWriteInput: 1.25,
  },
  'claude-opus-4-1': {
    input: 15,
    output: 75,
    cachedInput: 1.5,
    cacheWriteInput: 18.75,
  },
  // Earlier models.
  'claude-opus-4': {
    input: 15,
    output: 75,
    cachedInput: 1.5,
    cacheWriteInput: 18.75,
  },
  'claude-sonnet-4': {
    input: 3,
    output: 15,
    cachedInput: 0.3,
    cacheWriteInput: 3.75,
  },
  'claude-haiku-4': {
    input: 0.8,
    output: 4,
    cachedInput: 0.08,
    cacheWriteInput: 1,
  },
  'claude-3-5-haiku': {
    input: 0.8,
    output: 4,
    cachedInput: 0.08,
    cacheWriteInput: 1,
  },

  // --- OpenAI ---
  'gpt-4o': { input: 2.5, output: 10, cachedInput: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cachedInput: 0.075 },
  'gpt-4.1': { input: 2, output: 8, cachedInput: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cachedInput: 0.1 },

  // --- Google Gemini ---
  'gemini-2.5-pro': { input: 1.25, output: 10, cachedInput: 0.31 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.075 },
};

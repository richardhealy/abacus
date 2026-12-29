/**
 * Deterministic cost math (M2). {@link priceFor} looks a model up in a {@link
 * PriceTable} (exact id, then undated and bare-id fallbacks), {@link costOf} turns usage and a
 * price into a per-category {@link CostBreakdown}, and {@link computeCost}
 * combines the two. Every amount is rounded to nano-dollars so summing thousands
 * of small costs never drifts — the property that makes spend auditable.
 *
 * @module
 */
import type { TokenUsage } from '../middleware/types.js';
import type { CostBreakdown, ModelPrice, PriceTable } from './types.js';

/** One billion — the scale at which costs are rounded (nano-dollars). */
const NANO = 1e9;

/**
 * Cost, in USD, of `tokens` priced at `ratePerMillion` USD per 1M tokens,
 * rounded to the nearest nano-dollar.
 *
 * Rounding to a fixed scale is what makes the math deterministic and auditable:
 * `tokens * rate / 1_000_000` in IEEE-754 leaves tiny dust (e.g.
 * `0.30000000000000004`) that accumulates over thousands of calls. Collapsing
 * each component to nano-dollar precision keeps rollups exact to nine decimals.
 */
function usd(tokens: number, ratePerMillion: number): number {
  return Math.round(((tokens * ratePerMillion) / 1_000_000) * NANO) / NANO;
}

/**
 * A trailing release-date suffix on a model id: Anthropic's `-20250514` or
 * OpenAI's `-2024-08-06`. Providers report these dated snapshot ids (the
 * Anthropic API returns them even when the request used an alias), while the
 * price table is keyed by the undated id, which has the same rate.
 */
const SNAPSHOT_DATE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * Look up the price for `modelId` in `table`.
 *
 * Tries an exact key match first, then the id without a trailing snapshot date
 * (`claude-sonnet-4-20250514` resolves against `claude-sonnet-4`,
 * `gpt-4o-2024-08-06` against `gpt-4o`), then the same two lookups on the bare
 * model id (the segment after the last `/`), so a gateway-qualified id like
 * `"anthropic/claude-opus-4"` resolves against a table keyed by
 * `"claude-opus-4"`. Only the date is dropped: `claude-opus-4-5` is a different
 * model from `claude-opus-4` and stays unpriced unless the table has it.
 * Returns `undefined` when the model is not priced; callers decide whether an
 * unpriced model is an error.
 */
export function priceFor(
  modelId: string,
  table: PriceTable,
): ModelPrice | undefined {
  const slash = modelId.lastIndexOf('/');
  const candidates =
    slash === -1 ? [modelId] : [modelId, modelId.slice(slash + 1)];
  for (const id of candidates) {
    const exact = table[id];
    if (exact !== undefined) return exact;
    const undated = id.replace(SNAPSHOT_DATE, '');
    if (undated !== id) {
      const price = table[undated];
      if (price !== undefined) return price;
    }
  }
  return undefined;
}

/**
 * Compute the per-category {@link CostBreakdown} for `usage` at `price`.
 *
 * Cache reads and cache writes are both subsets of `inputTokens`, so each is
 * billed at its own rate (the discounted read rate, the write rate) and only
 * the remainder at the full input rate. Reasoning tokens are a subset of `outputTokens` and are already covered
 * by the output rate, so they are not charged again.
 *
 * Pure and deterministic: the same usage and price always yield the same
 * numbers.
 */
export function costOf(usage: TokenUsage, price: ModelPrice): CostBreakdown {
  const cacheReadRate = price.cachedInput ?? price.input;
  const cacheWriteRate = price.cacheWriteInput ?? price.input;
  const uncachedInputTokens =
    usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens;

  const inputCost = usd(uncachedInputTokens, price.input);
  const cachedInputCost = usd(usage.cachedInputTokens, cacheReadRate);
  const cacheWriteInputCost = usd(usage.cacheWriteInputTokens, cacheWriteRate);
  const outputCost = usd(usage.outputTokens, price.output);

  return {
    inputCost,
    cachedInputCost,
    cacheWriteInputCost,
    outputCost,
    totalCost:
      Math.round(
        (inputCost + cachedInputCost + cacheWriteInputCost + outputCost) * NANO,
      ) / NANO,
    currency: 'USD',
  };
}

/**
 * Resolve the price for `modelId` from `table` and compute the cost of `usage`.
 * Returns `undefined` when the model is not priced.
 *
 * A convenience over `priceFor` + `costOf` for the common case of pricing a
 * metered call straight from a table.
 */
export function computeCost(
  modelId: string,
  usage: TokenUsage,
  table: PriceTable,
): CostBreakdown | undefined {
  const price = priceFor(modelId, table);
  return price === undefined ? undefined : costOf(usage, price);
}

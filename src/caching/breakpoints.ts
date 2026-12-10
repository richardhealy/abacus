/**
 * Prompt-cache breakpoint planning (M7). An agent loop re-sends the same
 * prefix on every step: tool schemas, the system prompt and every earlier
 * turn. {@link planCacheBreakpoints} decides where Anthropic `cache_control`
 * breakpoints go on that prefix, {@link applyCacheBreakpoints} writes them into
 * the call as `providerOptions.anthropic.cacheControl`, and {@link
 * promptCacheMiddleware} does both on every call of a wrapped model.
 *
 * The plan follows Anthropic's multi-turn pattern. The final message gets a
 * breakpoint so this step writes the whole prompt to the cache; the message
 * that was final on the previous step (the last one before the latest
 * assistant turn) gets one so this step reads what the previous step wrote.
 * The last tool definition and the leading system prompt get one each, so
 * calls that share tools and system but not history still hit the cache.
 * Anthropic allows at most four breakpoints per request, and breakpoints the
 * caller already placed count against that limit.
 *
 * Markers are only provider options: other providers ignore them, and the
 * resulting cache reads and writes are metered by {@link meteringMiddleware}
 * like any other usage.
 *
 * @module
 */
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Middleware,
  LanguageModelV3ProviderTool,
  SharedV3ProviderOptions,
} from '@ai-sdk/provider';

/** The most `cache_control` breakpoints Anthropic accepts in one request. */
export const MAX_CACHE_BREAKPOINTS = 4;

/** The provider-options key the Anthropic provider reads cache markers from. */
export const ANTHROPIC_PROVIDER_KEY = 'anthropic';

/**
 * Why a breakpoint sits where it does, in the order they are chosen when the
 * budget is short:
 * - `final`: the last message, so this step writes the whole prompt.
 * - `previous`: the message that ended the previous step's prompt, so this
 *   step reads what that step wrote.
 * - `system`: the end of the leading system prompt.
 * - `tools`: the last function tool definition.
 */
export type CacheBreakpointReason = 'final' | 'previous' | 'system' | 'tools';

/** One planned breakpoint. */
export type CacheBreakpoint =
  | { target: 'message'; index: number; reason: Exclude<CacheBreakpointReason, 'tools'> }
  | { target: 'tool'; index: number; reason: 'tools' };

/** The breakpoints to add to one call, plus how many it already had. */
export interface CacheBreakpointPlan {
  /** Breakpoints to add, in priority order. Never more than the free budget. */
  breakpoints: CacheBreakpoint[];
  /** Breakpoints the caller had already placed on the prompt or tools. */
  existing: number;
}

/** Options for {@link planCacheBreakpoints} and {@link promptCacheMiddleware}. */
export interface CacheBreakpointOptions {
  /**
   * Upper limit on breakpoints in the request, counting ones already present.
   * Defaults to (and is capped at) {@link MAX_CACHE_BREAKPOINTS}.
   */
  maxBreakpoints?: number;
}

/** The part of a call the planner looks at. */
export interface CacheablePrompt {
  prompt: LanguageModelV3Message[];
  tools?: Array<LanguageModelV3FunctionTool | LanguageModelV3ProviderTool>;
}

function hasCacheControl(providerOptions: SharedV3ProviderOptions | undefined): boolean {
  const anthropic = providerOptions?.[ANTHROPIC_PROVIDER_KEY];
  return anthropic != null && (anthropic.cacheControl ?? anthropic.cache_control) != null;
}

function messageHasCacheControl(message: LanguageModelV3Message): boolean {
  if (hasCacheControl(message.providerOptions)) return true;
  if (typeof message.content === 'string') return false;
  return message.content.some((part) => hasCacheControl(part.providerOptions));
}

function countExisting(call: CacheablePrompt): number {
  let count = 0;
  for (const tool of call.tools ?? []) {
    if (tool.type === 'function' && hasCacheControl(tool.providerOptions)) count++;
  }
  for (const message of call.prompt) {
    if (hasCacheControl(message.providerOptions)) count++;
    if (typeof message.content !== 'string') {
      for (const part of message.content) {
        if (hasCacheControl(part.providerOptions)) count++;
      }
    }
  }
  return count;
}

function resolveMax(maxBreakpoints: number | undefined): number {
  if (maxBreakpoints === undefined) return MAX_CACHE_BREAKPOINTS;
  if (!Number.isInteger(maxBreakpoints) || maxBreakpoints < 0) {
    throw new RangeError(
      `[abacus] maxBreakpoints must be a whole number from 0 to ${MAX_CACHE_BREAKPOINTS}, got ${String(maxBreakpoints)}`,
    );
  }
  return Math.min(maxBreakpoints, MAX_CACHE_BREAKPOINTS);
}

/**
 * Decide where to put `cache_control` breakpoints on a call's prompt and
 * tools. Pure: it reads the call and returns a plan without changing anything.
 * Positions that already carry a breakpoint are skipped, and existing
 * breakpoints use up the budget first.
 *
 * @throws RangeError when `maxBreakpoints` is negative or not a whole number.
 */
export function planCacheBreakpoints(
  call: CacheablePrompt,
  options: CacheBreakpointOptions = {},
): CacheBreakpointPlan {
  const max = resolveMax(options.maxBreakpoints);
  const existing = countExisting(call);
  const { prompt } = call;
  const candidates: CacheBreakpoint[] = [];

  const finalIndex = prompt.length - 1;
  if (finalIndex >= 0 && prompt[finalIndex]?.role !== 'system') {
    candidates.push({ target: 'message', index: finalIndex, reason: 'final' });
  }

  let lastAssistant = -1;
  for (let i = finalIndex; i >= 0; i--) {
    if (prompt[i]?.role === 'assistant') {
      lastAssistant = i;
      break;
    }
  }
  const previousIndex = lastAssistant - 1;
  if (previousIndex >= 0 && prompt[previousIndex]?.role !== 'system') {
    candidates.push({ target: 'message', index: previousIndex, reason: 'previous' });
  }

  let systemEnd = -1;
  while (prompt[systemEnd + 1]?.role === 'system') systemEnd++;
  if (systemEnd >= 0) {
    candidates.push({ target: 'message', index: systemEnd, reason: 'system' });
  }

  const tools = call.tools ?? [];
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i]?.type === 'function') {
      candidates.push({ target: 'tool', index: i, reason: 'tools' });
      break;
    }
  }

  const budget = Math.max(0, max - existing);
  const breakpoints: CacheBreakpoint[] = [];
  for (const candidate of candidates) {
    if (breakpoints.length >= budget) break;
    if (candidate.target === 'message') {
      const message = prompt[candidate.index];
      if (message === undefined || messageHasCacheControl(message)) continue;
    } else {
      const tool = tools[candidate.index];
      if (tool === undefined || (tool.type === 'function' && hasCacheControl(tool.providerOptions))) continue;
    }
    breakpoints.push(candidate);
  }
  return { breakpoints, existing };
}

function withCacheControl<T extends { providerOptions?: SharedV3ProviderOptions }>(item: T): T {
  return {
    ...item,
    providerOptions: {
      ...item.providerOptions,
      [ANTHROPIC_PROVIDER_KEY]: {
        ...item.providerOptions?.[ANTHROPIC_PROVIDER_KEY],
        cacheControl: { type: 'ephemeral' },
      },
    },
  };
}

/**
 * Return a copy of the call with the plan's breakpoints written in as
 * `providerOptions.anthropic.cacheControl: { type: 'ephemeral' }` (Anthropic's
 * 5-minute cache). The input is not changed, and other provider options on the
 * same message or tool are kept.
 */
export function applyCacheBreakpoints<T extends CacheablePrompt>(
  call: T,
  plan: CacheBreakpointPlan,
): T {
  if (plan.breakpoints.length === 0) return call;
  const prompt = [...call.prompt];
  const tools = call.tools === undefined ? undefined : [...call.tools];
  for (const breakpoint of plan.breakpoints) {
    if (breakpoint.target === 'message') {
      const message = prompt[breakpoint.index];
      if (message !== undefined) prompt[breakpoint.index] = withCacheControl(message);
    } else if (tools !== undefined) {
      const tool = tools[breakpoint.index];
      if (tool !== undefined && tool.type === 'function') {
        tools[breakpoint.index] = withCacheControl(tool);
      }
    }
  }
  return { ...call, prompt, ...(tools === undefined ? {} : { tools }) };
}

/**
 * Middleware that plans and places prompt-cache breakpoints on every call of
 * the wrapped model (buffered and streaming). Combine it with the metering
 * middleware to see the cache reads and writes it produces:
 *
 * ```ts
 * const model = wrapLanguageModel({
 *   model: anthropic('claude-sonnet-4-5'),
 *   middleware: [meteringMiddleware({ sink, prices: defaultPrices }), promptCacheMiddleware()],
 * });
 * ```
 *
 * @throws RangeError at construction when `maxBreakpoints` is invalid.
 */
export function promptCacheMiddleware(
  options: CacheBreakpointOptions = {},
): LanguageModelV3Middleware {
  resolveMax(options.maxBreakpoints);
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }): Promise<LanguageModelV3CallOptions> =>
      applyCacheBreakpoints(params, planCacheBreakpoints(params, options)),
  };
}

/**
 * A stand-in for Anthropic's prompt cache, so the agent-loop example can run
 * offline and still produce cache reads and writes that depend on where the
 * `cache_control` breakpoints actually are.
 *
 * It follows the documented rules closely enough to be useful, and no closer:
 *
 * - The prompt is read as blocks in Anthropic's order: tool definitions, then
 *   system messages, then the conversation. Each tool and each message counts
 *   as one block.
 * - A block with `providerOptions.anthropic.cacheControl` (on the message, the
 *   tool or any of the message's parts) is a breakpoint. The prefix ending at
 *   that block is written to the cache, if it is at least
 *   {@link SimulatedCacheOptions.minCacheableTokens} long.
 * - A request reads the longest cached prefix that ends at, or at most
 *   {@link LOOKBACK_BLOCKS} blocks before, one of its breakpoints. A request
 *   with no breakpoints neither reads nor writes.
 * - Tokens from the end of the read prefix to the last cacheable breakpoint
 *   are billed as cache writes; the rest of the prompt is ordinary input.
 * - Entries live for five minutes and each hit refreshes them.
 *
 * Token counts are an estimate (four characters of the block's JSON per
 * token), so the numbers have the right shape but are not what Anthropic's
 * tokenizer would report for the same text.
 *
 * @module
 */
import { createHash } from 'node:crypto';
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  SharedV3ProviderOptions,
} from '@ai-sdk/provider';

/** How far back from a breakpoint Anthropic looks for an earlier cache hit. */
export const LOOKBACK_BLOCKS = 20;

/** Anthropic's minimum cacheable prompt length for Sonnet and Opus models. */
export const DEFAULT_MIN_CACHEABLE_TOKENS = 1024;

/** The 5-minute (`ephemeral`) cache lifetime. */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/** Input-token split for one request, as Anthropic's usage block reports it. */
export interface SimulatedInputUsage {
  /** Every input token in the request. */
  total: number;
  /** Tokens read from the cache. */
  cacheRead: number;
  /** Tokens written to the cache. */
  cacheWrite: number;
  /** Tokens neither read from nor written to the cache. */
  noCache: number;
}

/** Options for {@link SimulatedAnthropicCache}. */
export interface SimulatedCacheOptions {
  /** Prefixes shorter than this are never cached. Defaults to 1024. */
  minCacheableTokens?: number;
  /** Clock in epoch ms, for testing expiry. Defaults to `Date.now`. */
  now?: () => number;
}

interface Block {
  tokens: number;
  breakpoint: boolean;
}

function hasCacheControl(providerOptions: SharedV3ProviderOptions | undefined): boolean {
  const anthropic = providerOptions?.anthropic;
  return anthropic != null && (anthropic.cacheControl ?? anthropic.cache_control) != null;
}

function messageHasCacheControl(message: LanguageModelV3Message): boolean {
  if (hasCacheControl(message.providerOptions)) return true;
  if (typeof message.content === 'string') return false;
  return message.content.some((part) => hasCacheControl(part.providerOptions));
}

/** Estimated tokens for a piece of prompt: four characters of its JSON per token. */
export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

/** Strip provider options so a breakpoint marker does not change a block's identity. */
function contentOf(message: LanguageModelV3Message): unknown {
  const content =
    typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => ({ ...part, providerOptions: undefined }));
  return { role: message.role, content };
}

function blocksOf(params: LanguageModelV3CallOptions): { blocks: Block[]; keys: string[] } {
  const items: Array<{ content: unknown; breakpoint: boolean }> = [];
  for (const tool of params.tools ?? []) {
    if (tool.type !== 'function') continue;
    const { providerOptions, ...definition } = tool;
    items.push({ content: definition, breakpoint: hasCacheControl(providerOptions) });
  }
  const system = params.prompt.filter((message) => message.role === 'system');
  const rest = params.prompt.filter((message) => message.role !== 'system');
  for (const message of [...system, ...rest]) {
    items.push({ content: contentOf(message), breakpoint: messageHasCacheControl(message) });
  }

  const blocks: Block[] = [];
  const keys: string[] = [];
  let key = '';
  for (const item of items) {
    key = createHash('sha256').update(key).update(JSON.stringify(item.content)).digest('hex');
    keys.push(key);
    blocks.push({ tokens: estimateTokens(item.content), breakpoint: item.breakpoint });
  }
  return { blocks, keys };
}

/**
 * An in-memory prompt cache with Anthropic's read and write rules. One
 * instance plays the part of the provider's cache for every call that shares
 * it, the way one Anthropic organisation shares a cache across requests.
 */
export class SimulatedAnthropicCache {
  readonly #entries = new Map<string, number>();
  readonly #minTokens: number;
  readonly #now: () => number;

  constructor(options: SimulatedCacheOptions = {}) {
    this.#minTokens = options.minCacheableTokens ?? DEFAULT_MIN_CACHEABLE_TOKENS;
    this.#now = options.now ?? Date.now;
  }

  /** Number of live cache entries. */
  get size(): number {
    const now = this.#now();
    let live = 0;
    for (const expiry of this.#entries.values()) if (expiry > now) live++;
    return live;
  }

  /**
   * Work out the input-token split for one request and update the cache the
   * way the provider would: refresh what it read, store what it wrote.
   */
  process(params: LanguageModelV3CallOptions): SimulatedInputUsage {
    const now = this.#now();
    const { blocks, keys } = blocksOf(params);
    const prefix: number[] = [];
    let running = 0;
    for (const block of blocks) {
      running += block.tokens;
      prefix.push(running);
    }
    const total = running;
    const breakpoints = blocks.flatMap((block, index) => (block.breakpoint ? [index] : []));
    if (breakpoints.length === 0) return { total, cacheRead: 0, cacheWrite: 0, noCache: total };

    const live = (index: number): boolean => (this.#entries.get(keys[index] ?? '') ?? 0) > now;
    let readEnd = -1;
    for (const breakpoint of breakpoints) {
      for (let i = breakpoint; i >= Math.max(0, breakpoint - LOOKBACK_BLOCKS + 1); i--) {
        if (i <= readEnd) break;
        if (live(i)) {
          readEnd = i;
          break;
        }
      }
    }
    const cacheRead = readEnd >= 0 ? (prefix[readEnd] ?? 0) : 0;
    if (readEnd >= 0) this.#entries.set(keys[readEnd] ?? '', now + CACHE_TTL_MS);

    let writeEnd = -1;
    for (const breakpoint of breakpoints) {
      if ((prefix[breakpoint] ?? 0) < this.#minTokens) continue;
      writeEnd = Math.max(writeEnd, breakpoint);
      if (!live(breakpoint)) this.#entries.set(keys[breakpoint] ?? '', now + CACHE_TTL_MS);
    }
    const cacheWrite = writeEnd > readEnd ? (prefix[writeEnd] ?? 0) - cacheRead : 0;
    return { total, cacheRead, cacheWrite, noCache: total - cacheRead - cacheWrite };
  }
}

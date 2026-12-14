import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3GenerateResult,
  LanguageModelV3Message,
} from '@ai-sdk/provider';
import { generateText, jsonSchema, streamText, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  InMemoryMeterSink,
  MAX_CACHE_BREAKPOINTS,
  applyCacheBreakpoints,
  meteringMiddleware,
  planCacheBreakpoints,
  promptCacheMiddleware,
} from '../src/index.js';

const marker = { anthropic: { cacheControl: { type: 'ephemeral' } } };

const system: LanguageModelV3Message = { role: 'system', content: 'You are a planner.' };
const user = (text: string): LanguageModelV3Message => ({
  role: 'user',
  content: [{ type: 'text', text }],
});
const assistantCall = (id: string): LanguageModelV3Message => ({
  role: 'assistant',
  content: [{ type: 'tool-call', toolCallId: id, toolName: 'search', input: {} }],
});
const toolResult = (id: string): LanguageModelV3Message => ({
  role: 'tool',
  content: [
    {
      type: 'tool-result',
      toolCallId: id,
      toolName: 'search',
      output: { type: 'text', value: 'found' },
    },
  ],
});
const fnTool = (name: string): LanguageModelV3FunctionTool => ({
  type: 'function',
  name,
  inputSchema: { type: 'object', properties: {} },
});

describe('planCacheBreakpoints', () => {
  it('marks the final message, system prompt and last tool on the first step', () => {
    const plan = planCacheBreakpoints({
      prompt: [system, user('plan a trip')],
      tools: [fnTool('search'), fnTool('book')],
    });
    expect(plan.existing).toBe(0);
    expect(plan.breakpoints).toEqual([
      { target: 'message', index: 1, reason: 'final' },
      { target: 'message', index: 0, reason: 'system' },
      { target: 'tool', index: 1, reason: 'tools' },
    ]);
  });

  it('marks the previous step end so a later agent step reads what it wrote', () => {
    // Step 1 sent [system, user] and wrote the cache at the user message.
    // Step 2 adds the assistant tool call and its result.
    const plan = planCacheBreakpoints({
      prompt: [system, user('plan a trip'), assistantCall('c1'), toolResult('c1')],
      tools: [fnTool('search')],
    });
    expect(plan.breakpoints).toEqual([
      { target: 'message', index: 3, reason: 'final' },
      { target: 'message', index: 1, reason: 'previous' },
      { target: 'message', index: 0, reason: 'system' },
      { target: 'tool', index: 0, reason: 'tools' },
    ]);
  });

  it('moves the previous breakpoint forward as the loop grows', () => {
    const plan = planCacheBreakpoints({
      prompt: [
        system,
        user('plan a trip'),
        assistantCall('c1'),
        toolResult('c1'),
        assistantCall('c2'),
        toolResult('c2'),
      ],
    });
    expect(plan.breakpoints.slice(0, 2)).toEqual([
      { target: 'message', index: 5, reason: 'final' },
      { target: 'message', index: 3, reason: 'previous' },
    ]);
  });

  it('marks the end of a multi-message leading system block', () => {
    const second: LanguageModelV3Message = { role: 'system', content: 'Be brief.' };
    const plan = planCacheBreakpoints({ prompt: [system, second, user('hi')] });
    expect(plan.breakpoints).toContainEqual({ target: 'message', index: 1, reason: 'system' });
  });

  it('places nothing on an empty prompt and one breakpoint on a system-only prompt', () => {
    expect(planCacheBreakpoints({ prompt: [] }).breakpoints).toEqual([]);
    expect(planCacheBreakpoints({ prompt: [system] }).breakpoints).toEqual([
      { target: 'message', index: 0, reason: 'system' },
    ]);
  });

  it('ignores provider-defined tools, which Anthropic does not cache by marker here', () => {
    const plan = planCacheBreakpoints({
      prompt: [user('hi')],
      tools: [fnTool('search'), { type: 'provider', id: 'anthropic.web_search', name: 'web', args: {} }],
    });
    expect(plan.breakpoints).toContainEqual({ target: 'tool', index: 0, reason: 'tools' });
  });

  it('keeps to maxBreakpoints in priority order', () => {
    const call = {
      prompt: [system, user('a'), assistantCall('c1'), toolResult('c1')],
      tools: [fnTool('search')],
    };
    expect(planCacheBreakpoints(call, { maxBreakpoints: 2 }).breakpoints.map((b) => b.reason)).toEqual([
      'final',
      'previous',
    ]);
    expect(planCacheBreakpoints(call, { maxBreakpoints: 0 }).breakpoints).toEqual([]);
    expect(planCacheBreakpoints(call, { maxBreakpoints: 9 }).breakpoints).toHaveLength(
      MAX_CACHE_BREAKPOINTS,
    );
  });

  it('counts breakpoints the caller already placed against the limit of four', () => {
    const markedUser: LanguageModelV3Message = {
      role: 'user',
      content: [{ type: 'text', text: 'a', providerOptions: marker }],
    };
    const markedSystem: LanguageModelV3Message = { ...system, providerOptions: marker };
    const markedTool = { ...fnTool('search'), providerOptions: marker };
    const plan = planCacheBreakpoints({
      prompt: [markedSystem, markedUser, assistantCall('c1'), toolResult('c1')],
      tools: [markedTool],
    });
    expect(plan.existing).toBe(3);
    // Only one slot is free; the final message takes it, and the already
    // marked previous, system and tool positions are not marked twice.
    expect(plan.breakpoints).toEqual([{ target: 'message', index: 3, reason: 'final' }]);
  });

  it('adds nothing when the caller already used all four', () => {
    const marked = (text: string): LanguageModelV3Message => ({
      role: 'user',
      content: [{ type: 'text', text, providerOptions: marker }],
    });
    const plan = planCacheBreakpoints({
      prompt: [marked('a'), marked('b'), marked('c'), marked('d'), user('e')],
    });
    expect(plan).toEqual({ breakpoints: [], existing: 4 });
  });

  it('rejects a maxBreakpoints that is negative or not a whole number', () => {
    expect(() => planCacheBreakpoints({ prompt: [] }, { maxBreakpoints: -1 })).toThrow(RangeError);
    expect(() => planCacheBreakpoints({ prompt: [] }, { maxBreakpoints: 1.5 })).toThrow(RangeError);
    expect(() => promptCacheMiddleware({ maxBreakpoints: Number.NaN })).toThrow(RangeError);
  });
});

describe('applyCacheBreakpoints', () => {
  it('writes anthropic cacheControl without changing the input or other options', () => {
    const tagged: LanguageModelV3Message = {
      ...user('hi'),
      providerOptions: { abacus: { tenant: 'acme' }, anthropic: { sendReasoning: true } },
    };
    const call = { prompt: [system, tagged], tools: [fnTool('search')] };
    const before = structuredClone(call);
    const out = applyCacheBreakpoints(call, planCacheBreakpoints(call));

    expect(call).toEqual(before);
    expect(out.prompt[0]?.providerOptions).toEqual(marker);
    expect(out.prompt[1]?.providerOptions).toEqual({
      abacus: { tenant: 'acme' },
      anthropic: { sendReasoning: true, cacheControl: { type: 'ephemeral' } },
    });
    expect(out.tools?.[0]?.type === 'function' && out.tools[0].providerOptions).toEqual(marker);
  });

  it('returns the same call when the plan is empty', () => {
    const call = { prompt: [user('hi')] };
    expect(applyCacheBreakpoints(call, { breakpoints: [], existing: 0 })).toBe(call);
  });
});

describe('promptCacheMiddleware', () => {
  function capturingModel(seen: LanguageModelV3CallOptions[]): MockLanguageModelV3 {
    return new MockLanguageModelV3({
      provider: 'anthropic.messages',
      modelId: 'claude-sonnet-4-5',
      doGenerate: async (options): Promise<LanguageModelV3GenerateResult> => {
        seen.push(options);
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1200, noCache: 200, cacheRead: 1000, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        };
      },
      doStream: async (options) => {
        seen.push(options);
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'ok' },
            { type: 'text-end', id: 't' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            },
          ]),
        };
      },
    });
  }

  it('marks the prompt and tools a generateText call sends to the model', async () => {
    const seen: LanguageModelV3CallOptions[] = [];
    const model = wrapLanguageModel({ model: capturingModel(seen), middleware: promptCacheMiddleware() });
    await generateText({
      model,
      system: 'You are a planner.',
      prompt: 'plan a trip',
      tools: {
        search: tool({ description: 'search', inputSchema: jsonSchema({ type: 'object', properties: {} }) }),
      },
    });

    const sent = seen[0];
    expect(sent?.prompt[0]).toMatchObject({ role: 'system', providerOptions: marker });
    expect(sent?.prompt[1]).toMatchObject({ role: 'user', providerOptions: marker });
    expect(sent?.tools?.[0]).toMatchObject({ name: 'search', providerOptions: marker });
  });

  it('marks streaming calls too', async () => {
    const seen: LanguageModelV3CallOptions[] = [];
    const model = wrapLanguageModel({ model: capturingModel(seen), middleware: promptCacheMiddleware() });
    const result = streamText({ model, prompt: 'hi' });
    await result.consumeStream();
    expect(seen[0]?.prompt.at(-1)).toMatchObject({ role: 'user', providerOptions: marker });
  });

  it('works alongside metering, which still records the cache reads and attribution', async () => {
    const seen: LanguageModelV3CallOptions[] = [];
    const sink = new InMemoryMeterSink();
    const model = wrapLanguageModel({
      model: capturingModel(seen),
      middleware: [meteringMiddleware({ sink }), promptCacheMiddleware()],
    });
    await generateText({
      model,
      prompt: 'hi',
      providerOptions: { abacus: { tenant: 'acme', feature: 'agent' } },
    });
    expect(seen[0]?.prompt[0]).toMatchObject({ providerOptions: marker });
    expect(sink.records).toHaveLength(1);
    expect(sink.records[0]?.attribution).toMatchObject({ tenant: 'acme', feature: 'agent' });
    expect(sink.records[0]?.usage.cachedInputTokens).toBe(1000);
  });
});

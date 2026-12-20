/**
 * A small customer-support agent loop for the M7 prompt-caching example.
 *
 * Each ticket is one `generateText` call with three tools and a step limit, so
 * the AI SDK runs a real multi-step tool loop: look the order up, check the
 * refund policy for its category, issue the refund, then answer. Every step
 * re-sends the tools, the long system prompt and the whole conversation so
 * far, which is the prefix prompt caching is for.
 *
 * The model is scripted (it picks the next tool from how many results it has
 * seen) and its input-token usage comes from {@link SimulatedAnthropicCache},
 * so the run needs no API key. Everything between the call and the model is
 * the real code: the AI SDK loop, {@link promptCacheMiddleware} placing the
 * breakpoints and {@link meteringMiddleware} pricing and attributing each step.
 *
 * @module
 */
import type { LanguageModelV3Content, LanguageModelV3Message } from '@ai-sdk/provider';
import { generateText, jsonSchema, stepCountIs, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import {
  defaultPrices,
  meteringMiddleware,
  promptCacheMiddleware,
  type MeterSink,
} from '../../src/index.js';
import { SimulatedAnthropicCache, type SimulatedInputUsage } from './simulated-anthropic.js';

/** The model the example bills against (resolves in `defaultPrices`). */
export const MODEL_ID = 'anthropic/claude-sonnet-4';

/** One support ticket: a customer asking for a refund on an order. */
export interface Ticket {
  orderId: string;
  message: string;
}

/** The tickets the example works through, in order. */
export const tickets: readonly Ticket[] = [
  { orderId: 'A-1001', message: 'My headphones stopped charging after a week. Can I get my money back? Order A-1001.' },
  { orderId: 'A-1002', message: 'The monitor I ordered (A-1002) arrived with a cracked corner. I would like a refund.' },
  { orderId: 'A-1003', message: 'I changed my mind about the keyboard from order A-1003. It is unopened. Refund please.' },
];

interface Order {
  orderId: string;
  item: string;
  category: string;
  price: number;
  deliveredDaysAgo: number;
}

const orders: Record<string, Order> = {
  'A-1001': { orderId: 'A-1001', item: 'Wireless headphones', category: 'headphones', price: 129, deliveredDaysAgo: 8 },
  'A-1002': { orderId: 'A-1002', item: '27-inch monitor', category: 'monitors', price: 289, deliveredDaysAgo: 2 },
  'A-1003': { orderId: 'A-1003', item: 'Mechanical keyboard', category: 'keyboards', price: 94, deliveredDaysAgo: 11 },
};

const categories = [
  ['laptops', 30, 'opened laptops are refunded if the seal on the recovery media is intact', 10],
  ['phones', 30, 'opened phones are refunded once the device is signed out of every account', 10],
  ['tablets', 30, 'opened tablets are refunded once the device is signed out of every account', 10],
  ['monitors', 30, 'opened monitors are refunded in full when they arrive damaged', 0],
  ['keyboards', 30, 'unopened keyboards are refunded in full, opened ones as store credit', 0],
  ['headphones', 30, 'faulty headphones are refunded in full within the warranty period', 0],
  ['cameras', 14, 'opened cameras are refunded only when the shutter count is under 200', 15],
  ['printers', 14, 'printers with installed ink cartridges are refunded less the cartridge price', 0],
  ['routers', 30, 'opened routers are refunded once reset to factory settings', 0],
  ['smart watches', 30, 'smart watches are refunded once unpaired from the phone', 0],
  ['speakers', 30, 'opened speakers are refunded in full', 0],
  ['game consoles', 14, 'opened consoles are refunded only when faulty', 15],
  ['e-readers', 30, 'e-readers are refunded once signed out of the store account', 0],
  ['drones', 14, 'drones that have been flown are refunded only when faulty', 20],
  ['projectors', 14, 'projectors with more than 50 lamp hours are not refundable', 15],
  ['chargers', 30, 'chargers are refunded in full', 0],
  ['cables', 30, 'cables are refunded in full', 0],
  ['storage drives', 14, 'opened drives are refunded only when faulty, for data protection reasons', 0],
  ['software licences', 0, 'activated licences are never refunded, unactivated ones within 14 days', 0],
  ['gift cards', 0, 'gift cards are never refunded', 0],
] as const;

/**
 * The agent's system prompt: tone, process and a refund policy per product
 * category. It is deliberately the size of a real support prompt, which is
 * what makes caching it worthwhile.
 */
export const systemPrompt = [
  'You are the customer support agent for an online electronics shop. You handle refund requests by chat.',
  'Be brief, warm and specific. Use the customer\'s own words for the product. Never promise anything the policy does not allow, and never invent an order detail you have not looked up.',
  'Process for every refund request:',
  '1. Look the order up with lookup_order. If it does not exist, ask the customer to check the order number and stop.',
  '2. Check the refund rules for the order\'s category with check_refund_policy.',
  '3. If the policy allows a refund, issue it with issue_refund for the item price less any restocking fee. If it allows only store credit, say so and do not call issue_refund.',
  '4. Tell the customer what you did, the amount, and that the money reaches their account in three to five working days.',
  'Escalate to a human (say you are passing the chat on) when the customer is angry after two replies, mentions a chargeback or legal action, reports an injury or a safety problem such as a swollen battery, or asks for more than the item price.',
  'Data protection: never repeat a full card number, address or phone number back to the customer, and never ask for a password.',
  'Refund policy by category (days counted from delivery; restocking fees apply only to opened items that are not faulty):',
  ...categories.map(
    ([name, days, rule, fee]) =>
      `- ${name}: refundable within ${days} days of delivery; ${rule}; restocking fee ${fee}%.`,
  ),
  'Faulty items are refunded in full within the warranty period (one year) whatever the category, and the customer keeps the right to a repair or replacement instead.',
  'Items damaged in delivery are refunded in full if reported within 7 days, with a photo when the customer can provide one; do not make the photo a condition.',
  'If an order contains several items, handle each item separately and say which item each refund is for.',
  'Never offer compensation beyond the item price. Delivery charges are refunded only when the whole order is returned or the item arrived damaged.',
  'Close every chat by asking whether there is anything else you can help with.',
].join('\n');

const supportTools = {
  lookup_order: tool({
    description: 'Look up an order by its number. Returns the item, category, price paid and days since delivery.',
    inputSchema: jsonSchema<{ orderId: string }>({
      type: 'object',
      properties: { orderId: { type: 'string', description: 'Order number, such as A-1001.' } },
      required: ['orderId'],
      additionalProperties: false,
    }),
    execute: async ({ orderId }) => orders[orderId] ?? { error: `No order ${orderId}` },
  }),
  check_refund_policy: tool({
    description: 'Return the refund window, special rules and restocking fee for a product category.',
    inputSchema: jsonSchema<{ category: string }>({
      type: 'object',
      properties: { category: { type: 'string', description: 'Product category from the order.' } },
      required: ['category'],
      additionalProperties: false,
    }),
    execute: async ({ category }) => {
      const found = categories.find(([name]) => name === category);
      return found === undefined
        ? { error: `No policy for ${category}` }
        : { category, windowDays: found[1], rule: found[2], restockingFeePercent: found[3] };
    },
  }),
  issue_refund: tool({
    description: 'Refund an amount in USD to the original payment method for an order. Returns a refund reference.',
    inputSchema: jsonSchema<{ orderId: string; amount: number }>({
      type: 'object',
      properties: {
        orderId: { type: 'string', description: 'Order number.' },
        amount: { type: 'number', description: 'Amount to refund in USD.' },
      },
      required: ['orderId', 'amount'],
      additionalProperties: false,
    }),
    execute: async ({ orderId, amount }) => ({ refundId: `R-${orderId.slice(2)}`, orderId, amount }),
  }),
};

/** Tool results the model has seen so far, newest last. */
function toolResults(prompt: LanguageModelV3Message[]): unknown[] {
  const results: unknown[] = [];
  for (const message of prompt) {
    if (message.role !== 'tool') continue;
    for (const part of message.content) {
      if (part.type === 'tool-result' && part.output.type === 'json') results.push(part.output.value);
    }
  }
  return results;
}

function call(id: string, toolName: string, input: unknown): LanguageModelV3Content {
  return { type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input) };
}

/** The scripted agent: the next action given what the tools have returned. */
function nextAction(ticket: Ticket, prompt: LanguageModelV3Message[]): LanguageModelV3Content {
  const results = toolResults(prompt);
  const order = results[0] as Order | undefined;
  const policy = results[1] as { restockingFeePercent: number } | undefined;
  if (order === undefined) return call(`${ticket.orderId}-1`, 'lookup_order', { orderId: ticket.orderId });
  if (policy === undefined) return call(`${ticket.orderId}-2`, 'check_refund_policy', { category: order.category });
  if (results.length === 2) {
    const amount = Math.round(order.price * (100 - policy.restockingFeePercent)) / 100;
    return call(`${ticket.orderId}-3`, 'issue_refund', { orderId: order.orderId, amount });
  }
  const refund = results[2] as { refundId: string; amount: number };
  return {
    type: 'text',
    text: `I have refunded $${refund.amount.toFixed(2)} for your ${order.item.toLowerCase()} to your original payment method (reference ${refund.refundId}). It should reach your account in three to five working days. Is there anything else I can help with?`,
  };
}

/** One model call (one agent step) as the simulated provider saw it. */
export interface StepUsage {
  ticket: string;
  step: number;
  input: SimulatedInputUsage;
}

/** Options for {@link runSupportAgent}. */
export interface SupportAgentOptions {
  /** Place `cache_control` breakpoints with {@link promptCacheMiddleware}. */
  cached: boolean;
  /** Where metered records go. */
  sink: MeterSink;
  /** The provider-side cache. Defaults to a fresh one. */
  cache?: SimulatedAnthropicCache;
  /** Attribution for every call in the run. */
  attribution: { tenant: string; feature: string; user?: string };
  /** Tickets to work through. Defaults to {@link tickets}. */
  tickets?: readonly Ticket[];
}

/**
 * Work through the tickets with the support agent, one `generateText` tool
 * loop per ticket, metered into `options.sink`. Returns what the simulated
 * provider billed for each step and the agent's final reply to each ticket.
 */
export async function runSupportAgent(
  options: SupportAgentOptions,
): Promise<{ steps: StepUsage[]; replies: string[] }> {
  const cache = options.cache ?? new SimulatedAnthropicCache();
  const steps: StepUsage[] = [];
  const replies: string[] = [];

  for (const ticket of options.tickets ?? tickets) {
    let step = 0;
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({
        provider: 'gateway',
        modelId: MODEL_ID,
        doGenerate: async (params) => {
          const input = cache.process(params);
          step += 1;
          steps.push({ ticket: ticket.orderId, step, input });
          const content = nextAction(ticket, params.prompt);
          return {
            content: [content],
            finishReason:
              content.type === 'tool-call'
                ? { unified: 'tool-calls', raw: 'tool_use' }
                : { unified: 'stop', raw: 'end_turn' },
            usage: {
              inputTokens: input,
              outputTokens: { total: content.type === 'text' ? 48 : 24, text: undefined, reasoning: undefined },
            },
            warnings: [],
          };
        },
      }),
      middleware: options.cached
        ? [meteringMiddleware({ sink: options.sink, prices: defaultPrices }), promptCacheMiddleware()]
        : meteringMiddleware({ sink: options.sink, prices: defaultPrices }),
    });

    const { text } = await generateText({
      model,
      system: systemPrompt,
      prompt: ticket.message,
      tools: supportTools,
      stopWhen: stepCountIs(8),
      providerOptions: { abacus: options.attribution },
    });
    replies.push(text);
  }
  return { steps, replies };
}

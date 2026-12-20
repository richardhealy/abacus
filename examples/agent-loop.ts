/**
 * Prompt caching in a multi-turn agent loop, measured and attributed (M7,
 * definition of done item 5).
 *
 * The same support agent works through the same three tickets twice: once as
 * written, once with `promptCacheMiddleware` placing `cache_control`
 * breakpoints. Both runs are metered into one sink under different `feature`
 * values, and the `/usage` endpoint then reports what each cost and what the
 * cache saved.
 *
 * The model is scripted and Anthropic's prompt cache is simulated
 * (`examples/agent-loop/simulated-anthropic.ts`), so this runs offline. The AI
 * SDK tool loop, the breakpoint planner, metering, pricing and the `/usage`
 * handler are the real code.
 *
 * Run with: `npm run example:agent-loop`
 */
import { InMemoryMeterSink, defaultPrices, usageHandler, type UsageReport } from '../src/index.js';
import { runSupportAgent, type StepUsage } from './agent-loop/support-agent.js';

const sink = new InMemoryMeterSink();

const plain = await runSupportAgent({
  cached: false,
  sink,
  attribution: { tenant: 'acme', feature: 'support-agent' },
});
const cached = await runSupportAgent({
  cached: true,
  sink,
  attribution: { tenant: 'acme', feature: 'support-agent-cached' },
});

const pad = (value: string | number, width: number): string => String(value).padStart(width);

function printSteps(title: string, steps: StepUsage[]): void {
  console.log(`\n${title}`);
  console.log('ticket  step   input   cache read   cache write   uncached');
  for (const { ticket, step, input } of steps) {
    console.log(
      `${ticket}  ${pad(step, 4)}  ${pad(input.total, 6)}  ${pad(input.cacheRead, 11)}  ${pad(input.cacheWrite, 12)}  ${pad(input.noCache, 9)}`,
    );
  }
}

console.log(`Agent replies (cached run, identical in both):`);
for (const reply of cached.replies) console.log(`- ${reply}`);

printSteps('Without breakpoints (feature support-agent)', plain.steps);
printSteps('With promptCacheMiddleware (feature support-agent-cached)', cached.steps);

// Spend and cache savings by feature, as the /usage endpoint reports them.
const usage = usageHandler({ source: () => sink.records, prices: defaultPrices });
const response = await usage(new Request('http://localhost/usage?dimension=feature'));
const report = (await response.json()) as UsageReport;

console.log(`\nGET /usage?dimension=feature -> ${response.status}`);
const caches = report.cache.byDimension.feature ?? [];
console.log('feature                 calls   input tokens   cost (USD)   hit rate   net saving (USD)');
for (const entry of report.byDimension.feature ?? []) {
  const cache = caches.find((c) => c.key === entry.key);
  console.log(
    `${entry.key.padEnd(22)}  ${pad(entry.count, 5)}  ${pad(entry.usage.inputTokens, 13)}  ${pad(entry.cost.toFixed(6), 11)}  ${pad(`${((cache?.hitRate ?? 0) * 100).toFixed(1)}%`, 8)}  ${pad((cache?.savings?.net ?? 0).toFixed(6), 17)}`,
  );
}

const byKey = new Map((report.byDimension.feature ?? []).map((entry) => [entry.key, entry.cost]));
const before = byKey.get('support-agent') ?? 0;
const after = byKey.get('support-agent-cached') ?? 0;
console.log(
  `\nSame ${cached.steps.length} calls, same input tokens: $${before.toFixed(6)} without breakpoints, $${after.toFixed(6)} with them (${(((before - after) / before) * 100).toFixed(1)}% less).`,
);

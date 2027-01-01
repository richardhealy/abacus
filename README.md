# abacus

A **cost-governance layer for LLM calls.** It meters and attributes every token,
enforces per-tenant budgets, and degrades gracefully when a budget tightens —
instead of silently overspending and finding out on the monthly invoice.

The architectural idea on show is a **policy engine that sits in the model-call
path** and can meter, attribute, cap, and downshift — all observable. It is built
as [Vercel AI SDK](https://ai-sdk.dev) middleware, so it wraps any model call
without the caller knowing.

## Documentation

This README is the tour; the [`docs/`](docs/) directory is the manual. Start with
whichever matches what you're trying to do:

| Guide | For |
|---|---|
| **[Integration guide](docs/integration.md)** | Standing abacus up end to end — the linear, stand-it-all-up walkthrough. |
| **[How-to guides](docs/how-to.md)** | Fast recipes for one task — cap a tenant's spend, downshift Opus → Haiku, ship spend to your tracing tool, report spend without HTTP. |
| **[API reference](docs/api.md)** | The `/usage` and dashboard HTTP surface in detail, plus generating the TypeDoc library reference (`npm run docs:api`). |
| **[Architecture dossier](docs/architecture.md)** | How the pieces fit and why — the observe-vs-enforce split, the seams, the trade-offs. |

The [`docs/` index](docs/README.md) links all four and points you to the right one
by goal.

## Status

Every milestone in [`spec.md`](spec.md) is done, M0 to M7: metering, pricing,
budgets, the policy engine, enforcement, OpenTelemetry output, `/usage`, the
dashboard and prompt caching. The public API was tagged `v1.0.0` after M6, and
later changes, M7 among them, sit under Unreleased in
[`CHANGELOG.md`](CHANGELOG.md). [`PROGRESS.md`](PROGRESS.md) has the milestone
checklist and the notes behind each increment.

`npm run check` runs lint, typecheck, the 272 vitest tests and the build, and CI
runs the same steps on pushes and pull requests to `main`. Everything is
exercised offline: the examples and tests use the AI SDK's mock model, so no
provider key is needed, and no provider package is a dependency. The Anthropic
`cache_control` markers were checked once against `@ai-sdk/anthropic` in a
scratch project, but abacus has not been run against a real provider's API.
There is no PDF dossier yet; [`docs/architecture.md`](docs/architecture.md)
covers the design. The section [Known limits](#known-limits) lists what it does
not do.

## Install

abacus is not on the npm registry yet (and the name `abacus` there belongs to an
unrelated package), so add it to an app from git:

```bash
npm install github:richardhealy/abacus
```

npm runs the repository's `prepare` script, which builds `dist/`. To work on
abacus itself, clone the repository and run `npm install`.

Requires Node ≥ 20. The runtime depends only on `ai` (v6) and `@ai-sdk/provider`.

## Wrapping a call

Metering is one line. Wrap any AI SDK model with `meteringMiddleware` and every
call is metered automatically — the code calling `generateText` never changes.

```ts
// before — a plain model call, no governance
const model = gateway('anthropic/claude-opus-4');

// after — the same model, now metered (one line)
import { wrapLanguageModel } from 'ai';
import { meteringMiddleware, InMemoryMeterSink } from 'abacus';

const sink = new InMemoryMeterSink();

const model = wrapLanguageModel({
  model: gateway('anthropic/claude-opus-4'),
  middleware: meteringMiddleware({ sink }),
});

// ...use `model` exactly as before...
await generateText({ model, prompt: 'What is the capital of France?' });

console.log(sink.totals());
// → { inputTokens: 42, outputTokens: 8, totalTokens: 50, cachedInputTokens: 0,
//     cacheWriteInputTokens: 0, reasoningTokens: 0 }
```

The same wrap meters **streaming** calls too. Parts flow through untouched and
the record is written when the stream drains, reading usage from the terminal
`finish` part — so `streamText` is metered with no change to the streaming code:

```ts
const result = streamText({ model, prompt: 'Tell me about Paris.' });
for await (const delta of result.textStream) process.stdout.write(delta);
// ...one MeterRecord is captured once the stream completes...
```

A runnable, offline version (using a mock model, no API keys) lives in
[`examples/wrap-call.ts`](examples/wrap-call.ts):

```bash
npm run example
```

## What it records

Each metered call produces a `MeterRecord`:

```ts
interface MeterRecord {
  modelId: string;            // e.g. "anthropic/claude-opus-4"
  provider: string;           // e.g. "gateway"
  timestamp: number;          // epoch ms when the call completed
  latencyMs: number;          // wall-clock duration of the model call
  usage: TokenUsage;          // normalized, flat token counts (never undefined)
  attribution?: Attribution;  // who the call is for (tenant / feature / user)
  cost?: number;              // computed spend in USD, when a price table is configured
}
```

`TokenUsage` flattens the AI SDK's nested, partially-undefined usage shape into
flat counts that default to `0` — so downstream cost math and rollups never have
to guard for missing fields.

Records go to a `MeterSink`. `InMemoryMeterSink` is provided for tests and local
development; `otelMeterSink` (see [Observability](#observability)) emits each
record as OpenTelemetry `gen_ai.*` telemetry through
[`watchtower`](spec.md), and any durable sink plugs into the same interface.
**Metering never breaks the wrapped call:** if a sink throws, the failure is
routed to an `onError` hook and the model call still returns.

## Attribution

Spend is only useful if you know whose it is. Tag a call with the tenant,
feature, and user it serves by passing `providerOptions.abacus` — the same
wrapped model serves everyone, and attribution rides along on the call it
describes:

```ts
await generateText({
  model,
  prompt: '...',
  providerOptions: { abacus: { tenant: 'acme', feature: 'chat', user: 'u_1' } },
});
```

The metered record carries that `attribution`, and the sink rolls spend up by any
dimension — sorted by cost, so the priciest tenant or feature leads:

```ts
sink.rollup('tenant');
// → [ { key: 'acme', count: 12, usage: {…}, cost: 1.84 },
//     { key: 'globex', count: 3, usage: {…}, cost: 0.21 } ]
```

A middleware can also carry a **static default** (e.g. `attribution: { feature:
'chat' }`) when one wrapped model only ever serves one feature; per-call values
merge on top, winning field by field. Calls with no value on a dimension roll up
under `(unattributed)` rather than being dropped. `rollupByDimension` is exported
standalone for building the same view over records from any sink.

## Pricing & cost

Pass a price table and every record carries its `cost` in USD. Cost math is pure
and deterministic — the same usage and price always yield the same number, down
to nano-dollar precision so summed spend never drifts:

```ts
import { meteringMiddleware, defaultPrices } from 'abacus';

const model = wrapLanguageModel({
  model: gateway('anthropic/claude-opus-4'),
  middleware: meteringMiddleware({ sink, prices: defaultPrices }),
});

await generateText({ model, prompt: '...' });
console.log(sink.totalCost()); // → total spend in USD across all calls
```

The bundled `defaultPrices` table is **plain, auditable config** in
[`src/pricing/prices.ts`](src/pricing/prices.ts): list prices in USD per 1M
tokens, keyed by model, with separate rates for prompt-cache reads (discounted)
and, for Anthropic models, prompt-cache writes (charged at a premium).
Override it with your own negotiated rates by passing any `PriceTable`. Cost math
is also available standalone:

```ts
import { computeCost, defaultPrices } from 'abacus';

computeCost('anthropic/claude-opus-4', record.usage, defaultPrices);
// → { inputCost, cachedInputCost, cacheWriteInputCost, outputCost, totalCost, currency: 'USD' }
```

Cache reads are billed at the read rate, cache writes at the write rate, and the
rest of the input at the full input rate. A model with no write rate bills its
writes at the input rate, which is right for OpenAI and Gemini, where writes
cost nothing extra. Reasoning tokens are part of output and are not charged twice. A
model with no entry in the table is metered **without** a cost (and surfaced via
an `onUnpricedModel` hook) rather than silently billed at `0`.

Lookups match the exact model id first, then the id without a trailing snapshot
date (`claude-sonnet-4-20250514` prices as `claude-sonnet-4`, `gpt-4o-2024-08-06`
as `gpt-4o`), then the same two on the part after the last `/`, so
`anthropic/claude-opus-4` prices as `claude-opus-4`. Only the date is dropped: a
newer version such as `claude-opus-4-5` is a different model with its own entry,
never priced as `claude-opus-4`.

## Prompt caching

An agent loop re-sends its tool schemas, system prompt and every earlier turn on
each step. `promptCacheMiddleware` places Anthropic `cache_control` breakpoints
on that prefix so each step reads it from the cache instead of paying full input
price for it again:

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { meteringMiddleware, promptCacheMiddleware, defaultPrices } from 'abacus';

const model = wrapLanguageModel({
  model: anthropic('claude-sonnet-4'),
  middleware: [meteringMiddleware({ sink, prices: defaultPrices }), promptCacheMiddleware()],
});
```

On every call it marks up to four positions, in this order of priority: the
final message (this step writes the whole prompt to the cache), the message that
ended the previous step's prompt (this step reads what that step wrote), the end
of the leading system prompt, and the last tool definition. Anthropic accepts at
most four breakpoints, so any the caller already placed count against that and
are not marked twice; `maxBreakpoints` lowers the limit. The markers are
`providerOptions.anthropic.cacheControl: { type: 'ephemeral' }` (the 5-minute
cache, which is the write rate in `defaultPrices`); other providers ignore them.
`planCacheBreakpoints` and `applyCacheBreakpoints` are the pure planner and
writer behind the middleware. The cache reads and writes that result are metered
and priced like any other usage. Anthropic only caches a prefix above a minimum
length (1,024 tokens on Sonnet, more on some models), so short prompts are sent
with markers but not cached.

To see whether the breakpoints pay off, the `/usage` report has a `cache`
section with the hit rate (cache reads as a share of input tokens) and, when the
handler is given `prices`, the dollars saved against the same calls with no
cache: what the reads saved, less the premium paid on writes. Both come for the
whole window and per tenant, feature and user. `summarizeCache` and
`cacheSavingsOf` compute the same figures from any list of records.

### Agent loop example

[`examples/agent-loop.ts`](examples/agent-loop.ts) runs a small support agent
through three refund tickets twice, once as written and once with
`promptCacheMiddleware`, and meters both runs into one sink under different
`feature` values. Each ticket is a real AI SDK tool loop (`generateText` with
three tools, four steps). The model is scripted and Anthropic's prompt cache is
simulated in
[`examples/agent-loop/simulated-anthropic.ts`](examples/agent-loop/simulated-anthropic.ts)
(prefix matching at breakpoints, a 20-block lookback, the 1,024-token minimum,
5-minute expiry, and four characters per token as the token estimate), so it
runs offline and the numbers are illustrative rather than Anthropic's own.
Breakpoint placement, metering, pricing and `/usage` are the real code.

```bash
npm run example:agent-loop
```

The end of its output, from `GET /usage?dimension=feature`:

```
feature                 calls   input tokens   cost (USD)   hit rate   net saving (USD)
support-agent              12          19131     0.062793      0.0%           0.000000
support-agent-cached       12          19131     0.019309     87.6%           0.043484

Same 12 calls, same input tokens: $0.062793 without breakpoints, $0.019309 with them (69.2% less).
```

The reported net saving is exactly the difference in billed spend between the
two features, which the example's tests check.

## Budgets

A **budget** caps spend for one attribution scope over a window — "$10/month for
tenant acme", "$2/day for the chat feature". Each budget carries a **soft** limit
(degrade gracefully) and a **hard** limit (refuse), both in USD:

```ts
import { BudgetLedger, InMemoryBudgetStore } from 'abacus';

const budgets = new BudgetLedger({
  store: new InMemoryBudgetStore(),
  budgets: [
    { dimension: 'tenant', key: 'acme', window: 'monthly', soft: 8, hard: 10 },
    { dimension: 'feature', key: 'chat', window: 'daily', hard: 2 },
  ],
});

// Charge an attributed cost; it lands on every budget the call falls under.
const states = await budgets.charge(
  { tenant: 'acme', feature: 'chat' },
  0.5,
);
// → [ { budget: {…}, spent: 0.5, level: 'ok', fraction: 0.05 }, … ]

// Or read the current state without charging, to decide before a call runs.
await budgets.check({ tenant: 'acme' });
```

`charge` returns a `BudgetState` per matching budget — its `spent` so far this
window, the `level` it has crossed (`ok` / `soft` / `hard`), and the `fraction`
of the hard limit consumed. The budget layer only **measures**; deciding what to
do when a level is crossed (downshift / cache / refuse) is the policy engine's
job (below), keeping the decision pure and testable.

Spend lives in a `BudgetStore`. `InMemoryBudgetStore` is provided for tests and
single-process use; `RedisBudgetStore` backs spend with Redis for multi-process
deployments and plugs into the same interface:

```ts
import { RedisBudgetStore } from 'abacus';
import Redis from 'ioredis';

const store = new RedisBudgetStore(new Redis(process.env.REDIS_URL!));
```

**Accounting is concurrency-safe:** spend is added atomically (a synchronous
read-modify-write in memory, server-side `INCRBYFLOAT` in Redis), so simultaneous
calls can never lose an increment — the overspend race. Windows are bucketed in
UTC and Redis keys expire at the window boundary, so spend resets with no cron.
`RedisBudgetStore` is written against a minimal client interface, so abacus adds
no Redis dependency of its own.

## Policy engine

The budgets above **measure**; the policy engine **decides**. `decide` is a pure
function — `(policy, budget states, request) → action` — that turns the level a
call has crossed into one of `allow` / `downshift` / `cache` / `refuse`. It is
side-effect free and unit-tested per branch; executing the action (swapping the
model, serving cache, throwing) is the middleware's job.

```ts
import { decide, type Policy } from 'abacus';

const policy: Policy = {
  // On soft: downshift Opus → Haiku via the Gateway. On hard: refuse.
  soft: {
    kind: 'downshift',
    to: { 'anthropic/claude-opus-4': 'anthropic/claude-haiku-4' },
  },
  hard: { kind: 'refuse' },
};

const states = await budgets.check({ tenant: 'acme' });
const action = decide(policy, states, { modelId: 'anthropic/claude-opus-4' });

switch (action.type) {
  case 'allow':     break;                        // proceed as requested
  case 'downshift': callWith(action.model);       // cheaper model
  case 'cache':     serveCache();                 // skip the call
  case 'refuse':    throw new Error(action.reason);
}
```

A `Policy` sets a rule per level. The **defaults are conservative** — observe at
soft, refuse at hard — so degradation is opt-in: a downshift needs an explicit
target, because there is no universal cheaper model. That target is auditable in
three forms — a fixed model string, a `{ requested → replacement }` map, or a
function. When a downshift can't resolve a cheaper model for the requested one,
it falls through to a configurable `else` (default `allow`, so the call still
proceeds; set `else: { kind: 'refuse' }` to fail closed).

When a call falls under several budgets, the **most severe** level governs
(`hard` over `soft`, ties broken by fraction consumed). Every non-`allow` action
carries the `BudgetState` that triggered it and a human-readable `reason`, so the
executor can trace or surface *why* without re-deriving it.

## Enforcement

The policy engine decides; **`enforcementMiddleware` executes** — the companion to
`meteringMiddleware`, sitting in the same call path. For every call it reads the
budgets the call falls under, asks the engine what to do, and acts on it:
**downshift** to a cheaper model, **serve cache**, or **refuse** — then charges the
executed call's cost back to the budget so the next call sees the updated spend.
Wrapping stays one line; the caller never changes:

```ts
import {
  wrapLanguageModel,
} from 'ai';
import {
  enforcementMiddleware,
  meteringMiddleware,
  BudgetExceededError,
  defaultPrices,
} from 'abacus';

const metering = meteringMiddleware({ sink, prices: defaultPrices });

const model = wrapLanguageModel({
  model: gateway('anthropic/claude-opus-4'),
  middleware: [
    enforcementMiddleware({
      ledger: budgets,           // the BudgetLedger from above
      policy,                    // downshift on soft, refuse on hard
      prices: defaultPrices,     // cost charged back to the ledger
      resolveModel: (id) => gateway(id), // turn a downshift target id into a model
      downshiftMiddleware: metering,     // meter the cheaper call as well
    }),
    metering,
  ],
});

try {
  await generateText({
    model,
    prompt: 'What is the capital of France?',
    providerOptions: { abacus: { tenant: 'acme' } },
  });
  // → allowed, or transparently downshifted to Haiku once acme crosses its soft limit
} catch (err) {
  if (err instanceof BudgetExceededError) {
    // → refused once acme crosses its hard limit; err.trigger names the budget
  }
}
```

`resolveModel` is the seam a **downshift** needs to actually call a cheaper model
(the engine picks the target id; this turns it into a runnable model — a gateway
call or a `createProviderRegistry` lookup). If it can't resolve a target, the call
falls back to the requested model rather than failing. Because a downshift calls
the resolved model directly, it skips the metering middleware listed after
enforcement; passing that same middleware as `downshiftMiddleware` puts it back in
the path, so the downshifted call is recorded under the model that ran, at its
price. A **cache** decision is
served through an optional `cache` hook (abacus does not own a cache); a miss falls
through to the live call. A **refuse** decision throws `BudgetExceededError`,
carrying the triggering `BudgetState`.

Enforcement is a cross-cutting concern and **never breaks the wrapped call**: a
ledger read or write failure is routed to `onError` and the call **fails open**
(proceeds) rather than erroring. The decision uses spend *before* the call and the
charge updates it *after* — a call's own cost isn't known until it returns, so
crossing a limit governs the *next* call. Both the buffered and streaming paths are
enforced. See it run across allow / downshift / refuse in
[`examples/wrap-call.ts`](examples/wrap-call.ts):

![abacus governing a run in the terminal: a metering table showing tokens and cost per tenant, a spend-by-tenant bar chart, and the enforcement decisions — acme allowed on Opus, globex downshifted to Haiku at its soft limit, and initech refused at its hard limit.](docs/governance.png)

*The whole governance path running offline against a mock model — real metering,
pricing, rollups, and policy decisions, no API keys. Three tenants share one
`$0.005/month` budget; as each one's metered spend crosses `ok → soft → hard`, the
same wrapped model is **allowed**, transparently **downshifted** Opus → Haiku, then
cleanly **refused** with a `BudgetExceededError` — the caller never changes.*

## Observability

abacus **enforces** spend; it does not build its own tracing. It **observes**
through [`watchtower`](spec.md) by emitting each metered call as standard
OpenTelemetry **`gen_ai.*`** telemetry — so spend shows up in your tracing tool
in the same shape as every other instrumented LLM call. `otelMeterSink` is a
`MeterSink`: drop it into `meteringMiddleware` and every call becomes a span
and/or a set of metrics.

```ts
import { trace, metrics } from '@opentelemetry/api';
import { wrapLanguageModel } from 'ai';
import { meteringMiddleware, otelMeterSink, defaultPrices } from 'abacus';

const model = wrapLanguageModel({
  model: gateway('anthropic/claude-opus-4'),
  middleware: meteringMiddleware({
    sink: otelMeterSink({
      tracer: trace.getTracer('abacus'),
      meter: metrics.getMeter('abacus'),
    }),
    prices: defaultPrices, // so spans/metrics carry cost
  }),
});
```

Each call emits:

- **A span** named `"{operation} {model}"` (e.g. `chat anthropic/claude-opus-4`),
  back-dated to span the real call window, carrying the GenAI attributes
  (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, …) plus
  abacus's own `abacus.cost.usd` and the attribution (`abacus.tenant`,
  `abacus.feature`, `abacus.user`) — so a call is traceable back to whose spend
  it is.
- **Metrics:** the `gen_ai.client.token.usage` and
  `gen_ai.client.operation.duration` histograms, and an `abacus.cost.usd` counter
  **attributed by tenant/feature/user** — the spend-by-dimension view, queryable
  in your metrics backend.

Provide a `tracer`, a `meter`, or both. abacus has **no runtime OpenTelemetry
dependency**: the sink is written against a small structural seam
(`OTelTracerLike` / `OTelMeterLike`) that a real OTel `Tracer` and `Meter`
satisfy as-is. The pure attribute mappers (`genAiSpanAttributes`,
`genAiMetricAttributes`) are exported too, for building the same telemetry over
records from any sink. Like every sink, a throwing tracer/meter routes to
metering's `onError` and never breaks the wrapped call.

## Usage endpoint

The traces above answer "where did this call's spend go?" in your tracing tool;
**`/usage`** answers "what has each tenant / feature / user spent?" from your own
service. `usageHandler` is a framework-agnostic **Web Fetch** handler —
`(Request) => Response` — so it mounts in any Web-standard runtime in one line and
adds no dependency:

```ts
import { usageHandler } from 'abacus';

// Next.js App Router (app/usage/route.ts):
export const GET = usageHandler({ source: () => sink.records });

// Hono:        app.get('/usage', (c) => usage(c.req.raw));
// Bun / Deno:  Bun.serve({ fetch: usage });   Deno.serve(usage);
const usage = usageHandler({ source: () => sink.records });
```

The `source` is the read seam between the endpoint and wherever spend lives — the
in-memory sink is a one-liner (`() => sink.records`); a durable sink returns a
promise that fetches its rows. A `GET` returns the spend-by-dimension
[`UsageReport`](src/usage/report.ts) as JSON:

```jsonc
{
  "window": { "since": null, "until": null },
  "totals": { "count": 3, "usage": { /* … */ }, "cost": 0.0037 },
  "byDimension": {
    "tenant":  [ { "key": "acme", "count": 1, "usage": { /* … */ }, "cost": 0.0012 }, /* … */ ],
    "feature": [ /* … */ ],
    "user":    [ /* … */ ]
  },
  "cache": {
    "totals": { "hitRate": 0.46, "readTokens": 20500, "writeTokens": 14000, "savings": { "net": 0.04485, /* … */ } },
    "byDimension": { "tenant": [ { "key": "acme", "hitRate": 0.56, /* … */ } ] }
  }
}
```

`cache` is the prompt-cache view (see [Prompt caching](#prompt-caching)).
`savings` is `null` unless the handler is created with `prices`
(`usageHandler({ source, prices: defaultPrices })`).

Three optional query parameters shape the report:

- **`dimension`** — restrict the rollups, repeated (`?dimension=tenant&dimension=feature`)
  or comma-separated (`?dimension=tenant,feature`). Defaults to all three.
- **`since`** / **`until`** — window the report to a `[since, until)` range of
  record timestamps (epoch ms); `since` is inclusive, `until` exclusive, so
  adjacent windows partition spend without double-counting.

The report itself is pure: `buildUsageReport(records, options)` is exported for
building the same view without HTTP. The handler is hardened like the call path —
it never throws: an unknown dimension or non-numeric bound is a `400`, a non-`GET`
method a `405`, and a failing source a `500`. See it return a live report in
[`examples/wrap-call.ts`](examples/wrap-call.ts).

## Dashboard

`/usage` returns JSON; **`dashboardHandler`** renders the *same* spend-by-dimension
view as a human-readable HTML page — the spec's "small dashboard showing spend by
dimension". It is the HTML twin of `usageHandler`: the same Web Fetch
`(Request) => Response` shape over the same `dimension` / `since` / `until` query
surface, so it mounts the same one-line way and adds no dependency.

![The abacus spend dashboard — headline totals (spend, calls, tokens) above one table per attribution dimension (tenant, feature, user), each row showing calls, tokens, cost, and a bar for its share of total spend.](docs/dashboard.png)

*Rendered by `renderUsageDashboard` — a self-contained HTML page, no client
JavaScript or external assets. Above: a sample week of spend across five tenants,
where the Opus-heavy `acme` tenant dominates the bill.*

```ts
import { dashboardHandler } from 'abacus';

// Next.js App Router (app/dashboard/route.ts):
export const GET = dashboardHandler({ source: () => sink.records });

// Bun / Deno / Hono — same handler, any Web-standard runtime.
```

The page shows headline totals (spend, calls, tokens, cache hit rate, and cache
savings when the handler has `prices`) and one table per
dimension, each row carrying its calls, tokens, cost, and a bar showing its share
of total spend. It is **server-rendered and self-contained** — inline styles, no
client JavaScript, no external assets — so it works in any browser, renders
without a network round-trip, and every dynamic value is HTML-escaped (a
tenant id can't inject markup).

For rendering outside HTTP — a static snapshot, a screenshot, an email — the
renderer is pure and exported:

```ts
import { renderUsageDashboard, buildUsageReport } from 'abacus';
import { writeFileSync } from 'node:fs';

const html = renderUsageDashboard(buildUsageReport(sink.records), {
  title: 'Acme — spend',
});
writeFileSync('dashboard.html', html); // open in a browser, or screenshot it
```

## Known limits

- **The price table is hand-kept.** `defaultPrices` covers 18 models, plus
  their dated snapshot ids: `claude-opus-5-6`, `claude-sonnet-5-6`,
  `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-opus-4-5`,
  `claude-sonnet-4-5`, `claude-haiku-4-5`, `claude-opus-4-1`, `claude-opus-4`,
  `claude-sonnet-4`, `claude-haiku-4`, `claude-3-5-haiku`, `gpt-4o`,
  `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini`, `gemini-2.5-pro` and
  `gemini-2.5-flash`. The rates of the eight Claude entries from
  `claude-opus-4-1` on and of the two `gpt-4.1` entries were checked against
  the providers' price pages on 2 January 2027; the rest were not rechecked
  then. Any other model is unpriced: its calls are metered with no cost, charge
  nothing to a budget and are reported through `onUnpricedModel`. That
  includes Claude Haiku 5.5, whose rate depends on prompt length (a flat
  `ModelPrice` cannot express it), and other models on Anthropic's price page
  that the table does not list yet (Opus 4.7, 4.8, 5 and 5.5, Sonnet 5 and 5.5,
  and the Fable models). Pass your own `PriceTable` (or extend the default) for
  any other model, and check the rates against the provider's price page.
- **A hard limit stops the next call, not the current one.** Enforcement reads
  spend before a call and charges it after, so the call that crosses a limit
  completes, and calls already in flight when it crosses are not stopped either.
  Spend can end a window above the hard limit by those calls: five concurrent
  calls costing $1.50 each against a $2 hard limit all complete, spend ends at
  $7.50, and the sixth call is refused. The accounting itself is atomic, so
  no concurrent charge is lost; closing the gap would need spend reserved
  before each call, which abacus does not do.
- **Two budgets on the same scope double-charge.** Budgets with the same
  dimension, key and window share one store bucket, and each charges it, so one
  $1 call reads back as $2 spent. Give each scope one budget.
- **A cancelled stream is not recorded.** Metering and charging happen when a
  stream drains. If the consumer cancels first (a client disconnects mid-answer),
  the tokens already generated are neither metered nor charged.
- **A cache hit leaves no record.** When the policy serves a `cache` decision
  from your cache hook, nothing is metered, so `/usage` does not show how often
  the policy served cache.
- **Enforcement fails open.** If the budget store cannot be read or written
  (Redis down, say), the error goes to `onError` and the call goes ahead
  unenforced. That keeps the app up at the cost of unbudgeted spend during the
  outage.
- **No built-in record store.** `InMemoryMeterSink` keeps records in process
  memory, so `/usage` and the dashboard forget everything on restart and see
  one process only. For a shared or durable view, write a `MeterSink` and a
  `UsageRecordSource` over your own database. Budget spend can already live in
  Redis through `RedisBudgetStore`.
- **No authentication on `/usage` or the dashboard.** Mount them behind your own
  auth check (see [`docs/api.md`](docs/api.md#authentication)).
- **Prompt caching is Anthropic only, 5-minute cache only.** Breakpoints are
  written as `providerOptions.anthropic.cacheControl`. The 1-hour cache's write
  rate is not in the price table, and the Bedrock and AI Gateway marker formats
  are not handled. The agent loop example simulates Anthropic's cache, so its
  savings figures show the mechanism, not real billing.
- **Dashboard gaps.** The per-dimension tables have no cache columns (hit rate
  and savings appear only as headline cards), and `docs/dashboard.png` was taken
  before those cards were added.
- **Not on the npm registry.** Install from git (see [Install](#install)).
- **Stretch goals not built:** month-end spend forecasts, per-tenant rate
  limits, and a shadow mode that reports what a policy would do without
  enforcing it.

## Development

```bash
npm run check      # lint + typecheck + test + build
npm run example    # the governance path against a mock model
npm run example:agent-loop  # prompt caching in a multi-turn agent loop
npm test           # unit tests (vitest)
npm run typecheck  # tsc --noEmit
npm run lint       # eslint
npm run build      # emit dist/
```

## License

MIT

# Progress

Milestone checklist derived from [`spec.md`](spec.md). Status legend:
☐ Not started · ◐ In progress · ☑ Done · ⊘ Blocked.

## Milestones

- **☑ M0 — Scaffold.** TS project, sample wrapped call, CI green.
  - [x] TypeScript project (strict, ESM, NodeNext) with npm scripts.
  - [x] Toolchain: vitest, ESLint (flat config), `tsc` build to `dist/`.
  - [x] GitHub Actions CI: lint → typecheck → test → build.
  - [x] `meteringMiddleware` wraps a model in one line via `wrapLanguageModel`.
  - [x] Normalized `TokenUsage` + `MeterRecord` + pluggable `MeterSink`.
  - [x] `InMemoryMeterSink` for tests / offline example.
  - [x] Runnable offline example (`npm run example`) + unit tests (13).

- **☑ M1 — Metering.** Middleware records tokens/latency/cost, attribution tags.
  - [x] Records tokens + latency on the `generate` path.
  - [x] Cost per record — computed from the price table when `prices` is set.
  - [x] Attribution dimensions (tenant / feature / user, plus free-form tags)
        tagged onto each record — read per-call from `providerOptions.abacus`,
        merged over an optional static middleware default.
  - [x] `rollupByDimension` / `InMemoryMeterSink.rollup(dimension)` — spend &
        usage grouped by a dimension, sorted by cost, deterministic; the basis
        for the M5 `/usage` view.
  - [x] Meter the streaming path (`wrapStream`): parts flow through a tap that
        reads usage from the terminal `finish` part and records once the stream
        drains. Buffered and streaming paths share one record-building helper, so
        a streamed call is priced and attributed identically. A stream that
        closes without a `finish` part records zero usage rather than nothing.

- **☑ M2 — Pricing.** Auditable price table, deterministic cost math, per-model tests.
  - [x] `ModelPrice` / `PriceTable` / `CostBreakdown` types; `defaultPrices` config.
  - [x] `priceFor` (exact + bare-id fallback), `costOf`, `computeCost`.
  - [x] Cache reads billed at the cache rate; reasoning not double-charged.
  - [x] Nano-dollar rounding so summed spend is deterministic and drift-free.
  - [x] Wired into the middleware (`prices` option) + `InMemoryMeterSink.totalCost()`.
  - [x] Unpriced models surfaced via `onUnpricedModel`, not silently billed at 0.
  - [x] 17 new unit tests (cost math + middleware pricing).
- **☑ M3 — Budgets.** Redis soft/hard limits, daily/monthly windows, concurrency-safe.
  - [x] `Budget` config: per-dimension (tenant/feature/user) soft + hard limits
        in USD, over a `daily`/`monthly` window.
  - [x] `BudgetStore` interface (the Redis seam, mirroring `MeterSink`) with an
        atomic `addSpend` contract — no lost increments under concurrency.
  - [x] `InMemoryBudgetStore` — concurrency-safe by construction (synchronous
        read-modify-write); 1000 concurrent charges sum exactly.
  - [x] `RedisBudgetStore` over a minimal `RedisLike` client (no runtime Redis
        dependency): atomic `INCRBYFLOAT` accounting + window-boundary `EXPIRE`
        so buckets self-clean; tested against an in-memory fake.
  - [x] UTC windowing (`windowKey` / `windowExpirySeconds`): pure, deterministic
        bucket keys and TTLs; spend resets at a window boundary with no cron.
  - [x] `BudgetLedger` ties attribution → budgets: `charge`/`check` apply or read
        spend across every budget a call falls under; `budgetLevel` /
        `evaluateBudget` derive `ok`/`soft`/`hard` purely (the seam for M4).
  - [x] 35 new unit tests (windowing, both stores incl. concurrency, ledger).
- **☑ M4 — Policy engine.** Pure `(budget, request) → action`; downshift / cache / refuse, per-branch tests.
  - [x] `PolicyAction` (discriminated union): `allow` / `downshift` (carries the
        replacement + original model) / `cache` / `refuse` (carries the reason),
        each non-`allow` action stamped with the triggering `BudgetState`.
  - [x] `Policy` config: a `PolicyRule` per level (`soft` / `hard`), with safe
        defaults — observe at soft, refuse at hard — so a policy must opt into
        degradation by naming a downshift target.
  - [x] `Downshift` target in three auditable forms (fixed string / record map /
        function); `resolveDownshift` is pure and treats a self-target as no-op.
  - [x] `decide(policy, states, request)` — pure, never throws: picks the most
        severe budget level (`mostSevere`, hard > soft > ok, fraction tie-break)
        and applies that level's rule. A downshift that can't resolve a cheaper
        model falls through to a configurable `else` (default `allow`).
  - [x] `describeBudgetState` builds the human-readable `reason` (overridable per
        rule), denominated against the crossed level's limit.
  - [x] 25 new unit tests — each branch (allow / downshift / cache / refuse, plus
        the downshift fall-through and most-severe selection) tested in isolation.
- **☑ Enforcement (M3 + M4 in the call path).** `enforcementMiddleware` executes
  the policy decision and charges spend — the companion to `meteringMiddleware`.
  - [x] `enforcementMiddleware`: before each call it reads the budgets the call
        falls under (`BudgetLedger.check`), runs `decide`, and executes the
        action — **allow** (run as requested), **downshift** (run a cheaper model
        via a `resolveModel` seam, falling back to the requested model if the
        target can't be resolved), **cache** (serve a `GovernanceCache` hit, else
        fall through to the live call), **refuse** (throw `BudgetExceededError`).
  - [x] After any executed call it charges the *executed* model's cost back to the
        ledger (so a downshift accrues the cheaper rate), priced from the table —
        decision reads spend before, charge updates it after, so a crossed limit
        governs the next call.
  - [x] Both the buffered and streaming paths enforced; the stream charges once it
        drains via the same non-buffering tap the metering path uses.
  - [x] Cross-cutting and non-breaking: a ledger read/write failure routes to
        `onError` and the call **fails open** rather than erroring; an unpriced
        executed model is surfaced via `onUnpricedModel`, not charged.
  - [x] `BudgetExceededError` carries the triggering `BudgetState` and reason.
  - [x] 13 new unit tests — every branch on both paths, cost charged per branch,
        downshift fall-back, cache hit/miss, fail-open on read, surviving a failed
        charge, and unpriced-model handling.
- **☑ M5 — Observability.** OpenTelemetry `gen_ai.*` spans via watchtower; `/usage` rollups.
  - [x] `otelMeterSink` — a `MeterSink` that emits each metered call as
        OpenTelemetry GenAI telemetry through watchtower: one back-dated
        `gen_ai.*` span per call (started at `timestamp - latencyMs`, ended at
        `timestamp`, so it spans the real call window without holding a span open)
        and the GenAI metrics (`gen_ai.client.token.usage` /
        `gen_ai.client.operation.duration` histograms + an `abacus.cost.usd`
        counter attributed by tenant/feature/user — the spend-by-dimension view).
  - [x] Pure `gen_ai.*` attribute mapping (`genAiSpanAttributes` /
        `genAiMetricAttributes` / `attributionAttributes` / `spanName`):
        GenAI-semconv keys (`gen_ai.system`, `gen_ai.request.model`,
        `gen_ai.usage.*`) plus abacus-namespaced cost / token-breakdown /
        attribution attributes. Cost omitted when a call is unpriced, so an
        unpriced call is distinguishable from a free one.
  - [x] No runtime OTel dependency: written against a structural
        `OTelTracerLike` / `OTelMeterLike` seam (mirroring `RedisLike`) that a
        real OTel `Tracer` / `Meter` satisfies as-is; tracer and/or meter, at
        least one required. Like every sink, a throwing tracer/meter routes to
        metering's `onError` and never breaks the wrapped call.
  - [x] 13 new unit tests — pure attribute mapping, span back-dating/kind/attrs,
        the three metrics + units, unpriced-cost skip, tracer-only / meter-only /
        both, custom operation name, and end-to-end through `meteringMiddleware`.
  - [x] `/usage` endpoint: spend-by-dimension rollups over a queryable source.
        Pure `buildUsageReport(records, options)` filters records to a
        `[since, until)` window and rolls them up by each requested dimension
        (reusing `rollupByDimension`), returning `{ window, totals, byDimension }`.
        `usageHandler({ source })` wraps it as a framework-agnostic Web Fetch
        handler (`(Request) => Response`) — mounts in Next.js / Hono / Bun / Deno
        / Workers in one line, no added dependency. Query params: `dimension`
        (repeated or comma-separated), `since`, `until`; JSON `400`/`405`/`500`
        on bad input / wrong method / source failure, never throwing.
  - [x] 22 new unit tests — the pure report (totals, per-dimension rollups,
        window edges, dimension subset, unattributed/custom key, unpriced cost,
        empty) and the handler (JSON shape + content type, dimension parsing,
        window query, async source, every error status).
- **☑ M6 — Dashboard + ship.** Spend-by-dimension view, README screenshot, release.
  - [x] `renderUsageDashboard(report, { title? })` — a pure, deterministic renderer
        that turns a `UsageReport` into a **self-contained HTML page**: headline
        totals (spend / calls / tokens) plus one table per dimension, each row
        carrying its calls, tokens, cost, and a bar showing its share of total
        spend (rows already cost-sorted by `rollupByDimension`). Inline styles
        only — no scripts, no external assets — and every dynamic value is
        HTML-escaped, so an attacker-controlled tenant id cannot inject markup.
  - [x] `dashboardHandler({ source, dimensions?, unattributedKey?, title? })` —
        the HTML companion to `usageHandler`: the same Web Fetch
        `(Request) => Response` shape over the same `dimension`/`since`/`until`
        query surface, rendering the dashboard instead of JSON. Mounts in
        Next.js / Hono / Bun / Deno / Workers in one line. Hardened like the JSON
        endpoint — `400` (bad query) / `405` (non-GET, with `Allow`) / `500`
        (source failure) as small HTML error pages; never throws.
  - [x] Shared `usageReportOptionsFromQuery` (in `src/usage/query.ts`) — the
        `dimension`/`since`/`until` parsing the JSON endpoint and the dashboard
        now both go through, so the two surfaces stay in lock-step. `endpoint.ts`
        refactored onto it (no behaviour change; endpoint tests unchanged).
  - [x] Offline example serves the dashboard; 18 new unit tests (pure renderer:
        totals, per-dimension tables, cost-sort order, dimension subset, HTML
        escaping, empty state, window line, custom title, determinism; handler:
        content type, dimension/window query, every error status, async source,
        escaped error message, title passthrough).
  - [x] Dashboard screenshot embedded in the README (`docs/dashboard.png`),
        rendered by `renderUsageDashboard` over a representative week of spend
        across five tenants. Fixed the share-bar layout while producing it: the
        `td.share` cell was `display:flex`, which pulled it out of the table's
        column-width model so the bar collapsed to its content width; the bar and
        percentage now sit in an inner `.share-wrap` flex row, leaving the cell a
        normal `width:34%` table cell, and the bar has a `min-width` so the track
        is always visible.
  - [x] Tagged release `v1.0.0` — every milestone and definition-of-done item is
        implemented and the full suite (184 tests) is green, so the public API is
        tagged stable at `1.0.0`. Made the package publish-ready: version bumped
        from `0.0.0`, a `LICENSE` file added (MIT, matching the declared
        `license`), `repository`/`homepage`/`bugs`/`author` metadata,
        `sideEffects: false` for tree-shaking, `LICENSE` in the published `files`,
        and a `prepublishOnly` gate that runs the full `check` (lint + typecheck +
        test + build) so a broken build can never publish.

- **☑ M7: Prompt caching.** `cache_control` breakpoints for agent loops, hit
  rate and savings metered (added to the spec after the v1.0.0 release).
  - [x] Cache-write pricing (2026-11-09). `TokenUsage.cacheWriteInputTokens`
        is read from the AI SDK's `inputTokens.cacheWrite` (and counted in the
        input total when a provider gives only components), `ModelPrice` takes
        an optional `cacheWriteInput` rate, and `CostBreakdown` has a
        `cacheWriteInputCost` line. The bundled Anthropic models carry the
        5-minute cache write rate (1.25 times input); OpenAI and Gemini models
        have none, so their writes bill at the input rate as before. Before
        this, Anthropic cache writes were billed at the input rate, so an agent
        loop that wrote its prefix to the cache was under-reported by a quarter
        of the input price on those tokens. Rollups, `/usage`, the in-memory
        sink and the OTel span (`abacus.usage.cache_write_input_tokens`) carry
        the new count; records stored by an earlier version count as 0.
        7 new tests (200 total).
  - [x] Breakpoint planning (2026-12-10). `promptCacheMiddleware` places
        Anthropic `cache_control` breakpoints on every call, buffered and
        streaming: the final message (this step writes the prompt), the
        message that ended the previous step (this step reads what that step
        wrote), the end of the leading system prompt and the last function
        tool, in that order of priority. Breakpoints the caller already placed
        count against Anthropic's limit of four and are not marked twice;
        `maxBreakpoints` lowers the limit. `planCacheBreakpoints` (pure) and
        `applyCacheBreakpoints` (copies, never mutates) are exported. Markers
        are `providerOptions.anthropic.cacheControl: { type: 'ephemeral' }`,
        checked against `@ai-sdk/anthropic` 3.0.148 in a scratch project (not a
        dependency): a two-step tool loop sent `cache_control` on the tool,
        system and user message, then also on the tool result. Not done: the
        1-hour cache TTL (its write rate is not in the price table), Bedrock
        and Gateway marker formats, and the hit-rate report below.
        15 new tests (215 total).
  - [x] Hit rate and savings in the usage report and dashboard (2026-12-14).
        `buildUsageReport` returns a `cache` section: hit rate
        (`cachedInputTokens / inputTokens`, writes count as misses), read and
        write token counts and, when given `prices`, dollar savings against the
        same calls with no cache (read discount less write premium, each call
        priced by its own model, unpriced calls counted). It covers the whole
        window and every value of each requested dimension, in the rollup's
        order. `usageHandler` and `dashboardHandler` take `prices`; the
        dashboard shows cache hit rate and cache savings cards. The pure
        helpers live in `src/caching/savings.ts` (`cacheHitRate`,
        `cacheSavingsOf`, `summarizeCache`). Not done: per-row cache columns in
        the dashboard tables, and `docs/dashboard.png` predates the new cards.
        16 new tests (231 total).
  - [x] A multi-turn agent loop example showing measured savings, attributed
        in `/usage` (definition of done item 5) (2026-12-20).
        `npm run example:agent-loop` runs a support agent (a real AI SDK
        `generateText` tool loop, three tools, four steps per ticket) through
        three tickets with and without `promptCacheMiddleware`, metered into
        one sink as features `support-agent` and `support-agent-cached`, then
        prints `GET /usage?dimension=feature`: same 12 calls and 19,131 input
        tokens, $0.062793 against $0.019309, hit rate 87.6%, net saving
        $0.043484. The model is scripted and Anthropic's cache is simulated in
        `examples/agent-loop/simulated-anthropic.ts` (prefix match at
        breakpoints, 20-block lookback, 1,024-token minimum, 5-minute expiry,
        token counts estimated at four characters per token), so the figures
        show the mechanism rather than Anthropic's real numbers. Not done: a
        run against the real Anthropic API (no key on the machine that wrote
        it). 11 new tests (242 total), including one that the reported net
        saving equals the difference in billed spend.

## Documentation

The build is complete (**M0–M6**, 184 tests green), so the remaining work is the
documentation phase: making the project understandable, runnable, and integrable
without reading every line of source. One deliverable per run, in priority order.

- [x] **a. Doc comments (TSDoc).** `@module` / doc comments across the public
      surface — every exported module, function, and type in `src/` (middleware,
      budget, policy, pricing, attribution, usage, observability). Every source
      module now opens with a `@module` header (the barrel `index.ts` with
      `@packageDocumentation`) stating its intent and role in the architecture;
      the per-symbol function/type docs from the build phase were already in
      place, and the few `*Options` / `RollupOptions` interfaces that documented
      only their fields gained an interface-level summary. The full `check`
      (lint + typecheck + 184 tests + build) stays green.
- [x] **b. API reference.** Two-part: (1) **TypeDoc** for the library surface —
      `typedoc.json` (entry point `src/index.ts`, `excludeInternal`,
      `treatWarningsAsErrors`, link validation on) plus an `npm run docs:api`
      script; it renders a described page per module from the deliverable-(a) doc
      comments and generates with **zero warnings** (one external `@ai-sdk/provider`
      link mapped via `externalSymbolLinkMappings`). The generated `docs/api/` is
      gitignored (reproducible from the comments) and excluded from ESLint.
      (2) **`docs/api.md`** for the HTTP surface — the `/usage` (JSON) and
      dashboard (HTML) handlers: mounting, the `UsageRecordSource` seam, auth
      (none built in — mount behind your own), the shared `dimension` / `since` /
      `until` query params, the `UsageReport` / `RollupEntry` / `TokenUsage`
      response shapes, and the `400` / `405` / `500` error cases. The full `check`
      stays green with the TypeDoc-driven TypeScript bump (5.7 → 5.9, within range).
- [x] **c. Architecture dossier** (`docs/architecture.md`) — the
      observation-vs-enforcement split as the organizing idea, a Mermaid component
      map plus a module→concern→spec-milestone table (middleware / attribution /
      pricing / budget / policy / observability / usage), the data vocabulary that
      flows between layers (`TokenUsage` / `MeterRecord` / `Attribution` /
      `BudgetState` / `PolicyAction`, with a Mermaid data-flow diagram), a Mermaid
      sequence diagram of control/data flow through a governed call (decision reads
      spend before / charge after, one timestamp per call, executed-model cost,
      no-buffer streaming, the downshift resolver), a module-by-module walkthrough,
      the structural seams (`MeterSink` / `BudgetStore` / `RedisLike` /
      `OTelTracerLike`+`OTelMeterLike` / `ModelResolver` / `GovernanceCache` /
      `UsageRecordSource`) as a table, key design decisions and trade-offs, the
      external-dependency list, a spec→code traceability table, and a note on how
      the design pays off in the test strategy. Prose-only; the build/test suite
      (184) and the TypeDoc generation (zero warnings) both stay green.
- [x] **d. Integration guide** (`docs/integration.md`) — standing abacus up in a
      real app, end to end. Lays out the integration surfaces (the two
      middlewares, the OTel sink, the two HTTP handlers) then walks the eight steps
      to wire them: meter (the one-line wrap), attribute via
      `providerOptions.abacus`, choose a sink (in-memory / OTel / a durable
      `MeterSink`) and a store (in-memory / `RedisBudgetStore` over `RedisLike`),
      define budgets and a policy (the three downshift-target forms, conservative
      defaults, fail-open vs fail-closed), enforce with `enforcementMiddleware`
      (`resolveModel` for downshift, required `prices`, the optional
      `GovernanceCache`, non-atomic check-then-charge), and expose `/usage` +
      the dashboard. Plus a framework-mounting matrix (Next.js / Hono / Bun / Deno
      / Workers / Express), an authentication section (none built in — mount behind
      your own access control), a complete production-shaped wiring, and
      operational notes. Prose-only — no behaviour change; the suite (184) stays
      green and TypeDoc still generates with zero warnings.
- [x] **e. How-to guides + docs index + README pass** — three pieces.
      (1) **`docs/how-to.md`** — nine task-oriented recipes, each "how do I X" with
      the smallest code that does the job: measure spend before enforcing, cap a
      tenant's monthly spend, downshift Opus → Haiku on a soft limit, stack a
      feature-daily cap on a tenant-monthly cap (most-severe governs), serve a
      cached response (`GovernanceCache`), ship spend to a tracing tool
      (`otelMeterSink`), fail closed instead of fail open (re-throw on the `check`
      phase in `onError`; `else: refuse` on a downshift), use your own negotiated
      `PriceTable`, and report spend without HTTP (`buildUsageReport` over a
      `[since, until)` window). Complements the integration guide's linear
      walkthrough — recipes, not a tutorial — and cross-links it and the API
      reference. (2) **`docs/README.md`** — the docs index: a guide table
      (integration / how-to / API / architecture), the TypeDoc/`spec`/`PROGRESS`/
      `CHANGELOG` reference pointers, a run section, and a "where to start by goal"
      list. (3) **README pass** — a new top-level **Documentation** section (a
      four-row table linking each `docs/` guide plus the index) so a newcomer is
      pointed at the manual instead of relying on the README alone. Prose only — no
      behaviour change; the full `check` (lint + typecheck + 184 tests + build)
      and the TypeDoc generation (zero warnings) both stay green. **The spec is
      fully implemented (M0–M6), all 184 tests pass, and documentation
      deliverables (a–e) are done.**
- [x] **f. Feature-in-action screenshot** (`docs/governance.png`) — a terminal
      capture of the whole governance path running, rendered with
      [`freeze`](https://github.com/charmbracelet/freeze). The image is a genuine
      run of the real `src/` code (metering + pricing + `rollupByDimension` +
      `BudgetLedger` + `enforcementMiddleware`/`decide`) against a mock model, just
      formatted as a clean, colorized session: a metering table (tokens + cost per
      tenant from the real price table), the spend-by-tenant bar chart (the
      `/usage` rollup), and the enforcement decisions — three tenants on one
      `$0.005/month` budget, **allowed** (acme, `ok`) / **downshifted** Opus → Haiku
      (globex, `soft`) / **refused** with `BudgetExceededError` (initech, `hard`).
      Embedded in the README's **Enforcement** section and linked from the
      [`docs/` index](docs/README.md); committed like `docs/dashboard.png`. The
      one-off capture script was run from the repo root and removed (only the image
      is committed — no scratch/tooling artifact), matching the dashboard-screenshot
      precedent. Image only — no behaviour change; the full `check` stays green.
- [x] **g. README status and known limits** (2026-12-30). The README gained a
      Status section (every spec milestone done, 253 tests, all offline against
      mock models, never run against a real provider, no PDF dossier yet) and a
      Known limits section, each item checked against the code this run: the
      eight-model price table (`priceFor` returns nothing for
      `claude-sonnet-4-5`, `claude-opus-4-5` and `gpt-4.1`), hard limits that
      stop the next call only (a scratch script ran five concurrent $1.50 calls
      against a $2 hard limit: all five completed, spend ended at $7.50 and the
      sixth was refused), the open items below, fail-open enforcement, the
      in-memory-only record store, no auth on `/usage` or the dashboard,
      Anthropic-only 5-minute caching, the dashboard's missing cache columns
      and stale `docs/dashboard.png`, no npm release and the stretch goals.
      Prose only; the full `check` stays green. Next documentation gap: the PDF
      dossier (`docs/dossier/`).

## Fixes

- [x] **Downshifted calls were not metered** (2026-10-06). With enforcement
      outside metering, as every doc and the example wire it, a downshift called
      the resolved model directly and skipped the metering layer: the ledger
      was charged but the sink, `/usage`, the dashboard and the traces never saw
      the call. Added `EnforcementOptions.downshiftMiddleware`, which wraps the
      resolved model before it runs; passing the same metering middleware records
      the call under the model that ran. Docs and example updated; 4 regression
      tests (188 total).
- [x] **Budgets that cannot be enforced were accepted** (2026-11-07). A soft
      limit above the hard limit was never reported (spend reaches hard first),
      so a configured downshift or cache rule silently never ran; a `NaN` hard
      limit (for example `Number(process.env.UNSET)`) was never reached, so the
      budget never refused. The `Budget` doc said `soft` must not exceed `hard`
      but nothing checked it. `new BudgetLedger` now throws a `RangeError`
      naming the budget when a limit is negative or not a number, or when
      `soft` is above `hard`. `soft === hard`, `hard: 0` (block all spend) and
      `hard: Infinity` (degrade, never refuse) are still accepted. 5 new tests
      (193 total).
- [x] **A git install had no build output** (2026-12-26). `dist/` is
      gitignored and there was no `prepare` script, so `npm install
      github:richardhealy/abacus`, the route the integration guide gives while
      abacus is not on a registry, installed a package with no `dist/index.js`
      and `import 'abacus'` failed. `prepare` now runs the build. The guide no
      longer suggests `npm install abacus` (an unrelated registry package has
      that name), and the README's Install section covers installing into an
      app. `test/packaging.test.ts` packs a copy of the tracked files and checks
      the entry points are in it. 3 new tests (245 total).
- Open: a streamed call the consumer cancels before the stream drains is
  neither metered nor charged. Both middlewares record in the tap's `flush`,
  which does not run on cancel, so a client that disconnects mid-answer spends
  tokens the ledger never sees (checked 2026-12-26 with a scratch script: a
  full stream charged $0.0225, a cancelled one nothing). There is no usage to
  read without the `finish` part, so the fix needs a choice: record a
  zero-usage marker, or estimate.
- [x] **Dated model ids were unpriced** (2026-12-27). The Anthropic API
      reports dated snapshot ids such as `claude-sonnet-4-20250514` (and OpenAI
      ids such as `gpt-4o-2024-08-06`), but `priceFor` matched only the exact id
      or the bare id after the last `/`, and `defaultPrices` is keyed by the
      undated id. So those calls were metered with no cost and charged nothing
      to any budget, with one warning per model. `priceFor` now also tries the
      id without a trailing `-YYYYMMDD` or `-YYYY-MM-DD`; an exact or dated key
      still wins. Metering, enforcement and the cache-savings report all go
      through `priceFor`. 8 new tests (253 total), 6 of which fail on the old
      lookup.
- [x] **Newer models were unpriced** (2027-01-02). `claude-opus-4-5`,
      `claude-sonnet-4-5`, `claude-haiku-4-5`, `claude-opus-4-1` and `gpt-4.1`
      had no entry in `defaultPrices`, so their calls were metered with no cost
      and charged nothing to any budget. Added those plus `claude-opus-4-6`,
      `claude-sonnet-4-6`, `claude-opus-5-6`, `claude-sonnet-5-6` and
      `gpt-4.1-mini`, with rates read from Anthropic's and OpenAI's price
      pages and ids from Anthropic's model deprecations page on 2 January
      2027; the source URLs are in the `defaultPrices` comment. The dated ids
      the API reports for the pre-4.6 models (`claude-sonnet-4-5-20250929`)
      price through the date-stripping lookup. `test/default-prices.test.ts`
      pins each rate and runs a dated Sonnet 4.5 call through metering and an
      Opus 4.6 call through enforcement. 19 new tests (272 total), 17 fail on
      the old table.
- Open: Claude Haiku 5.5 is priced by prompt length (prompts over 100,000
  tokens cost five times as much, cache reads and writes included), which a
  flat `ModelPrice` cannot express, so it stays unpriced. Other models on
  Anthropic's price page (Opus 4.7, 4.8, 5, 5.5, Sonnet 5, 5.5, the Fable
  models) are not in the table yet; their ids need checking first. The older
  entries (`claude-opus-4`, `claude-haiku-4`, the Gemini models) were not
  rechecked in this pass.
- Open: a cache hit is not metered (no tokens are spent, but it also leaves no
  record that the policy served cache). Not covered by the spec; noted for a
  later pass.
- Open: two budgets on the same scope (same dimension, key and window) charge
  the same store bucket twice, so one $1 call reads back as $1 and $2 spent.
  Either the ledger should reject duplicate scopes or charge each scope once and
  evaluate every budget against that one total; that choice is still to make.

## Definition of done (from spec)

- [x] A wrapped call is metered and attributed with one line of integration
      (wrap once; tag per call via `providerOptions.abacus`).
- [x] Crossing a soft limit downshifts (or caches); crossing a hard limit refuses
      cleanly — `enforcementMiddleware` reads the budget level, runs `decide`, and
      executes the action in the call path (downshift to a cheaper model, serve a
      cache hit, or throw `BudgetExceededError`), charging the executed cost back
      to the ledger. Both buffered and streaming paths.
- [x] Budget accounting is correct under concurrent calls (tested) — `addSpend`
      is atomic in both stores; concurrent-charge tests assert exact totals.
- [x] Spend by tenant/feature is visible via `/usage` and in the tracing tool.
      Tracing tool: `otelMeterSink` emits `gen_ai.*` spans (attributed with
      `abacus.tenant`/`feature`/`user`) and an `abacus.cost.usd` counter keyed by
      those dimensions. `/usage`: `usageHandler` serves the spend-by-dimension
      report as JSON over any record source. The dashboard (M6) renders this.

## Notes / decisions

- **AI SDK 6** pins the `ai-v6` line (`ai@6.0.213`), whose provider spec is **V3**
  (`LanguageModelV3Middleware`). The public middleware type comes from
  `@ai-sdk/provider`, added as an explicit dependency.
- **Metering never breaks the call.** Sink failures route to `onError` (default:
  log) and the wrapped model call always returns. The sink is awaited so records
  are not silently dropped; production sinks should be fast / async-batched. On
  the streaming path the sink is awaited inside the tap's `flush`, so a throwing
  sink surfaces through `onError`, never as a stream error to the caller.
- **Streaming is metered without buffering the stream** (M1): `wrapStream` pipes
  the model's parts through a `TransformStream` that forwards each part untouched
  and captures usage from the terminal `finish` part, recording once on `flush`.
  Latency spans the whole call (start of `doStream` to stream drain), the
  analogue of the buffered path's call duration. Both paths build the record
  through one shared helper, so streamed spend is attributed and priced exactly
  like buffered spend.
- **Observation vs. enforcement split** (per spec): abacus owns enforcement;
  telemetry is emitted through watchtower. The `MeterSink` interface is the seam
  where an OTel/watchtower sink will plug in (M5).
- **Cost math is deterministic** (M2): rates live in plain config as USD per 1M
  tokens; per-call cost is rounded to nano-dollars so summing thousands of small
  costs never accumulates floating-point dust. Pricing is optional — metering
  runs without it — and an unpriced model is left cost-less (surfaced via
  `onUnpricedModel`) rather than silently billed at `0`.
- **Budgets are a spend ledger, not a policy** (M3): the budget layer only
  *measures* — it accumulates spend per scope/window and reports which threshold
  it has crossed (`ok`/`soft`/`hard`). Deciding what to *do* (downshift / cache /
  refuse) is the policy engine (M4). This keeps the store dumb and durable, the
  evaluation pure, and the decision testable in isolation, matching the spec's
  observation/enforcement split.
- **Concurrency safety via atomic add** (M3): the overspend race is two callers
  reading the same total and writing back `total + delta`, losing one. Both
  stores avoid it by never doing a read-then-write: the in-memory store mutates
  in one synchronous step (atomic under Node's event loop), and the Redis store
  uses server-side `INCRBYFLOAT`. A throwaway 1000-concurrent-charge test on each
  asserts the sum is exact. The store is clock-free (timestamps are passed in),
  so windowing stays pure and tests place spend in a chosen day/month.
- **The policy decision is pure** (M4): `decide(policy, states, request)` is a
  total function with no I/O — it takes the budget states a call falls under (from
  the ledger) plus the requested model, and returns an `allow` / `downshift` /
  `cache` / `refuse` action. This is the spec's design rule: *decide* is pure and
  unit-testable per branch; *execute* (swap the model, serve cache, throw) is the
  middleware's job in a later increment. The action carries its triggering
  `BudgetState` and a reason so the executor can trace/log without re-deriving why.
- **Conservative defaults, opt-in degradation** (M4): the default soft rule is
  `allow` (observe only) and the default hard rule is `refuse`. Downshift/cache
  never happen unless the operator configures them, because there is no universal
  cheaper model — a downshift needs an explicit target. A downshift that can't
  resolve a target for the requested model falls through to a configurable `else`
  (default `allow`), so a non-downshiftable call proceeds rather than failing
  closed; set `else: { kind: 'refuse' }` to fail closed instead.
- **Enforcement executes; metering observes** (call-path wiring): the pure
  `decide` from M4 is run by `enforcementMiddleware`, a second AI SDK middleware
  composed alongside `meteringMiddleware`. Keeping them separate preserves the
  spec's observation/enforcement split — metering writes to a sink, enforcement
  reads/charges the budget ledger and acts on the decision. The check-then-charge
  is deliberately *not* atomic: a call's cost is unknown until it returns, so the
  decision reads spend before the call and the charge updates it after, meaning a
  crossed limit governs the *next* call (the realistic model; the store's
  `addSpend` is still atomic, so totals never race).
- **Downshift needs a model resolver** (call-path wiring): `wrapLanguageModel`
  binds one model, but a downshift must *call a different one*. AI SDK middleware
  can't reroute by id alone, so enforcement takes a `resolveModel(id) => model`
  seam (a gateway call or `createProviderRegistry` lookup) and invokes the
  resolved model's `doGenerate`/`doStream` directly. If the target can't be
  resolved the call falls back to the requested model — failing open, consistent
  with the engine's own downshift fall-through. Cache is served through an
  optional `GovernanceCache` hook because abacus does not own a cache; a miss
  falls through to the live call.
- **Enforcement never breaks the call** (call-path wiring): like metering, a
  ledger read or write failure routes to `onError` and the call proceeds (fails
  open) — a store outage degrades governance, it does not take down every LLM
  call. Operators who need fail-closed semantics wrap the ledger. Cost is charged
  from the *executed* model's id, so a downshift accrues the cheaper rate.
- **Observe through watchtower, don't reinvent tracing** (M5): per the spec,
  abacus owns *enforcement* and emits *observation* as OpenTelemetry. `otelMeterSink`
  is a `MeterSink`, so it composes with the existing metering path — no new
  call-path wiring. Each record becomes one `gen_ai.*` span and the GenAI metrics,
  using the standard semconv keys so spend appears alongside any other
  instrumented LLM call. The span is **back-dated** (started at
  `timestamp - latencyMs`, ended at `timestamp`) because the call has already
  returned by the time the sink runs — this reproduces the real call window
  without holding a span open across the call (which a `MeterSink` can't do; it
  only sees a completed record). The cost lives in an `abacus.cost.usd` namespace
  (GenAI semconv has no cost key) and the cost *counter* carries the attribution
  dimensions so spend aggregates by tenant/feature/user in the metrics backend —
  the "tracing tool" half of the spec's spend-visibility goal. As with `RedisLike`,
  the sink targets a structural OTel seam (`OTelTracerLike`/`OTelMeterLike`) so a
  real `@opentelemetry/api` `Tracer`/`Meter` drops in with no runtime dependency.
  The attribute mapping is pure (`genAiSpanAttributes`/`genAiMetricAttributes`)
  and unit-tested in isolation, matching the project's decide-is-pure ethos.
- **`/usage` is a pure report plus a Web-standard handler** (M5): the
  spend-by-dimension view splits the same way the rest of abacus does — a pure,
  deterministic `buildUsageReport(records, options)` (window-filter then roll up
  by dimension via the shared `rollupByDimension`, so the endpoint and the
  in-memory sink compute spend identically) and a thin `usageHandler` that only
  parses the request and serializes the report. The handler is a **Web Fetch**
  `(Request) => Response`, not Express-specific, because AI SDK 6 is built on web
  standards: it drops into Next.js route handlers, Hono, Bun, Deno, and
  Cloudflare Workers unchanged and adds no dependency. Records are read through a
  `UsageRecordSource` seam (`() => MeterRecord[] | Promise<…>`) — the read-side
  analogue of `MeterSink`'s write side — so the in-memory sink is a one-liner
  (`source: () => sink.records`) and a durable store fetches its rows. The window
  is `[since, until)` (since inclusive, until exclusive) so adjacent windows
  partition records without double-counting. Like the call path, the endpoint
  never throws: a failing source becomes a `500`, bad params a `400`, a non-`GET`
  a `405`.
- **The dashboard is the report, rendered** (M6): the spec asks for "a small
  dashboard ... showing spend by dimension", and abacus already computes that
  spend once — `buildUsageReport`. So the dashboard adds no new data path: it is a
  pure `renderUsageDashboard(report)` over the *same* `UsageReport` the `/usage`
  endpoint serves, wrapped in a `dashboardHandler` that is the HTML twin of
  `usageHandler` (same Web Fetch shape, same query surface). The two handlers were
  starting to duplicate query parsing, so `dimension`/`since`/`until` parsing moved
  to one shared `usageReportOptionsFromQuery`; JSON and HTML can never drift. The
  page is deliberately **self-contained and dependency-free** — server-rendered
  HTML with inline styles, no client JS, no charting library, no external assets —
  matching abacus's "no runtime dependency beyond `ai`" ethos and meaning the
  output is a plain string that drops into any response *or* a static file (so a
  README screenshot is just rendering one report). Rendering is pure and
  deterministic (the decide-is-pure ethos again) and **HTML-escapes every dynamic
  value**, because dimension keys are attacker-controlled (a tenant id from a
  caller) and must not be able to inject markup.
- **Redis without a runtime dependency** (M3): `RedisBudgetStore` is written
  against a structural `RedisLike` (just `incrbyfloat` / `expire` / `get`), so an
  `ioredis` client drops in and abacus keeps its dependency surface to `ai` +
  `@ai-sdk/provider`. Each window bucket gets a TTL landing on the window
  boundary, so spend resets and stale buckets clean themselves with no cron.
- **Attribution rides on `providerOptions`** (M1): per-call tags are read from
  the `abacus` namespace of an AI SDK call's `providerOptions`, so one wrapped
  model serves every tenant and the one-line integration is preserved (no
  per-tenant wrapping). A static middleware default merges underneath, per-call
  values winning field by field. Malformed tags are ignored, never thrown —
  attribution is best-effort metadata and must not break the wrapped call. The
  three named dimensions (tenant/feature/user) are first-class because M3 budgets
  key on them; arbitrary extra context goes in `tags`. `rollupByDimension` is a
  pure function over records so the M5 `/usage` endpoint and the in-memory sink
  share one implementation.

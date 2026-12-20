/**
 * The `/usage` JSON endpoint (M5): {@link usageHandler} is a framework-agnostic
 * Web Fetch handler that serves the spend-by-dimension {@link UsageReport} as
 * JSON, reading records through the {@link UsageRecordSource} seam. Mounts in any
 * Web-standard runtime in one line and never throws — bad query → `400`,
 * non-`GET` → `405`, source failure → `500`.
 *
 * @module
 */
import type { AttributionDimension } from '../attribution/types.js';
import type { MeterRecord } from '../middleware/types.js';
import type { PriceTable } from '../pricing/types.js';
import { buildUsageReport } from './report.js';
import { isUsageQueryError, usageReportOptionsFromQuery } from './query.js';

/**
 * Supplies the metered records a `/usage` request reports over. Sync or async.
 *
 * For the bundled in-memory sink this is a one-liner — `() => sink.records`. A
 * durable sink (Redis, a warehouse) returns a promise that fetches its rows.
 * The source is the read seam between the endpoint and wherever spend is stored,
 * mirroring how {@link MeterSink} is the write seam.
 */
export type UsageRecordSource = () =>
  | readonly MeterRecord[]
  | Promise<readonly MeterRecord[]>;

/** Options for {@link usageHandler}. */
export interface UsageHandlerOptions {
  /** Where to read metered records from. */
  source: UsageRecordSource;
  /**
   * Default dimensions to roll up by when the request names none. Defaults to
   * all of tenant / feature / user. A request can still narrow this with one or
   * more `?dimension=` query parameters.
   */
  dimensions?: readonly AttributionDimension[];
  /** Group key for records missing a dimension; see {@link rollupByDimension}. */
  unattributedKey?: string;
  /**
   * Price table for the report's prompt-cache savings (pass the one metering
   * prices with). Without it the cache section reports hit rate only.
   */
  prices?: PriceTable;
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

/**
 * A framework-agnostic `/usage` endpoint: a Web Fetch handler
 * (`(request: Request) => Promise<Response>`) that returns the spend-by-dimension
 * {@link UsageReport} as JSON. It satisfies the spec's "spend by tenant/feature
 * is visible via `/usage`" goal and drops into any Web-standard runtime — Next.js
 * route handlers (`export const GET = usageHandler({ … })`), Hono, Bun, Deno, or
 * Cloudflare Workers — with no added dependency.
 *
 * Query parameters (all optional):
 * - `dimension` — restrict the rollups to one or more dimensions, repeated
 *   (`?dimension=tenant&dimension=feature`) or comma-separated
 *   (`?dimension=tenant,feature`). Defaults to {@link UsageHandlerOptions.dimensions}.
 * - `since` — inclusive lower bound on a record's timestamp (epoch ms).
 * - `until` — exclusive upper bound on a record's timestamp (epoch ms).
 *
 * Responses are JSON: `200` with the report, `400` on an unknown dimension or
 * non-numeric bound, `405` for a non-`GET` method, and `500` if the record
 * source throws — the endpoint never propagates an exception to the runtime.
 *
 * The HTML companion, {@link dashboardHandler}, renders the same report visually
 * over the same query surface.
 */
export function usageHandler(
  options: UsageHandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return json({ error: `method ${method} not allowed` }, 405, {
        allow: 'GET, HEAD',
      });
    }

    const params = new URL(request.url).searchParams;
    const reportOptions = usageReportOptionsFromQuery(params, {
      dimensions: options.dimensions,
      unattributedKey: options.unattributedKey,
      prices: options.prices,
    });
    if (isUsageQueryError(reportOptions)) {
      return json({ error: reportOptions.error }, 400);
    }

    let records: readonly MeterRecord[];
    try {
      records = await options.source();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json({ error: `usage source failed: ${message}` }, 500);
    }

    return json(buildUsageReport(records, reportOptions));
  };
}

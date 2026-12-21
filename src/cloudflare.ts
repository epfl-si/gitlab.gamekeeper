// Read-only Cloudflare SQL Analytics API client.
//
// Auth model: a query scoped to a zone requires the zone-scoped
// "Analytics Read" permission group on that zone — which is exactly the
// permission the ops-repo Ansible task (gamekeeper-token.yml)
// mints. Nothing else.

import type { Config } from './config.ts';

const SQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/analytics/sql';

const SQL_LIMIT = 2000; // plenty; ~4k distinct archive paths in the worst storm

/** A parsed SQL query plus its named parameters. */
export interface SqlQuery {
  query: string;
  params: Record<string, string>;
}

/** One row of edgeCacheRatioQuery: 200s bucketed by whether the edge
 * needed the origin at all. */
export interface EdgeRatioRow {
  no_origin_contact: number;
  requests: number;
}

/** Row type is the caller's business; the API shape is not. */
export async function sqlQuery<Row>(
  { cfApiToken, query, params }: { cfApiToken: string } & SqlQuery,
): Promise<Row[]> {
  const response = await fetch(SQL_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfApiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, params }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Cloudflare SQL API ${response.status}: ${body.slice(0, 300)}`,
    );
  }
  const payload = (await response.json()) as { data?: Row[] };
  return payload.data ?? [];
}

function windowStartIso(windowDays: number): string {
  return new Date(Date.now() - windowDays * 86_400_000)
    .toISOString()
    .replace(/\.\d+Z$/, 'Z');
}

// The query builders only need this much of the config — and the type
// says so.
type AnalyticsScope = Pick<Config, 'cfZoneId' | 'cfHost' | 'windowDays'>;

/** Archive traffic per full URL path, most-requested first. */
export function topArchivePathsQuery(cfg: AnalyticsScope): SqlQuery {
  return {
    query: `SELECT clientRequestPath, count(*) AS requests
      FROM events.httpRequests
      WHERE zoneTag = $zone
        AND clientRequestHttpHost = $host
        AND clientRequestPath LIKE '%/-/archive/%'
        AND timestamp >= $start
      GROUP BY clientRequestPath
      ORDER BY requests DESC
      LIMIT ${SQL_LIMIT}`,
    params: {
      zone: cfg.cfZoneId,
      host: cfg.cfHost,
      start: windowStartIso(cfg.windowDays),
    },
  };
}

/**
 * How the edge handled archive requests. There is no `cacheStatus`
 * column on this dataset (the SQL API rejects it: "unknown column") —
 * the working proxy for "served from edge cache" is
 * `originResponseStatus = 0`: the edge answered a 200 without any
 * origin contact. Only 200s count (403 challenges are edge-side WAF
 * verdicts, not cache outcomes). Callers must tolerate failure anyway —
 * dataset quirks have bitten before.
 */
export function edgeCacheRatioQuery(cfg: AnalyticsScope): SqlQuery {
  return {
    query: `SELECT originResponseStatus = 0 AS no_origin_contact, count(*) AS requests
      FROM events.httpRequests
      WHERE zoneTag = $zone
        AND clientRequestHttpHost = $host
        AND clientRequestPath LIKE '%/-/archive/%'
        AND edgeResponseStatus = 200
        AND timestamp >= $start
      GROUP BY no_origin_contact`,
    params: {
      zone: cfg.cfZoneId,
      host: cfg.cfHost,
      start: windowStartIso(cfg.windowDays),
    },
  };
}

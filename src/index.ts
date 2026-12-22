#!/usr/bin/env node
// gitlab-gamekeeper — run book, one CronJob tick:
//
//   1. Cloudflare SQL (read-only): archive-request counts per URL path
//      over the last N days, per zone gitlab host.
//   2. Bucket paths → repositories; keep the heavy hitters.
//   3. GitLab API, anonymously: is each candidate project public?
//      (Anonymous-visible is the ground truth for edge-cacheability.)
//   4. Rebuild the Traefik path regex and derive the overlay
//      IngressRoutes from the labeled "base" routes (configuration-as-
//      code owns the plumbing: hosts, lanes, services, TLS); reconcile
//      convergently — this program never deletes anything.
//   5. Push what happened to VictoriaMetrics for the Grafana dashboard.
//      Failed runs push success=0 too — a hole in the dashboard must
//      never be the only trace of a broken run.

import { createHash } from 'node:crypto';
import { loadConfig } from './config.ts';
import { topArchivePathsQuery, edgeCacheRatioQuery, sqlQuery, type EdgeRatioRow } from './cloudflare.ts';
import { aggregateByRepo, selectRepos, buildArchivePathRegex, type PathCountRow } from './regex.ts';
import {
  deriveTraefikObjects,
  neutralizeUnselected,
  isManagedByUs,
  MANAGED_BY_LABEL,
  MANAGED_BY_VALUE,
} from './traefik.ts';
import { checkVisibility } from './gitlab.ts';
import { listIngressRoutes, ssaApply } from './k8s.ts';import { influxLine, pushInfluxLines, singleLine } from './metrics.ts';

function log(kind: string, message: string): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), level: kind, msg: message }));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Edge handling of archive requests, as far as we could observe it. */
interface EdgeStats {
  total: number;
  cached: number;
  ratio: number | null;
}

type Env = Record<string, string | undefined>;

export async function run(env: Env = process.env): Promise<{
  regex: string | null;
  selected: string[];
  edge: EdgeStats | null;
}> {
  const startedAt = Date.now();
  try {
    return await converge(env, startedAt);
  } catch (error) {
    // A failed run must still be visible in Grafana: push success=0,
    // best effort — the telemetry must never mask the original error.
    // Then rethrow so the job still exits non-zero.
    try {
      const pushed = await pushInfluxLines(env.VM_WRITE_URL, [
        influxLine('gitlab_gamekeeper_run', { host: env.CF_HOST ?? 'unknown' }, {
          success: 0,
          duration_ms: Date.now() - startedAt,
          error: singleLine(errorMessage(error)),
        }),
      ]);
      if (pushed) {
        log('info', 'failure metrics pushed (run_success=0)');
      } else {
        log('warn', 'failure metrics push skipped (VM_WRITE_URL unset)');
      }
    } catch (pushError) {
      log('warn', `failure metrics push failed: ${errorMessage(pushError)}`);
    }
    throw error;
  }
}

/** One convergent pass over the run book (the body of run()). */
async function converge(env: Env, startedAt: number): Promise<{
  regex: string | null;
  selected: string[];
  edge: EdgeStats | null;
}> {
  const cfg = loadConfig(env);
  log('info', `gitlab-gamekeeper starting (host=${cfg.cfHost}, window=${cfg.windowDays}d, ` +
    `min=${cfg.minRequests}, top=${cfg.topN}${cfg.dryRun ? ', DRY RUN' : ''})`);

  // 1–2. Edge traffic per repository.
  const pathRows = await sqlQuery<PathCountRow>({ cfApiToken: cfg.cfApiToken, ...topArchivePathsQuery(cfg) });
  const counts = aggregateByRepo(pathRows);

  // 3. Visibility of the plausible candidates (look a bit past topN in
  // case the top repos are private).
  const candidates = [...counts.entries()]
    .filter(([, requests]) => requests >= cfg.minRequests)
    .sort((a, b) => b[1] - a[1])
    .slice(0, cfg.topN * 2);
  const visibility = await checkVisibility(
    cfg.gitlabUrl,
    candidates.map(([repo]) => repo),
  );

  // 4. The regex, and the objects that carry it. The Traefik plumbing
  // (hosts, lanes, services, TLS) is configuration-as-code: discover
  // the labeled base routes and derive the overlay from them. Our own
  // output (the derived overlays carry managed-by, and with it the
  // base's derive label) is never base material.
  const selected = selectRepos(counts, visibility, cfg.minRequests, cfg.topN);
  const regex = buildArchivePathRegex(selected);
  const bases = (cfg.dryRun
    ? []
    : await listIngressRoutes(cfg.k8sNamespace, cfg.baseRouteSelector)
  ).filter((object) => !isManagedByUs(object));
  const objects = deriveTraefikObjects(cfg.k8sNamespace, bases, regex, cfg.immutableCacheMiddlewareName);
  // Converge: derived routes whose base left the selector's scope are
  // neutralized (never-match), not deleted — deleting a base garbage-
  // collects its derivatives via ownerReference.
  const existing = cfg.dryRun
    ? []
    : await listIngressRoutes(
        cfg.k8sNamespace,
        `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`,
      );
  const neutralized = neutralizeUnselected(
    existing,
    new Set(objects.map((object) => object.metadata.name)),
  );

  for (const [repo, requests] of candidates) {
    log('info', `candidate ${repo}: ${requests} requests, ` +
      `public=${visibility.get(repo) ? 'yes' : 'no'}`);
  }
  log('info', cfg.dryRun
    ? 'DRY RUN: base-route discovery skipped'
    : bases.length > 0
      ? `base routes: ${bases.map((base) =>
          `${base.metadata.name} (${(base.spec.routes as unknown[]).length} rules)`).join(', ')}`
      : 'no base routes match the selector — overlays will be neutralized');
  log('info', regex
    ? `target regex (${regex.length} chars, ${selected.length} repos): ${regex}`
    : 'no qualifying public repos — derived overlays will be neutralized');

  if (cfg.dryRun) {
    console.log(JSON.stringify(objects, null, 2));
  } else {
    const applied = await ssaApply(cfg.k8sNamespace, [...objects, ...neutralized]);
    log('info', `applied: ${applied.join(', ')}`);
    // Safety valve: with repos selected but no bases to carry them, the
    // edge-cache decision silently would not take effect — configuration
    // drift (missing labels?) that gitsible should be told about. The
    // safe state is already applied above (neutralized overlays).
    if (regex && bases.length === 0) {
      throw new Error(
        `BASE_ROUTE_SELECTOR (${cfg.baseRouteSelector}) matched no ` +
          'IngressRoutes though repositories were selected — check the ' +
          'gitlab.gamekeeper/derive labels in routing.yml',
      );
    }
  }

  // 5. Telemetry — best effort; must never fail the run.
  let edge: EdgeStats | null = null;
  try {
    const rows = await sqlQuery<EdgeRatioRow>({ cfApiToken: cfg.cfApiToken, ...edgeCacheRatioQuery(cfg) });
    const total = rows.reduce((sum, row) => sum + row.requests, 0);
    const cached = rows
      .filter((row) => row.no_origin_contact === 1)
      .reduce((sum, row) => sum + row.requests, 0);
    edge = { total, cached, ratio: total > 0 ? cached / total : null };
  } catch (error) {
    log('warn', `edge-ratio query skipped: ${errorMessage(error)}`);
  }

  try {
    const regexHash = regex
      ? createHash('sha256').update(regex).digest('hex').slice(0, 12)
      : 'none';
    const tags = { host: cfg.cfHost };
    const lines = [
      influxLine('gitlab_gamekeeper_run', tags, {
        success: 1,
        duration_ms: Date.now() - startedAt,
        repos_considered: candidates.length,
        repos_selected: selected.length,
        regex_len: regex ? regex.length : 0,
      }),
      influxLine('gitlab_gamekeeper_regex', tags, { hash: regexHash, len: regex ? regex.length : 0 }),
      influxLine('gitlab_gamekeeper_edge', tags, {
        requests: edge?.total ?? 0,
        cached: edge?.cached ?? 0,
        ...(edge?.ratio !== null && edge?.ratio !== undefined
          ? { hit_ratio: edge.ratio }
          : {}),
      }),
      ...candidates.map(([repo, requests]) =>
        influxLine('gitlab_gamekeeper_repo', { ...tags, repo }, {
          requests_7d: requests,
          public: visibility.get(repo) === true ? 1 : 0,
          selected: selected.includes(repo) ? 1 : 0,
        }),
      ),
    ];
    const pushed = await pushInfluxLines(cfg.vmWriteUrl, lines);
    log('info', pushed
      ? `metrics pushed to VictoriaMetrics (${lines.length} lines)`
      : 'metrics push disabled (VM_WRITE_URL unset)');
  } catch (error) {
    log('warn', `metrics push failed (run continues): ${errorMessage(error)}`);
  }

  return { regex, selected, edge };
}

run(process.env).then(
  (result) => {
    log('info', `done — regex=${result.regex ? 'updated' : 'none'}, ` +
      `edge hit ratio=${result.edge?.ratio ?? 'n/a'}`);
  },
  (error: unknown) => {
    log('error', error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  },
);

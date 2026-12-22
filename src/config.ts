// Environment-driven configuration

export interface Config {
  // Cloudflare — read-only token (Zone Analytics Read on the epfl.ch zone),
  // provisioned by the ops-repo Ansible task (gamekeeper-token.yml).
  cfApiToken: string;
  cfAccountId: string;
  cfZoneId: string;

  // The hostname that the Cloudflare API is queried about.
  cfHost: string;

  // Label selector over the IngressRoutes this program derives its
  // overlay routes from (routing.yml labels the base lanes). All the
  // plumbing — hosts, swim-lanes, services, TLS — lives in
  // configuration-as-code; this program only tacks its archive-path
  // regex onto the bases' matches, so it can never claim a host or
  // service of its own.
  baseRouteSelector: string;

  // The Middleware the derived overlay routes reference by name. The
  // object itself is owned by configuration-as-code (routing.yml),
  // which also sets this variable — the program and the routing
  // config must agree on the name, so it is mandatory (fail fast at
  // startup) rather than hardcoded.
  immutableCacheMiddlewareName: string;

  // GitLab — queried anonymously, on purpose: "anonymous can fetch it" is
  // the ground truth for "safe to cache at the edge". No token needed.
  gitlabUrl: string;

  // Kubernetes — namespace where the managed IngressRoutes live.
  k8sNamespace: string;

  // VictoriaMetrics — Influx line protocol push endpoint. Empty = skip.
  vmWriteUrl: string;

  // Selection tuning.
  topN: number;
  minRequests: number;
  windowDays: number;

  // Log what would happen; touch nothing (also skips in-cluster K8s calls).
  dryRun: boolean;
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function integer(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative integer, got: ${raw}`);
  }
  return value;
}

function truthy(env: Env, name: string): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(env[name] ?? '').toLowerCase());
}

export function loadConfig(env: Env = process.env): Config {
  return {
    cfApiToken: required(env, 'CF_API_TOKEN'),
    cfAccountId: required(env, 'CF_ACCOUNT_ID'),
    cfZoneId: required(env, 'CF_ZONE_ID'),
    cfHost: env.CF_HOST ?? 'gitlab.epfl.ch',

    // The labeled base IngressRoutes (routing.yml) that the overlay
    // routes are derived from.
    baseRouteSelector: env.BASE_ROUTE_SELECTOR ?? 'gitlab.gamekeeper/derive=true',

    // Mandatory: the name of the Middleware object the derived
    // overlays should reference. (That Middleware should set a
    // Cache-Control header on archive responses, which GitLab itself
    // refuses to do.)
    immutableCacheMiddlewareName: required(env, 'IMMUTABLE_CACHE_MIDDLEWARE_NAME'),

    gitlabUrl: (env.GITLAB_URL ?? 'https://gitlab.epfl.ch').replace(/\/+$/, ''),

    k8sNamespace: env.K8S_NAMESPACE ?? 'gitlab',

    vmWriteUrl: env.VM_WRITE_URL ?? '',

    topN: integer(env, 'TOP_N', 10),
    minRequests: integer(env, 'MIN_REQUESTS', 500),
    windowDays: integer(env, 'WINDOW_DAYS', 7),

    dryRun: truthy(env, 'DRY_RUN'),
  };
}

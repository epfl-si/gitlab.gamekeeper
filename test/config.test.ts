import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const BASE_ENV = {
  CF_API_TOKEN: 't',
  CF_ACCOUNT_ID: 'a',
  CF_ZONE_ID: 'z',
  IMMUTABLE_CACHE_MIDDLEWARE_NAME: 'imagine-a-caching-middleware-here',
} as Record<string, string>;

test('loadConfig defaults: cfHost, gitlabUrl follow production', () => {
  const cfg = loadConfig({ ...BASE_ENV });
  assert.equal(cfg.cfHost, 'gitlab.epfl.ch');
  assert.equal(cfg.gitlabUrl, 'https://gitlab.epfl.ch');
  assert.equal(cfg.k8sNamespace, 'gitlab');
  assert.equal(cfg.vmWriteUrl, '');
  assert.equal(cfg.topN, 10);
  assert.equal(cfg.minRequests, 500);
  assert.equal(cfg.windowDays, 7);
  assert.equal(cfg.dryRun, false);
});

test('loadConfig: BASE_ROUTE_SELECTOR defaults to the routing.yml label', () => {
  const cfg = loadConfig({ ...BASE_ENV });
  assert.equal(cfg.baseRouteSelector, 'gitlab.gamekeeper/derive=true');
});

test('loadConfig: BASE_ROUTE_SELECTOR is overridable', () => {
  // Lets a fork or a canary namespace pick its own set of base lanes
  // without touching the program.
  const cfg = loadConfig({
    ...BASE_ENV,
    BASE_ROUTE_SELECTOR: 'gitlab.gamekeeper/derive=canary',
    K8S_NAMESPACE: 'gitlab-test',
  });
  assert.equal(cfg.baseRouteSelector, 'gitlab.gamekeeper/derive=canary');
  assert.equal(cfg.k8sNamespace, 'gitlab-test');
});

test('loadConfig strips trailing slashes from GITLAB_URL', () => {
  const cfg = loadConfig({ ...BASE_ENV, GITLAB_URL: 'https://gitlab.epfl.ch/' });
  assert.equal(cfg.gitlabUrl, 'https://gitlab.epfl.ch');
});

test('loadConfig rejects missing required variables', () => {
  assert.throws(() => loadConfig({}), /Missing required environment variable/);
});

test('loadConfig: IMMUTABLE_CACHE_MIDDLEWARE_NAME is mandatory (no default)', () => {
  // Configuration-as-code owns the Middleware object; the program is
  // told its name. A silent fallback here would derive routes that
  // reference a middleware the routing config never defined — Traefik
  // refuses to install such routes wholesale, and edge caching would
  // quietly vanish. Fail fast instead.
  const { IMMUTABLE_CACHE_MIDDLEWARE_NAME: _omit, ...without } = BASE_ENV;
  assert.throws(
    () => loadConfig(without),
    /Missing required environment variable: IMMUTABLE_CACHE_MIDDLEWARE_NAME/,
  );
  const cfg = loadConfig({ ...without, IMMUTABLE_CACHE_MIDDLEWARE_NAME: 'custom-cache-mw' });
  assert.equal(cfg.immutableCacheMiddlewareName, 'custom-cache-mw');
});

test('loadConfig rejects negative integers', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, TOP_N: '-1' }), /non-negative integer/);
});

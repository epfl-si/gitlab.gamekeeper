import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const BASE_ENV = {
  CF_API_TOKEN: 't',
  CF_ACCOUNT_ID: 'a',
  CF_ZONE_ID: 'z',
} as Record<string, string>;

test('loadConfig defaults: cfHost, routeHost, gitlabUrl follow production', () => {
  const cfg = loadConfig({ ...BASE_ENV });
  assert.equal(cfg.cfHost, 'gitlab.epfl.ch');
  assert.equal(cfg.routeHost, 'gitlab.epfl.ch');
  assert.equal(cfg.gitlabUrl, 'https://gitlab.epfl.ch');
  assert.equal(cfg.k8sNamespace, 'gitlab');
  assert.equal(cfg.vmWriteUrl, '');
  assert.equal(cfg.topN, 10);
  assert.equal(cfg.minRequests, 500);
  assert.equal(cfg.windowDays, 7);
  assert.equal(cfg.dryRun, false);
});

test('loadConfig: CF_HOST steers the inquiry, ROUTE_HOST the managed routes', () => {
  // Test-stage shape: ask Cloudflare/GitLab about production, but only
  // ever claim the stage's own hostname in IngressRoutes.
  const cfg = loadConfig({
    ...BASE_ENV,
    CF_HOST: 'gitlab.epfl.ch',
    GITLAB_URL: 'https://gitlab.epfl.ch',
    ROUTE_HOST: 'gitlab-test.epfl.ch',
    K8S_NAMESPACE: 'gitlab-test',
  });
  assert.equal(cfg.cfHost, 'gitlab.epfl.ch');
  assert.equal(cfg.routeHost, 'gitlab-test.epfl.ch');
  assert.equal(cfg.k8sNamespace, 'gitlab-test');
});

test('loadConfig: ROUTE_HOST falls back to CF_HOST when unset', () => {
  const cfg = loadConfig({ ...BASE_ENV, CF_HOST: 'gitlab.example.org' });
  assert.equal(cfg.routeHost, 'gitlab.example.org');
});

test('loadConfig strips trailing slashes from GITLAB_URL', () => {
  const cfg = loadConfig({ ...BASE_ENV, GITLAB_URL: 'https://gitlab.epfl.ch/' });
  assert.equal(cfg.gitlabUrl, 'https://gitlab.epfl.ch');
});

test('loadConfig rejects missing required variables', () => {
  assert.throws(() => loadConfig({}), /Missing required environment variable/);
});

test('loadConfig rejects negative integers', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, TOP_N: '-1' }), /non-negative integer/);
});

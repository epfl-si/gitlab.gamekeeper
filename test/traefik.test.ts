import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desiredTraefikObjects, MANAGED_OBJECT_NAMES } from '../src/traefik.ts';
import type { K8sObject } from '../src/k8s.ts';

const REGEX = '^/(pizarro/qemu)/-/archive/[0-9a-f]{40}/';

/** K8sObject.spec is deliberately Record<string, unknown> (pure SSA
 * JSON); these narrow it for assertions only. */
interface Route {
  match: string;
  middlewares?: { name: string }[];
  services: { name: string }[];
}

function find(objects: K8sObject[], kind: string, name: string): K8sObject {
  const object = objects.find((o) => o.kind === kind && o.metadata.name === name);
  assert.ok(object, `${kind}/${name} not among ${objects.map((o) => o.kind)}`);
  return object;
}

function routesOf(object: K8sObject): Route[] {
  return object.spec.routes as Route[];
}

test('desiredTraefikObjects: null regex means no objects at all', () => {
  assert.deepEqual(desiredTraefikObjects('gitlab', 'gitlab.epfl.ch', null), []);
});

test('desiredTraefikObjects: middleware injects the Cache-Control header', () => {
  const objects = desiredTraefikObjects('gitlab', 'gitlab.epfl.ch', REGEX);
  const middleware = find(objects, 'Middleware', MANAGED_OBJECT_NAMES.middleware);
  const headers = (middleware.spec.headers as { customResponseHeaders: Record<string, string> })
    .customResponseHeaders;
  assert.deepEqual(headers, { 'Cache-Control': 'public, max-age=300' });
});

test('desiredTraefikObjects: routes claim the given host (never another stage\'s)', () => {
  // The host argument is what the IngressRoutes claim: the caller
  // decides (test stage must claim its own host, cf. config.routeHost).
  for (const host of ['gitlab.epfl.ch', 'gitlab-test.epfl.ch']) {
    const objects = desiredTraefikObjects('gitlab-test', host, REGEX);
    const routeObjects = objects.filter((o) => o.kind === 'IngressRoute');
    assert.equal(routeObjects.length, 2);
    for (const routeObject of routeObjects) {
      assert.equal(routeObject.metadata.namespace, 'gitlab-test');
      for (const route of routesOf(routeObject)) {
        assert.ok(route.match.includes(`Host(\`${host}\`)`), `${host} missing in: ${route.match}`);
        assert.ok(route.match.includes(`PathRegexp(\`${REGEX}\`)`));
      }
    }
  }
});

test('desiredTraefikObjects: lane split (CN → abuse) and explicit priority', () => {
  const objects = desiredTraefikObjects('gitlab', 'gitlab.epfl.ch', REGEX);
  const cloudflare = find(objects, 'IngressRoute', MANAGED_OBJECT_NAMES.routeCloudflare);
  const abuse = find(objects, 'IngressRoute', MANAGED_OBJECT_NAMES.routeAbuse);

  const [plainRoute] = routesOf(cloudflare);
  assert.ok(plainRoute);
  assert.ok(!plainRoute.match.includes('CF-IPCountry'));
  assert.equal(plainRoute.services[0]?.name, 'gitlab-webservice-cloudflare');

  const [cnRoute] = routesOf(abuse);
  assert.ok(cnRoute);
  assert.ok(cnRoute.match.includes('Header(`CF-IPCountry`, `CN`)'));
  assert.equal(cnRoute.services[0]?.name, 'gitlab-webservice-abuse');

  // No explicit spec.priority (the CRD doesn't declare it): precedence
  // must come from Traefik's rule-length ordering, so every managed
  // match has to out-length the longest lane-router rule it competes
  // with (PathPrefix + Host + the CN header, cf. routing.yml).
  const longestLaneRule =
    `PathPrefix(\`/\`) && Host(\`gitlab.epfl.ch\`) && Header(\`CF-IPCountry\`, \`CN\`)`;
  assert.ok(plainRoute.match.length > longestLaneRule.length,
    `match too short to win by rule length: ${plainRoute.match}`);
  assert.ok(cnRoute.match.length > longestLaneRule.length,
    `match too short to win by rule length: ${cnRoute.match}`);

  // Both lanes carry the cache-header middleware:
  assert.deepEqual(plainRoute.middlewares, [{ name: MANAGED_OBJECT_NAMES.middleware }]);
  assert.deepEqual(cnRoute.middlewares, [{ name: MANAGED_OBJECT_NAMES.middleware }]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveTraefikObjects,
  neutralizeUnselected,
  RESPONSE_HEADERS_SUFFIX,
  MANAGED_BY_LABEL,
  MANAGED_BY_VALUE,
} from '../src/traefik.ts';
import type { K8sObject } from '../src/k8s.ts';

const REGEX = '^/(pizarro/qemu)/-/archive/[0-9a-f]{40}/';

const MW_NAME = 'test-only-cache-headers';

/** K8sObject.spec is deliberately Record<string, unknown> (pure SSA
 * JSON); these narrow it for assertions only. */
interface Route {
  match: string;
  middlewares?: { name: string }[];
  services: { name: string }[];
}

/** A faithful copy of `IngressRoute/gitlab-webservice-cloudflare` from
 * routing.yml: two rules — CN-country traffic to the abuse lane, plain
 * traffic to the cloudflare lane — on the websecure entrypoint. */
function cloudflareBase(): K8sObject {
  return {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name: 'gitlab-webservice-cloudflare',
      namespace: 'gitlab-test',
      uid: 'base-uid-1',
      annotations: { 'kubernetes.io/ingress.class': 'traefik' },
    },
    spec: {
      entryPoints: ['websecure'],
      routes: [
        {
          kind: 'Rule',
          match: 'PathPrefix(`/`) && Host(`gitlab-test.epfl.ch`) && Header(`CF-IPCountry`, `CN`)',
          services: [{ name: 'gitlab-webservice-abuse', port: 8181 }],
        },
        {
          kind: 'Rule',
          match: 'PathPrefix(`/`) && Host(`gitlab-test.epfl.ch`)',
          services: [{ name: 'gitlab-webservice-cloudflare', port: 8181 }],
        },
      ],
      tls: { secretName: 'gitlab-tls' },
    },
  };
}

function find(objects: K8sObject[], kind: string, name: string): K8sObject {
  const object = objects.find((o) => o.kind === kind && o.metadata.name === name);
  assert.ok(object, `${kind}/${name} not among ${objects.map((o) => o.kind)}`);
  return object;
}

function routesOf(object: K8sObject): Route[] {
  return object.spec.routes as Route[];
}

test('deriveTraefikObjects: one overlay per base, named <base>-response-headers-dynamic', () => {
  const base = cloudflareBase();
  const objects = deriveTraefikObjects('gitlab-test', [base], REGEX, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  assert.equal(derived.metadata.namespace, 'gitlab-test');
  assert.equal(derived.apiVersion, base.apiVersion);
  assert.equal(derived.kind, base.kind);
});

test('deriveTraefikObjects: overlay is owned by its base', () => {
  // Deleting a base garbage-collects the derivative; the program needs
  // no delete RBAC of its own.
  const objects = deriveTraefikObjects('gitlab-test', [cloudflareBase()], REGEX, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  assert.deepEqual(derived.metadata.ownerReferences, [{
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    name: 'gitlab-webservice-cloudflare',
    uid: 'base-uid-1',
  }]);
});

test('deriveTraefikObjects: every rule match gains the archive regex', () => {
  const objects = deriveTraefikObjects('gitlab-test', [cloudflareBase()], REGEX, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  const routes = routesOf(derived);
  assert.equal(routes.length, 2);
  const [cnRoute, plainRoute] = routes;
  assert.ok(cnRoute && plainRoute);
  assert.equal(
    cnRoute.match,
    'PathPrefix(`/`) && Host(`gitlab-test.epfl.ch`) && Header(`CF-IPCountry`, `CN`)' +
      ` && PathRegexp(\`${REGEX}\`)`,
  );
  assert.equal(
    plainRoute.match,
    'PathPrefix(`/`) && Host(`gitlab-test.epfl.ch`)' +
      ` && PathRegexp(\`${REGEX}\`)`,
  );
});

test('deriveTraefikObjects: lane services copied verbatim (CN → abuse)', () => {
  // The program holds no opinion about lanes: whatever the base says,
  // the overlay repeats.
  const objects = deriveTraefikObjects('gitlab-test', [cloudflareBase()], REGEX, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  const [cnLane, plainLane] = routesOf(derived);
  assert.ok(cnLane && plainLane);
  assert.deepEqual(cnLane.services, [{ name: 'gitlab-webservice-abuse', port: 8181 }]);
  assert.deepEqual(plainLane.services, [{ name: 'gitlab-webservice-cloudflare', port: 8181 }]);
  assert.deepEqual(derived.spec.entryPoints, ['websecure']);
  assert.deepEqual(derived.spec.tls, { secretName: 'gitlab-tls' });
  assert.deepEqual(derived.metadata.annotations, { 'kubernetes.io/ingress.class': 'traefik' });
});

test('deriveTraefikObjects: cache middleware appended after the base\'s own', () => {
  const base = cloudflareBase();
  const baseRoutes = base.spec.routes as Route[];
  const plainRule = baseRoutes[1];
  assert.ok(plainRule);
  plainRule.middlewares = [{ name: 'some-existing-mw' }];
  const objects = deriveTraefikObjects('gitlab-test', [base], REGEX, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  const [cnRule, plainOut] = routesOf(derived);
  assert.ok(cnRule && plainOut);
  assert.deepEqual(cnRule.middlewares, [{ name: MW_NAME }]);
  assert.deepEqual(plainOut.middlewares, [{ name: 'some-existing-mw' }, { name: MW_NAME }]);
});

test('deriveTraefikObjects: null regex yields never-matching overlays', () => {
  // Better no regex at all than a broken overlay: the derived routes
  // stay but match nothing, and the base catch-all serves traffic.
  const objects = deriveTraefikObjects('gitlab-test', [cloudflareBase()], null, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  for (const route of routesOf(derived)) {
    assert.ok(route.match.endsWith(' && PathRegexp(`^$`)'), route.match);
  }
});

test('deriveTraefikObjects: base labels ride along, managed-by added', () => {
  const base = cloudflareBase();
  base.metadata.labels = { 'lane': 'cloudflare' };
  const objects = deriveTraefikObjects('gitlab-test', [base], REGEX, MW_NAME);
  const derived = find(objects, 'IngressRoute', `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`);
  assert.deepEqual(derived.metadata.labels, {
    'lane': 'cloudflare',
    [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
    'app.kubernetes.io/name': 'gitlab-gamekeeper',
  });
});

test('deriveTraefikObjects: base without rules is skipped', () => {
  const empty = cloudflareBase();
  empty.metadata.name = 'gitlab-webservice-empty';
  empty.spec.routes = [];
  const objects = deriveTraefikObjects('gitlab-test', [empty], REGEX, MW_NAME);
  assert.equal(objects.filter((o) => o.kind === 'IngressRoute').length, 0);
});

test('deriveTraefikObjects: any number of bases, any shape', () => {
  // Lane-count agnostic: two differently-shaped bases → two overlays.
  const other = cloudflareBase();
  other.metadata.name = 'gitlab-webservice-internal';
  other.metadata.uid = 'base-uid-2';
  other.spec.entryPoints = ['gitlab-internal'];
  const objects = deriveTraefikObjects('gitlab-test', [cloudflareBase(), other], REGEX, MW_NAME);
  const routeObjects = objects.filter((o) => o.kind === 'IngressRoute');
  assert.equal(routeObjects.length, 2);
  for (const routeObject of routeObjects) {
    assert.ok(routeObject.metadata.name.endsWith(RESPONSE_HEADERS_SUFFIX));
    assert.equal(routeObject.metadata.ownerReferences?.[0]?.uid, routeObject.metadata.name ===
      `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}` ? 'base-uid-1' : 'base-uid-2');
  }
});

test('deriveTraefikObjects: never derives from its own output (no cascade)', () => {
  // Regression: the derived overlay inherits its base's labels —
  // including the derive selector's — so the discovery selector matches
  // it on the next run. Deriving from it again would cascade
  // (<base>-response-headers-dynamic-response-headers-dynamic) and the
  // Role's resourceNames would (rightly) 403 the PATCH. Managed-by
  // objects are not base material.
  const overlay = {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name: `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`,
      namespace: 'gitlab-test',
      uid: 'overlay-uid',
      labels: {
        'gitlab.gamekeeper/derive': 'true',
        [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
      },
    },
    spec: {
      routes: [{ kind: 'Rule', match: 'PathPrefix(`/`) && Host(`gitlab-test.epfl.ch`)', services: [{ name: 'svc' }] }],
    },
  } as unknown as K8sObject;

  const objects = deriveTraefikObjects('gitlab-test', [cloudflareBase(), overlay], REGEX, MW_NAME);
  const names = objects.map((o) => o.metadata.name);
  // Only the one legitimate overlay: no middleware object (that is
  // configuration-as-code's), no cascade.
  assert.deepEqual(names, [
    `gitlab-webservice-cloudflare${RESPONSE_HEADERS_SUFFIX}`,
  ]);
  assert.ok(!names.some((n) => n.endsWith(`${RESPONSE_HEADERS_SUFFIX}${RESPONSE_HEADERS_SUFFIX}`)));
});

test('neutralizeUnselected: leftovers become never-matching, server fields stripped', () => {
  const current = deriveTraefikObjects('gitlab-test', [cloudflareBase()], REGEX, MW_NAME);
  const currentNames = new Set(current.map((o) => o.metadata.name));

  // A stale overlay from a base that left the selector's scope, as the
  // API server would list it (server-set fields included).
  const stale = {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name: `gitlab-webservice-old${RESPONSE_HEADERS_SUFFIX}`,
      namespace: 'gitlab-test',
      uid: 'stale-uid',
      resourceVersion: '12345',
      creationTimestamp: '2026-01-01T00:00:00Z',
      managedFields: [{ manager: 'gitlab-gamekeeper' }],
      labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
      ownerReferences: [{ apiVersion: 'traefik.io/v1alpha1', kind: 'IngressRoute', name: 'gitlab-webservice-old', uid: 'old-uid' }],
    },
    spec: {
      entryPoints: ['websecure'],
      routes: [{ kind: 'Rule', match: 'PathPrefix(`/`) && Host(`gitlab.epfl.ch`)', services: [{ name: 'svc' }] }],
    },
    status: { conditions: [] },
  } as unknown as K8sObject;

  const neutralized = neutralizeUnselected([...current, stale], currentNames);
  assert.equal(neutralized.length, 1);
  const [staleOut] = neutralized;
  assert.ok(staleOut);
  assert.equal(staleOut.metadata.name, `gitlab-webservice-old${RESPONSE_HEADERS_SUFFIX}`);

  // The sentinel replaces the whole match: the stale overlay can never
  // grab traffic, whatever host it used to claim.
  const [sentinelRoute] = routesOf(staleOut);
  assert.ok(sentinelRoute);
  assert.equal(sentinelRoute.match, 'PathRegexp(`^$`)');
  // Services and ownership stay (the object is the same, just inert);
  // server-set fields must not be echoed back by a server-side apply.
  assert.deepEqual(sentinelRoute.services, [{ name: 'svc' }]);
  assert.ok(!('uid' in staleOut.metadata));
  assert.ok(!('resourceVersion' in staleOut.metadata));
  assert.ok(!('managedFields' in staleOut.metadata));
  assert.ok(!('status' in staleOut));
  assert.deepEqual(staleOut.metadata.ownerReferences?.[0]?.name, 'gitlab-webservice-old');
});

test('neutralizeUnselected: keeps everything current untouched', () => {
  const current = deriveTraefikObjects('gitlab-test', [cloudflareBase()], REGEX, MW_NAME);
  const names = new Set(current.map((o) => o.metadata.name));
  assert.deepEqual(neutralizeUnselected(current, names), []);
});

test('neutralizeUnselected: object without routes tolerated', () => {
  // Not every managed object has spec.routes (e.g. a Middleware-style
  // leftover from an earlier program version); such objects must be
  // passed through the server-field strip untouched.
  const routesLess = {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name: `odd${RESPONSE_HEADERS_SUFFIX}`,
      namespace: 'gitlab-test',
      uid: 'odd-uid',
      resourceVersion: '99',
      managedFields: [{ manager: 'gitlab-gamekeeper' }],
    },
    spec: { headers: { customResponseHeaders: { 'Cache-Control': 'public' } } },
  } as unknown as K8sObject;
  const names = new Set([`unrelated${RESPONSE_HEADERS_SUFFIX}`]);
  const neutralized = neutralizeUnselected([routesLess], names);
  // No spec.routes → left as-is apart from the server-field strip.
  assert.equal(neutralized.length, 1);
  const [out] = neutralized;
  assert.ok(out);
  assert.equal(out.metadata.name, `odd${RESPONSE_HEADERS_SUFFIX}`);
  assert.deepEqual(out.spec, routesLess.spec);
  assert.ok(!('uid' in out.metadata));
  assert.ok(!('managedFields' in out.metadata));
});

// The Kubernetes objects this program manages, as pure data.
//
// Design notes:
//
//  * The Traefik plumbing — hosts, swim-lanes, services, TLS — lives in
//    configuration-as-code (routing.yml). This program holds no opinion
//    about it: it discovers the labeled "base" IngressRoutes at run time
//    (label selector from BASE_ROUTE_SELECTOR) and derives an overlay
//    route per base by tacking `&& PathRegexp(<regex>)` onto every
//    rule's match. The derived route copies the base wholesale
//    (services, TLS, entrypoints, per-rule middlewares), so the
//    swim-lane split (e.g. CN-country traffic to the abuse lane) keeps
//    working without this program knowing that lanes exist.
//  * The derived match is strictly longer than its base's, so Træfik's
//    rule-length ordering makes the overlay win — without spec.priority,
//    which this cluster's CRD does not declare.
//  * Every derived route carries an ownerReference to its base: deleting
//    a base (lane reorg) garbage-collects the derivative. blockOwner-
//    Deletion stays false — the base remains freely deletable, and this
//    program holds no delete RBAC at all (see neutralizeUnselected).
//  * The Middleware sets `Cache-Control: public, max-age=300` — the
//    one header GitLab itself refuses to send. Cloudflare's default
//    origin-respecting caching then picks the response up (tar.gz/zip
//    are in CF's default cached-extension list).

import type { K8sObject } from './k8s.ts';

/** Suffix of the derived (overlay) IngressRoutes. */
export const RESPONSE_HEADERS_SUFFIX = '-response-headers-dynamic';

/** The one piece of routing policy this program owns: the response
 * header that makes Cloudflare cache archive responses. */
export const CACHE_MIDDLEWARE_NAME = 'archive-cache-headers';

export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
export const MANAGED_BY_VALUE = 'gitlab-gamekeeper';

/** True for this program's own output (the derived overlays and the
 * middleware). Such objects must never be treated as base material:
 * the derived routes inherit their base's labels — including the
 * derive selector's — so a naive discovery would cascade
 * (<base>-response-headers-dynamic-response-headers-dynamic, …). */
export function isManagedByUs(object: K8sObject): boolean {
  return object.metadata.labels?.[MANAGED_BY_LABEL] === MANAGED_BY_VALUE;
}

const LABELS: Record<string, string> = {
  [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
  'app.kubernetes.io/name': 'gitlab-gamekeeper',
};

const CACHE_CONTROL_VALUE = 'public, max-age=300';

/** Matches nothing: the sentinel for "no regex" (no qualifying repos)
 * and for derived routes whose base left the selector's scope. The
 * route stays but is inert; traffic falls through to the base
 * catch-all, which is configuration-as-code's failsafe. */
const NEVER_MATCH_REGEX = '^$';

export function cacheMiddleware(namespace: string): K8sObject {
  return {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'Middleware',
    metadata: { name: CACHE_MIDDLEWARE_NAME, namespace, labels: { ...LABELS } },
    spec: {
      headers: {
        customResponseHeaders: { 'Cache-Control': CACHE_CONTROL_VALUE },
      },
    },
  };
}

/** The overlay objects for the given bases: the cache-header middleware
 * plus one derived IngressRoute per base (bases without rules are
 * skipped). `regex === null` derives never-matching overlays — nothing
 * is cached until a qualifying repo shows up. */
export function deriveTraefikObjects(
  namespace: string,
  bases: readonly K8sObject[],
  regex: string | null,
): K8sObject[] {
  const effectiveRegex = regex ?? NEVER_MATCH_REGEX;
  const derived = bases
    .filter((base) => !isManagedByUs(base))
    .filter((base) => Array.isArray(base.spec.routes) && base.spec.routes.length > 0)
    .map((base): K8sObject => {
      const rules = base.spec.routes as Array<Record<string, unknown>>;
      return {
        apiVersion: base.apiVersion,
        kind: base.kind,
        metadata: {
          name: `${base.metadata.name}${RESPONSE_HEADERS_SUFFIX}`,
          namespace,
          labels: { ...base.metadata.labels, ...LABELS },
          annotations: base.metadata.annotations,
          ...(base.metadata.uid
            ? {
                ownerReferences: [
                  {
                    apiVersion: base.apiVersion,
                    kind: base.kind,
                    name: base.metadata.name,
                    uid: base.metadata.uid,
                  },
                ],
              }
            : {}),
        },
        spec: {
          ...base.spec,
          routes: rules.map((rule) => ({
            ...rule,
            match: `${rule.match} && PathRegexp(\`${effectiveRegex}\`)`,
            middlewares: [
              ...((rule.middlewares as Array<Record<string, unknown>>) ?? []),
              { name: CACHE_MIDDLEWARE_NAME },
            ],
          })),
        },
      };
    });
  return [cacheMiddleware(namespace), ...derived];
}

/** Server-side apply must not echo server-set fields back; strip them
 * from an object as read from the API. */
function stripServerFields(object: K8sObject): K8sObject {
  const {
    uid: _uid,
    resourceVersion: _rv,
    creationTimestamp: _ct,
    managedFields: _mf,
    generation: _gen,
    selfLink: _self,
    ...metadata
  } = object.metadata as Record<string, unknown> & typeof object.metadata;
  const { status: _status, ...rest } = object as unknown as Record<string, unknown>;
  return { ...(rest as unknown as K8sObject), metadata };
}

/** Reconcile the leftovers: derived routes this run did NOT derive
 * (their base left the selector's scope — ownerReferences only
 * garbage-collect on base *deletion*) are re-applied as never-matching.
 * The objects stay; the API server removes them once their base is
 * deleted. */
export function neutralizeUnselected(
  existing: readonly K8sObject[],
  currentNames: ReadonlySet<string>,
): K8sObject[] {
  return existing
    .filter((object) => !currentNames.has(object.metadata.name))
    .map((object) => {
      const rules = object.spec.routes as Array<Record<string, unknown>> | undefined;
      return {
        ...stripServerFields(object),
        spec: {
          ...object.spec,
          ...(Array.isArray(rules)
            ? {
                routes: rules.map((rule) => ({
                  ...rule,
                  match: `PathRegexp(\`${NEVER_MATCH_REGEX}\`)`,
                })),
              }
            : {}),
        },
      };
    });
}

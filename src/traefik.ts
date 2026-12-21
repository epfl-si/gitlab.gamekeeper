// The Kubernetes objects this program manages, as pure data.
//
// Design notes (carried over from the OUT0013539 cache-analysis):
//
//  * Only *public* repositories may appear in the regex: the edge serves
//    a cached response to anyone holding the URL, so a cached private
//    repo archive would leak its contents. The caller guarantees the
//    repo list is anonymous-visible.
//  * The regex pins 40-hex SHAs only — branch archives never match.
//  * `?path=` subdirectory archives differ in content; the Traefik
//    regex intentionally ignores the query string (only the path is
//    matched) — content variance lives at the cache-key level, not here.
//  * Two IngressRoutes, preserving the swim-lane split of
//    IngressRoute/gitlab-webservice-cloudflare (routing.yml): CN-country
//    requests keep going to the `abuse` lane, everything else to the
//    `cloudflare` lane. No explicit `spec.priority`: this cluster's
//    Traefik CRD does not declare the field (server rejects it with
//    "field not declared in schema"). Precedence comes from Traefik's
//    rule-length ordering instead — our matches are strictly longer
//    than the lane routers' `PathPrefix(`/`) && Host(...)``, so the
//    archive routers win (see the length test in test/traefik.test.ts).
//  * The Middleware sets `Cache-Control: public, max-age=300` — the
//    one header GitLab itself refuses to send. Cloudflare's default
//    origin-respecting caching then picks the response up (tar.gz/zip
//    are in CF's default cached-extension list).

import type { K8sObject } from './k8s.ts';

export const MANAGED_OBJECT_NAMES = {
  middleware: 'archive-cache-headers',
  routeCloudflare: 'archive-cache-cloudflare',
  routeAbuse: 'archive-cache-abuse',
} as const;

const LABELS: Record<string, string> = {
  'app.kubernetes.io/name': 'gitlab-gamekeeper',
  'app.kubernetes.io/managed-by': 'gitlab-gamekeeper',
};

const CACHE_CONTROL_VALUE = 'public, max-age=300';

export function desiredTraefikObjects(
  namespace: string,
  host: string,
  regex: string | null,
): K8sObject[] {
  if (!regex) return [];

  const labels = { ...LABELS };
  const laneRoute = (name: string, match: string, service: string): K8sObject => ({
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name,
      namespace,
      labels,
      annotations: { 'kubernetes.io/ingress.class': 'traefik' },
    },
    spec: {
      entryPoints: ['websecure'],
      routes: [
        {
          kind: 'Rule',
          match,
          middlewares: [{ name: MANAGED_OBJECT_NAMES.middleware }],
          services: [{ name: service, port: 8181 }],
        },
      ],
      tls: { secretName: 'gitlab-tls' },
    },
  });

  const hostAndPath = `Host(\`${host}\`) && PathRegexp(\`${regex}\`)`;

  return [
    {
      apiVersion: 'traefik.io/v1alpha1',
      kind: 'Middleware',
      metadata: { name: MANAGED_OBJECT_NAMES.middleware, namespace, labels },
      spec: {
        headers: {
          customResponseHeaders: { 'Cache-Control': CACHE_CONTROL_VALUE },
        },
      },
    },
    laneRoute(
      MANAGED_OBJECT_NAMES.routeCloudflare,
      hostAndPath,
      'gitlab-webservice-cloudflare',
    ),
    laneRoute(
      MANAGED_OBJECT_NAMES.routeAbuse,
      `${hostAndPath} && Header(\`CF-IPCountry\`, \`CN\`)`,
      'gitlab-webservice-abuse',
    ),
  ];
}

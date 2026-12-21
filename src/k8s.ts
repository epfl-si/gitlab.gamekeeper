// Minimal in-cluster Kubernetes client — zero dependencies, speaking
// server-side apply (SSA) straight to the API server with the pod's
// service account.
//
// Why SSA with fieldManager=gitlab-gamekeeper: idempotent, ownership is
// visible in the object (`metadata.managedFields`), and concurrent
// edits by another controller surface as conflicts instead of silent
// clobbers.

import https from 'node:https';
import fs from 'node:fs';

const API_GROUP = 'traefik.io';
const API_VERSION = 'v1alpha1';
export const FIELD_MANAGER = 'gitlab-gamekeeper';

const PLURALS: Record<string, string> = {
  IngressRoute: 'ingressroutes',
  Middleware: 'middlewares',
};

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

/** The objects this program manages — loose on purpose: they are pure
 * JSON data for a server-side apply, not a Kubernetes SDK. */
export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: Array<{
      apiVersion: string;
      kind: string;
      name: string;
      uid: string;
    }>;
  };
  spec: Record<string, unknown>;
}

interface ServiceAccountContext {
  host: string;
  port: string;
  ca: Buffer;
  token: string;
}

function serviceAccountContext(): ServiceAccountContext {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  if (!host) {
    throw new Error(
      'Not running in a cluster (KUBERNETES_SERVICE_HOST unset); ' +
        'use DRY_RUN=1 for off-cluster runs',
    );
  }
  return {
    host,
    port: process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? '443',
    ca: fs.readFileSync(`${SA_DIR}/ca.crt`),
    // Bound tokens rotate; read fresh on every call.
    token: fs.readFileSync(`${SA_DIR}/token`, 'utf8').trim(),
  };
}

function request(
  ctx: ServiceAccountContext,
  method: string,
  path: string,
  body?: string,
  contentType?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: ctx.host,
        port: ctx.port,
        path,
        method,
        ca: ctx.ca,
        headers: {
          Authorization: `Bearer ${ctx.token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': contentType ?? 'application/json' } : {}),
        },
        timeout: 30_000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolve(data);
          } else {
            reject(
              new Error(
                `${method} ${path} → ${status}: ${data.slice(0, 400)}`,
              ),
            );
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    if (body) req.write(body);
    req.end();
  });
}

function objectPath(namespace: string, kind: string, name: string, query = ''): string {
  const plural = PLURALS[kind];
  if (!plural) throw new Error(`Unsupported kind: ${kind}`);
  return (
    `/apis/${API_GROUP}/${API_VERSION}/namespaces/${namespace}/${plural}/${name}${query}`
  );
}

/** Server-side apply a list of objects (creates them if absent). */
export async function ssaApply(
  namespace: string,
  objects: readonly K8sObject[],
): Promise<string[]> {
  const ctx = serviceAccountContext();
  const applied: string[] = [];
  for (const object of objects) {
    const path =
      objectPath(namespace, object.kind, object.metadata.name) +
      `?fieldManager=${FIELD_MANAGER}&force=false`;
    await request(
      ctx,
      'PATCH',
      path,
      JSON.stringify(object),
      'application/apply-patch+yaml',
    );
    applied.push(`${object.kind}/${object.metadata.name}`);
  }
  return applied;
}

/** List IngressRoutes in a namespace, filtered by label selector.
 * Returns the raw API items (uid, resourceVersion, … included) — the
 * caller strips server fields before applying anything back. */
export async function listIngressRoutes(
  namespace: string,
  labelSelector: string,
): Promise<K8sObject[]> {
  const ctx = serviceAccountContext();
  const path =
    `/apis/${API_GROUP}/${API_VERSION}/namespaces/${namespace}/ingressroutes` +
    `?labelSelector=${encodeURIComponent(labelSelector)}`;
  const body = await request(ctx, 'GET', path);
  const parsed = JSON.parse(body) as { items?: K8sObject[] };
  return parsed.items ?? [];
}

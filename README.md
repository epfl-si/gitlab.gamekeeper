# gitlab-gamekeeper

Keeps the **edge-cache path regex** for GitLab `/-/archive/` URLs in sync
with reality, automatically, as an hourly Kubernetes CronJob.

## Architecture

```mermaid
flowchart LR
    cf["Cloudflare SQL Analytics<br>(read-only, per-path<br>archive request counts)"]
    gl["GitLab API<br>(anonymous — the ground<br>truth for cacheability)"]

    subgraph tick["one CronJob tick, every hour"]
        agg["aggregate"] --> rank["rank"]
        rank --> filter["filter: is the project<br>PUBLIC?"]
        filter --> regex["build regex"]
    end

    cf --> agg
    gl --> filter

    regex --> mw["Middleware/archive-cache-headers<br>Cache-Control: public, max-age=300"]
    regex --> irc["IngressRoute/archive-cache-cloudflare<br>Host + PathRegexp(regex) → cloudflare lane"]
    regex --> ira["IngressRoute/archive-cache-abuse<br>same + CF-IPCountry=CN → abuse lane"]

    tick -. "run/repo/edge-hit metrics" .-> vm["VictoriaMetrics<br>(Grafana → gitlab-grafana)"]
```

gitlab-gamekeeper should be given read-only access to the Cloudflare
API, and a Kubernetes `ServiceAccount` with the appropriate set of
permissions.

The runtime has **zero npm dependencies** — k8s API is reached over
`node:https` using the pod's service account, everything else over
`fetch`.

The source code is **TypeScript, without a build step.** This
restricts the project's acceptable use of TypeScript to the so-called
[erasable
syntax](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly)
subset of it.

### Source Layout

| Path | Role |
|---|---|
| `src/config.ts` | env → config (the CronJob's env is the single source) |
| `src/regex.ts` | pure logic: bucket paths → repos → regex (tested) |
| `src/traefik.ts` | pure logic: the 3 Kubernetes objects as data (tested via regex) |
| `src/cloudflare.ts` | SQL Analytics client (Zone-Tag scoped queries) |
| `src/gitlab.ts` | anonymous visibility checks (fail-closed) |
| `src/k8s.ts` | zero-dep in-cluster client; server-side apply, fieldManager=gitlab-gamekeeper |
| `src/metrics.ts` | Influx line protocol push → VictoriaMetrics |
| `src/index.ts` | orchestration; DRY_RUN=1 prints objects instead of applying |
| `test/` | `node --test "test/*.test.ts"` (zero test dependencies) |

## Local development

```sh
npm install                     # typescript + @types/node, that's all
npm run typecheck               # tsc --noEmit
npm test                        # pure-logic tests, no network
cp .env.example .env            # fill the CF_* values (see below)
set -a; source .env; set +a
node src/index.ts               # DRY_RUN=1 in the example → prints objects, touches nothing
```

For a real token, don't mint one by hand — pull what the cluster uses:

```sh
kubectl -n gitlab-test get secret gitlab-gamekeeper \
  -o jsonpath='{.data.cf_api_token}' | base64 -d
# same for cf_account_id and cf_zone_id
```

## Metrics catalog (VictoriaMetrics, measurement `gitlab_gamekeeper_*`)

| Metric | Meaning |
|---|---|
| `gitlab_gamekeeper_run_success` | 1/0 per run (Grafana stat panel) |
| `gitlab_gamekeeper_run_duration_ms` | wall time of a run |
| `gitlab_gamekeeper_run_repos_{considered,selected}` | pipeline shape |
| `gitlab_gamekeeper_regex_len` | current regex length (sudden jumps = config drift or traffic shift) |
| `gitlab_gamekeeper_repo_requests_7d{repo=…,public=…,selected=…}` | per-repo archive traffic, visibility and selection |
| `gitlab_gamekeeper_edge_{requests,cached,hit_ratio}` | edge behaviour on archive paths over the window |

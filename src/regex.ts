// Pure logic — no I/O. Everything testable lives here.

export const ARCHIVE_MARKER = '/-/archive/';

// Only content-addressed, immutable archives qualify for edge caching:
// a 40-hex commit SHA. Branch/tag archives (`/-/archive/main/...`) are
// mutable and must never match.
export const SHA_ARCHIVE_TAIL = '/-/archive/[0-9a-f]{40}/';

/** One Cloudflare SQL result row: a full URL path and its request count. */
export interface PathCountRow {
  clientRequestPath: string;
  requests: number;
}

// `/<repo>/-/archive/<sha>/<name>.<ext>?path=...` → `<repo>`
export function repoFromPath(path: string): string | null {
  const marker = path.indexOf(ARCHIVE_MARKER);
  if (marker <= 0) return null;
  return path.startsWith('/') ? path.slice(1, marker) : path.slice(0, marker);
}

// Cloudflare SQL gives us per-full-path counts (no substringIndex in the
// dialect); bucket them client-side by repository.
export function aggregateByRepo(rows: readonly PathCountRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const repo = repoFromPath(row.clientRequestPath);
    if (repo === null) continue;
    counts.set(repo, (counts.get(repo) ?? 0) + row.requests);
  }
  return counts;
}

// GitLab project paths may contain `.` (e.g. `spc/public/meq/meq-2.1`).
// Escape everything that Go regexp (Traefik) would treat as metacharacters.
export function escapeRepoForRegex(repo: string): string {
  return repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function selectRepos(
  counts: ReadonlyMap<string, number>,
  visibility: ReadonlyMap<string, boolean>,
  minRequests: number, // minimum 7d requests to bother
  topN: number,        // cap on the regex length (keep Traefik rule readable)
): string[] {
  return [...counts.entries()]
    .filter(([repo, requests]) => requests >= minRequests && visibility.get(repo) === true)
    .sort((a, b) => b[1] - a[1])
    .slice(0, topN)
    .map(([repo]) => repo);
}

export function buildArchivePathRegex(repos: readonly string[]): string | null {
  if (repos.length === 0) return null;
  return '^/(' + repos.map(escapeRepoForRegex).join('|') + ')' + SHA_ARCHIVE_TAIL;
}

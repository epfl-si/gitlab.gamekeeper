// Anonymous GitLab visibility check — deliberately token-less.
//
// The security property we need is "an anonymous user over the public
// internet can fetch this project's archive". The anonymous API answers
// exactly that: 200 for public projects, 401/403/404 for anything
// internal or private. A token would give a *worse* answer (it would
// see private repos too) while adding a secret to manage.

export async function isProjectPublic(gitlabUrl: string, repo: string): Promise<boolean> {
  const url =
    `${gitlabUrl}/api/v4/projects/${encodeURIComponent(repo)}?simple=true`;
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'follow',
    });
    if (response.status === 200) return true;
    if ([401, 403, 404].includes(response.status)) return false;
    // Unexpected (rate limit, 5xx): treat as not-public. Fail closed —
    // a missing cache entry costs an origin fetch; a wrongly cached
    // private repo costs a leak.
    console.warn(`[gitlab] unexpected status ${response.status} for ${repo}`);
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[gitlab] fetch failed for ${repo}: ${message}`);
    return false;
  }
}

export async function checkVisibility(
  gitlabUrl: string,
  repos: readonly string[],
  { concurrency = 4 }: { concurrency?: number } = {},
): Promise<Map<string, boolean>> {
  const visibility = new Map<string, boolean>();
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < repos.length) {
      const repo = repos[cursor++];
      if (repo === undefined) return; // the while bound makes this unreachable
      visibility.set(repo, await isProjectPublic(gitlabUrl, repo));
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, repos.length) }, worker),
  );
  return visibility;
}

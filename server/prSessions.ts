import type { Exec } from './exec';
import type { GitHub, RepoRow } from './github';
import type { HeadResolver } from './session';

// PR mode: a PR reference as the user gives it, and the head resolver of a PR session.

export class BadPrRef extends Error {}

// A PR: its head and the merge-base with its base branch, fetched from origin.
export function prResolver(
  deps: { exec: Exec; github: GitHub },
  repo: RepoRow,
  prNumber: number,
): HeadResolver {
  const git = async (...args: string[]) =>
    (await deps.exec('git', args, { cwd: repo.path })).stdout.trim();
  const fetchSha = async (ref: string) => {
    await git('fetch', 'origin', ref);
    return git('rev-parse', 'FETCH_HEAD');
  };
  return {
    labels: ['Resolving PR', 'Fetching PR head', 'Fetching base branch', 'Computing merge-base'],
    async resolve(step) {
      const pr = await step(() => deps.github.pr(repo, prNumber));
      const headSha = await step(() => fetchSha(`refs/pull/${prNumber}/head`));
      const baseTip = await step(() => fetchSha(`refs/heads/${pr.baseRefName}`));
      const baseSha = await step(() => git('merge-base', baseTip, headSha));
      return { title: pr.title, baseSha, headSha };
    },
  };
}

// Accepts `7`, `#7`, or a PR URL for this repo.
export function parsePrRef(ref: string | number, slug: string): number {
  const s = String(ref).trim();
  const plain = /^#?(\d+)$/.exec(s);
  if (plain) return Number(plain[1]);
  const url = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\b/.exec(s);
  const [, urlSlug, urlPr] = url ?? [];
  if (urlSlug === undefined || urlPr === undefined)
    throw new BadPrRef(`Not a PR number or URL: ${s}`);
  if (urlSlug.toLowerCase() !== slug.toLowerCase())
    throw new BadPrRef(`PR URL is for ${urlSlug}, not ${slug}`);
  return Number(urlPr);
}

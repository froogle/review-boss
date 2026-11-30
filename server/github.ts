import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { errorMessage } from '../shared/errors';
import type { Db } from './db';
import type { Exec } from './exec';
import { isJsonObject, type JsonObject, parseJson } from './json';

export interface RepoRow {
  id: number;
  path: string;
  owner: string | null;
  name: string | null;
}

export interface PrSummary {
  number: number;
  title: string;
  author: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  isDraft: boolean;
}

// One PR as the review needs it: the summary plus its base branch, head commit, description
// and the issues it closes.
export interface PullRequest extends PrSummary {
  baseRefName: string;
  headSha: string;
  body: string;
  closingIssues: { number: number; url: string }[];
}

export interface Issue {
  title: string;
  body: string;
}

// A review comment as GitHub's REST API returns it (pulls/<n>/comments).
export interface GhReviewComment {
  id: number;
  in_reply_to_id?: number | null;
  path: string;
  line: number | null;
  start_line: number | null;
  side: 'LEFT' | 'RIGHT';
  original_line: number;
  user: { login: string } | null;
  body: string;
  created_at: string;
  html_url: string;
}

// A review to post at `commitSha`. Each inline comment is a thread on head-side lines
// startLine..line (startLine === line for one line).
export interface ReviewThreadInput {
  path: string;
  startLine: number;
  line: number;
  body: string;
}
export interface ReviewPayload {
  commitSha: string;
  event: string;
  body: string;
  threads: ReviewThreadInput[];
}

// A posted review. Ids are GitHub's fullDatabaseId (the REST id): a 64-bit number that GraphQL
// sends as text, kept as text. `comments`: each thread's comment, in the payload's order.
export interface PostedReviewIds {
  id: string;
  url: string;
  comments: { id: string }[];
}

export class GhPostError extends Error {}

// Everything review-boss asks of GitHub, for one repo row at a time. The repo's owner/name
// ("slug") is resolved once and cached on the row. `ghGitHub` is the adapter over the `gh` CLI;
// tests use the in-memory FakeGitHub (testing/fakeGitHub.ts).
export interface GitHub {
  slug(repo: RepoRow): Promise<string>;
  openPrs(repo: RepoRow, filters?: PrFilters): Promise<PrSummary[]>;
  pr(repo: RepoRow, number: number): Promise<PullRequest>;
  issue(repo: RepoRow, url: string): Promise<Issue>;
  reviewComments(repo: RepoRow, number: number): Promise<GhReviewComment[]>;
  // The login of the user gh acts as (whose reviews these are). A PR's author is PullRequest.author.
  viewer(repo: RepoRow): Promise<string>;
  // Posts one pending review, adds its threads, then submits it (ADR 0003). Throws GhPostError
  // with GitHub's error message (else gh's) when any step fails; a review it created is deleted.
  postReview(repo: RepoRow, number: number, review: ReviewPayload): Promise<PostedReviewIds>;
}

export function findRepo(db: Db, path: string): RepoRow | undefined {
  return db
    .prepare<[string], RepoRow>('SELECT id, path, owner, name FROM repos WHERE path = ?')
    .get(path);
}

const hasSlug = (repo: RepoRow) =>
  repo.owner !== null && repo.owner !== '' && repo.name !== null && repo.name !== '';

// Resolves each repo's owner/name once and caches it on the row and in the db (sessions show
// their PR's URL from it), whichever adapter is behind.
export function withSlugCache(db: Db, inner: GitHub): GitHub {
  const slug = async (repo: RepoRow) => {
    if (!hasSlug(repo)) {
      const [owner = null, name = null] = (await inner.slug(repo)).split('/', 2);
      db.prepare('UPDATE repos SET owner = ?, name = ? WHERE id = ?').run(owner, name, repo.id);
      repo.owner = owner;
      repo.name = name;
    }
    return `${repo.owner}/${repo.name}`;
  };
  const resolved =
    <A extends unknown[], R>(op: (repo: RepoRow, ...args: A) => Promise<R>) =>
    async (repo: RepoRow, ...args: A) => {
      await slug(repo);
      return op(repo, ...args);
    };
  return {
    slug,
    openPrs: resolved(inner.openPrs.bind(inner)),
    pr: resolved(inner.pr.bind(inner)),
    issue: resolved(inner.issue.bind(inner)),
    reviewComments: resolved(inner.reviewComments.bind(inner)),
    viewer: inner.viewer.bind(inner),
    postReview: resolved(inner.postReview.bind(inner)),
  };
}

const PR_FIELDS = 'number,title,author,additions,deletions,changedFiles,isDraft';

// gh's JSON output is checked field by field: a missing or mistyped field is an error.
function ghObject(value: unknown): JsonObject {
  if (!isJsonObject(value)) throw new TypeError('Unexpected output from gh: expected an object');
  return value;
}
// The object at o.k1.k2…
function ghPath(o: JsonObject, ...keys: string[]): JsonObject {
  return keys.reduce((value, key) => ghObject(value[key]), o);
}
function ghArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Unexpected output from gh: expected an array');
  return value;
}
function ghString(o: JsonObject, key: string): string {
  const value = o[key];
  if (typeof value !== 'string')
    throw new TypeError(`Unexpected output from gh: ${key} is not text`);
  return value;
}
function ghNumber(o: JsonObject, key: string): number {
  const value = o[key];
  if (typeof value !== 'number')
    throw new TypeError(`Unexpected output from gh: ${key} is not a number`);
  return value;
}
// A PR's or issue's body: absent or null reads as ''.
const ghBody = (o: JsonObject) => {
  const value = o['body'];
  return typeof value === 'string' ? value : '';
};

const toSummary = (value: unknown): PrSummary => {
  const p = ghObject(value);
  const isDraft = p['isDraft'];
  if (typeof isDraft !== 'boolean')
    throw new TypeError('Unexpected output from gh: isDraft is not true or false');
  return {
    number: ghNumber(p, 'number'),
    title: ghString(p, 'title'),
    author: ghString(ghObject(p['author']), 'login'),
    additions: ghNumber(p, 'additions'),
    deletions: ghNumber(p, 'deletions'),
    changedFiles: ghNumber(p, 'changedFiles'),
    isDraft,
  };
};

const toPullRequest = (value: unknown): PullRequest => {
  const p = ghObject(value);
  const closing = p['closingIssuesReferences'] ?? [];
  return {
    ...toSummary(p),
    baseRefName: ghString(p, 'baseRefName'),
    headSha: ghString(p, 'headRefOid'),
    body: ghBody(p),
    closingIssues: ghArray(closing).map((issueValue) => {
      const issue = ghObject(issueValue);
      return { number: ghNumber(issue, 'number'), url: ghString(issue, 'url') };
    }),
  };
};

// A number field GitHub's REST API may send as null.
function ghNullableNumber(o: JsonObject, key: string): number | null {
  return o[key] === null ? null : ghNumber(o, key);
}

const toReviewComment = (value: unknown): GhReviewComment => {
  const c = ghObject(value);
  const side = c['side'];
  if (side !== 'LEFT' && side !== 'RIGHT')
    throw new TypeError('Unexpected output from gh: side is not LEFT or RIGHT');
  const user = c['user'];
  return {
    id: ghNumber(c, 'id'),
    ...('in_reply_to_id' in c && { in_reply_to_id: ghNullableNumber(c, 'in_reply_to_id') }),
    path: ghString(c, 'path'),
    line: ghNullableNumber(c, 'line'),
    start_line: ghNullableNumber(c, 'start_line'),
    side,
    original_line: ghNumber(c, 'original_line'),
    user: user === null ? null : { login: ghString(ghObject(user), 'login') },
    body: ghString(c, 'body'),
    created_at: ghString(c, 'created_at'),
    html_url: ghString(c, 'html_url'),
  };
};

// Filters for the open-PR list (#37). The route validates them; `q` is the only free text.
export interface PrFilters {
  mine?: boolean | undefined;
  requested?: boolean | undefined;
  assigned?: boolean | undefined;
  draft?: 'draft' | 'ready' | undefined;
  reviewed?: 'yes' | 'no' | undefined;
  q?: string | undefined;
}

// User text only ever becomes a quoted term inside the single `--search=<query>` argument:
// quotes, backslashes and control characters are dropped so it can't close the quote and add
// qualifiers. A lone word (a login, a branch) also matches the author and head branch.
function textQuery(q: string): string | null {
  const text = q
    .replaceAll(/["\\\p{Cc}]/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  if (/^#?\d+$/.test(text)) return `"${text.replace('#', '')}"`;
  if (/^[A-Za-z0-9][\w./-]*$/.test(text)) return `("${text}" OR author:${text} OR head:${text})`;
  return `"${text}"`;
}

function filterArgs(f: PrFilters): string[] {
  const args: string[] = [];
  if (f.mine) args.push('--author', '@me');
  if (f.assigned) args.push('--assignee', '@me');
  if (f.draft === 'draft') args.push('--draft');
  const search = searchTerms(f);
  // One `--flag=value` argument, so gh can never read the value as a flag of its own.
  if (search.length > 0) args.push(`--search=${search.join(' ')}`);
  return args;
}

// The filters gh has no flag for, as search qualifiers, then the user's text.
function searchTerms(f: PrFilters): string[] {
  const search: string[] = [];
  if (f.draft === 'ready') search.push('draft:false');
  if (f.requested) search.push('review-requested:@me'); // directly or via a team
  if (f.reviewed === 'yes') search.push('reviewed-by:@me');
  else if (f.reviewed === 'no') search.push('-reviewed-by:@me');
  const text = f.q === undefined ? null : textQuery(f.q);
  if (text !== null) search.push(text);
  return search;
}

// GitHub's error response, which `gh api` prints to stdout when a request fails: its message,
// then each of errors[] (text, or an object's message). null when stdout holds no such body.
function githubErrorDetail(e: unknown): string | null {
  if (!(e instanceof Error && 'stdout' in e && typeof e.stdout === 'string')) return null;
  let body: unknown;
  try {
    body = parseJson(e.stdout);
  } catch {
    return null; // not GitHub's JSON: gh's stderr says what went wrong
  }
  if (!isJsonObject(body)) return null;
  const errors = (Array.isArray(body['errors']) ? body['errors'] : []).map((x: unknown) => {
    if (typeof x === 'string') return x;
    return isJsonObject(x) && typeof x['message'] === 'string' ? x['message'] : JSON.stringify(x);
  });
  const message = body['message'];
  // A GraphQL error body has only errors[]; a REST one has a message and maybe errors[].
  if (typeof message !== 'string') return errors.length === 0 ? null : errors.join('; ');
  return errors.length === 0 ? message : `${message}: ${errors.join('; ')}`;
}

// What a failed gh call says: GitHub's error from stdout, else gh's stderr, else the error.
function ghErrorText(e: unknown): string {
  const detail = githubErrorDetail(e);
  if (detail !== null) return detail;
  const stderr =
    e instanceof Error && 'stderr' in e && typeof e.stderr === 'string' ? e.stderr.trim() : '';
  return stderr === '' ? errorMessage(e) : stderr;
}

// One GraphQL request; resolves to its `data`.
type GraphQl = (query: string, variables: JsonObject) => Promise<JsonObject>;

const PULL_REQUEST_ID = `query PullRequestId($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;
const CREATE_REVIEW = `mutation CreateReview($input: AddPullRequestReviewInput!) {
  addPullRequestReview(input: $input) { pullRequestReview { id } }
}`;
const ADD_THREAD = `mutation AddThread($input: AddPullRequestReviewThreadInput!) {
  addPullRequestReviewThread(input: $input) { thread { comments(first: 1) { nodes { fullDatabaseId } } } }
}`;
const SUBMIT_REVIEW = `mutation SubmitReview($input: SubmitPullRequestReviewInput!) {
  submitPullRequestReview(input: $input) { pullRequestReview { fullDatabaseId url } }
}`;
const DELETE_REVIEW = `mutation DeleteReview($input: DeletePullRequestReviewInput!) {
  deletePullRequestReview(input: $input) { clientMutationId }
}`;

const threadInput = (pullRequestReviewId: string, t: ReviewThreadInput) => ({
  pullRequestReviewId,
  path: t.path,
  line: t.line,
  side: 'RIGHT',
  ...(t.startLine !== t.line && { startLine: t.startLine, startSide: 'RIGHT' }),
  body: t.body,
});

// Posting as a pending review (ADR 0003): create it with no event (so it stays pending), add each
// thread in order, then submit it with the event and body. Only a review this call created is
// ever deleted: if the user already has a pending review on the PR, the create fails and theirs
// stays as it is.
async function postPendingReview(
  graphql: GraphQl,
  slug: string,
  number: number,
  review: ReviewPayload,
): Promise<PostedReviewIds> {
  const [owner, name] = slug.split('/', 2);
  let created: JsonObject;
  try {
    const found = await graphql(PULL_REQUEST_ID, { owner, name, number });
    const pullRequestId = ghString(ghPath(found, 'repository', 'pullRequest'), 'id');
    created = await graphql(CREATE_REVIEW, {
      input: { pullRequestId, commitOID: review.commitSha },
    });
  } catch (e) {
    throw new GhPostError(ghErrorText(e));
  }
  let reviewId: string;
  try {
    reviewId = ghString(ghPath(created, 'addPullRequestReview', 'pullRequestReview'), 'id');
  } catch (e) {
    throw new GhPostError(`${errorMessage(e)} (a pending review may have been left on GitHub)`);
  }
  try {
    const comments: { id: string }[] = [];
    for (const thread of review.threads) {
      // One at a time: the ids come back in order, and the first failure stops the post.
      const added = await graphql(ADD_THREAD, { input: threadInput(reviewId, thread) });
      const nodes = ghPath(added, 'addPullRequestReviewThread', 'thread', 'comments')['nodes'];
      const first = ghObject(ghArray(nodes)[0]);
      comments.push({ id: ghString(first, 'fullDatabaseId') });
    }
    const submitted = await graphql(SUBMIT_REVIEW, {
      input: { pullRequestReviewId: reviewId, event: review.event, body: review.body },
    });
    const posted = ghPath(submitted, 'submitPullRequestReview', 'pullRequestReview');
    return { id: ghString(posted, 'fullDatabaseId'), url: ghString(posted, 'url'), comments };
  } catch (e) {
    const message = ghErrorText(e);
    try {
      await graphql(DELETE_REVIEW, { input: { pullRequestReviewId: reviewId } });
    } catch (deleteError) {
      throw new GhPostError(
        `${message} (the review could not be removed and may still be on GitHub, pending or submitted: ${ghErrorText(deleteError)})`,
      );
    }
    throw new GhPostError(message);
  }
}

// The `gh` CLI adapter (spec §2: all GitHub access goes through gh). Runs in the repo's checkout.
// Uses the row's owner/name when known (withSlugCache fills them in), else asks gh.
export function ghGitHub(exec: Exec, tmpDir: string): GitHub {
  const gh = async (repo: RepoRow, args: string[]): Promise<unknown> =>
    parseJson((await exec('gh', args, { cwd: repo.path })).stdout);
  const slug = async (repo: RepoRow) => {
    if (hasSlug(repo)) return `${repo.owner}/${repo.name}`;
    const r = ghObject(await gh(repo, ['repo', 'view', '--json', 'owner,name']));
    return `${ghString(ghObject(r['owner']), 'login')}/${ghString(r, 'name')}`;
  };
  return {
    slug,
    async openPrs(repo, filters = {}) {
      const prs = await gh(repo, [
        'pr',
        'list',
        '--repo',
        await slug(repo),
        '--state',
        'open',
        ...filterArgs(filters),
        '--json',
        PR_FIELDS,
      ]);
      return ghArray(prs).map(toSummary);
    },
    async pr(repo, number) {
      const output = await gh(repo, [
        'pr',
        'view',
        String(number),
        '--repo',
        await slug(repo),
        '--json',
        `${PR_FIELDS},baseRefName,headRefOid,body,closingIssuesReferences`,
      ]);
      return toPullRequest(output);
    },
    async issue(repo, url) {
      const i = ghObject(await gh(repo, ['issue', 'view', url, '--json', 'title,body']));
      return { title: ghString(i, 'title'), body: ghBody(i) };
    },
    async reviewComments(repo, number) {
      const pages = await gh(repo, [
        'api',
        '--paginate',
        '--slurp',
        `repos/${await slug(repo)}/pulls/${number}/comments`,
      ]);
      return ghArray(pages).flatMap((page) => ghArray(page).map(toReviewComment));
    },
    async viewer(repo) {
      return ghString(ghObject(await gh(repo, ['api', 'user'])), 'login');
    },
    async postReview(repo, number, review) {
      // Each request goes in a file, so user text (bodies, paths) never passes through gh's
      // flag parsing (`-F` reads `@x` as a file) or the command line.
      const graphql: GraphQl = async (query, variables) => {
        await mkdir(tmpDir, { recursive: true });
        const input = join(tmpDir, `graphql-${randomUUID()}.json`);
        await writeFile(input, JSON.stringify({ query, variables }));
        try {
          return ghPath(ghObject(await gh(repo, ['api', 'graphql', '--input', input])), 'data');
        } finally {
          await rm(input, { force: true });
        }
      };
      return postPendingReview(graphql, await slug(repo), number, review);
    },
  };
}

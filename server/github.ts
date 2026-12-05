import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { errorMessage } from '../shared/errors';
import { RELEASE_VERSION } from '../shared/version';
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

// A review thread as GitHub's GraphQL API returns it (#23). Ids are text: the thread's node id,
// and each comment's fullDatabaseId (the REST id, 64-bit), which never passes through a JS number.
export interface GhReviewThread {
  nodeId: string; // PRRT_…: what a reply is added to
  resolved: boolean;
  outdated: boolean; // GitHub no longer maps it to the diff
  fileLevel: boolean; // a comment on the whole file: no line at all
  path: string;
  line: number | null; // null when outdated or file-level
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  side: 'LEFT' | 'RIGHT';
  comments: GhThreadComment[]; // published ones only, oldest first
}
export interface GhThreadComment {
  id: string;
  author: string | null; // null: a deleted user
  body: string;
  createdAt: string; // when it was published
  url: string;
}

// A review to post at `commitSha`. Each inline comment is a thread on head-side lines
// startLine..line (startLine === line for one line).
export interface ReviewThreadInput {
  path: string;
  startLine: number;
  line: number;
  body: string;
}
// A reply in an existing thread (a follow-up, #24), by the thread's node id (PRRT_…).
export interface ReviewReplyInput {
  threadNodeId: string;
  body: string;
}
export interface ReviewPayload {
  commitSha: string;
  event: string;
  body: string;
  threads: ReviewThreadInput[];
  replies: ReviewReplyInput[];
}

// A posted review. Ids are GitHub's fullDatabaseId (the REST id): a 64-bit number that GraphQL
// sends as text, kept as text. `comments`: each thread's comment, and `replies`: each reply, in
// the payload's order.
export interface PostedReviewIds {
  id: string;
  url: string;
  comments: { id: string }[];
  replies: { id: string }[];
}

export class GhPostError extends Error {}
// gh ran (or was cut off) but its answer can't be read: GitHub may have posted the reply.
export class ReplyUnconfirmed extends Error {}

// A reply posted in a review thread outside any review (ADR 0005): GitHub's fullDatabaseId as text,
// and whether GitHub put it into the viewer's own pending review instead of publishing it.
export interface PostedReply {
  id: string;
  url: string;
  pending: boolean;
}

// A published, non-prerelease GitHub Release of review-boss. `version` is bare ("0.2.0").
export interface Release {
  version: string;
  url: string; // its release page
}

// Everything review-boss asks of GitHub, for one repo row at a time. The repo's owner/name
// ("slug") is resolved once and cached on the row. `ghGitHub` is the adapter over the `gh` CLI;
// tests use the in-memory FakeGitHub (testing/fakeGitHub.ts).
export interface GitHub {
  slug(repo: RepoRow): Promise<string>;
  openPrs(repo: RepoRow, filters?: PrFilters): Promise<PrSummary[]>;
  pr(repo: RepoRow, number: number): Promise<PullRequest>;
  issue(repo: RepoRow, url: string): Promise<Issue>;
  // Every review thread on the PR, with all of its comments.
  reviewThreads(repo: RepoRow, number: number): Promise<GhReviewThread[]>;
  // The login of the user gh acts as (whose reviews these are). A PR's author is PullRequest.author.
  viewer(repo: RepoRow): Promise<string>;
  // Posts one pending review, adds its threads and replies, then submits it (ADR 0003). Throws GhPostError
  // with GitHub's error message (else gh's) when any step fails; a review it created is deleted.
  postReview(repo: RepoRow, number: number, review: ReviewPayload): Promise<PostedReviewIds>;
  // review-boss's own latest release (not a repo row's), or null when there is none.
  latestRelease(): Promise<Release | null>;
  replyToThread(repo: RepoRow, threadNodeId: string, body: string): Promise<PostedReply>;
  // Resolves the thread outside any review (ADR 0005). Throws GhPostError with GitHub's error
  // message (else gh's), or when GitHub's answer doesn't show the thread resolved.
  resolveThread(repo: RepoRow, threadNodeId: string): Promise<void>;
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
    reviewThreads: resolved(inner.reviewThreads.bind(inner)),
    viewer: inner.viewer.bind(inner),
    postReview: resolved(inner.postReview.bind(inner)),
    latestRelease: inner.latestRelease.bind(inner),
    replyToThread: inner.replyToThread.bind(inner),
    resolveThread: inner.resolveThread.bind(inner),
  };
}

const LATEST_RELEASE = 'repos/froogle/review-boss/releases/latest';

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

const COMMENT_FIELDS =
  'pageInfo { hasNextPage endCursor } nodes { fullDatabaseId author { login } body createdAt publishedAt state url }';
const REVIEW_THREADS = `query ReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 50, after: $after) { pageInfo { hasNextPage endCursor }
      nodes { id isResolved isOutdated subjectType path line startLine originalLine originalStartLine diffSide
        comments(first: 100) { ${COMMENT_FIELDS} } } } } }
}`;
const THREAD_COMMENTS = `query ThreadComments($id: ID!, $after: String) {
  node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $after) { ${COMMENT_FIELDS} } } }
}`;

// A connection's nodes, and the cursor of its next page (null on the last: GitHub sends no cursor
// on an empty page).
function ghPage(connection: JsonObject): { nodes: unknown[]; next: string | null } {
  const info = ghObject(connection['pageInfo']);
  return {
    nodes: ghArray(connection['nodes']),
    next: info['hasNextPage'] === true ? ghString(info, 'endCursor') : null,
  };
}

function ghNullableNumber(o: JsonObject, key: string): number | null {
  return o[key] === null ? null : ghNumber(o, key);
}

function ghBoolean(o: JsonObject, key: string): boolean {
  const value = o[key];
  if (typeof value !== 'boolean')
    throw new TypeError(`Unexpected output from gh: ${key} is not true or false`);
  return value;
}

// One comment, or null while it is pending: in the viewer's own unsubmitted review, so not on
// the PR for anyone else. A comment added to a pending review and submitted later counts from when
// it was published (createdAt is when it was added).
const toThreadComment = (value: unknown): GhThreadComment | null => {
  const c = ghObject(value);
  if (ghString(c, 'state') === 'PENDING') return null;
  const author = c['author'];
  const published = c['publishedAt'];
  return {
    id: ghString(c, 'fullDatabaseId'),
    author: author === null ? null : ghString(ghObject(author), 'login'),
    body: ghString(c, 'body'),
    createdAt: typeof published === 'string' ? published : ghString(c, 'createdAt'),
    url: ghString(c, 'url'),
  };
};

// Ids are 64-bit integers as text: compare them as numbers without a JS number.
const byId = (a: string, b: string): number =>
  a.length === b.length ? a.localeCompare(b) : a.length - b.length;
// Oldest first: by publish time (ISO 8601, so text order), then by id.
const byTime = (a: GhThreadComment, b: GhThreadComment): number =>
  a.createdAt === b.createdAt ? byId(a.id, b.id) : a.createdAt.localeCompare(b.createdAt);

function publishedComments(nodes: unknown[]): GhThreadComment[] {
  return nodes.map(toThreadComment).filter((c) => c !== null);
}

// One thread; its comments past the first page are read with `more`.
async function toReviewThread(
  value: unknown,
  more: (nodeId: string, after: string) => Promise<JsonObject>,
): Promise<GhReviewThread> {
  const t = ghObject(value);
  const side = t['diffSide'];
  if (side !== 'LEFT' && side !== 'RIGHT')
    throw new TypeError('Unexpected output from gh: diffSide is not LEFT or RIGHT');
  const nodeId = ghString(t, 'id');
  let page = ghPage(ghObject(t['comments']));
  const comments = publishedComments(page.nodes);
  while (page.next !== null) {
    page = ghPage(await more(nodeId, page.next));
    comments.push(...publishedComments(page.nodes));
  }
  return {
    nodeId,
    resolved: ghBoolean(t, 'isResolved'),
    outdated: ghBoolean(t, 'isOutdated'),
    fileLevel: ghString(t, 'subjectType') === 'FILE',
    path: ghString(t, 'path'),
    line: ghNullableNumber(t, 'line'),
    startLine: ghNullableNumber(t, 'startLine'),
    originalLine: ghNullableNumber(t, 'originalLine'),
    originalStartLine: ghNullableNumber(t, 'originalStartLine'),
    side,
    comments: comments.toSorted(byTime),
  };
}

// Every review thread of a PR, page by page (gh's --paginate follows only one cursor), and every
// page of each thread's comments: pushback depends on a thread's newest comment.
async function readReviewThreads(
  graphql: GraphQl,
  slug: string,
  number: number,
): Promise<GhReviewThread[]> {
  const [owner, name] = slug.split('/', 2);
  const more = async (id: string, after: string) =>
    ghObject(ghPath(await graphql(THREAD_COMMENTS, { id, after }), 'node')['comments']);
  const threads: GhReviewThread[] = [];
  let after: string | null = null;
  do {
    const data = await graphql(REVIEW_THREADS, { owner, name, number, after });
    const page = ghPage(ghPath(data, 'repository', 'pullRequest', 'reviewThreads'));
    for (const node of page.nodes) {
      const thread = await toReviewThread(node, more);
      if (thread.comments.length > 0) threads.push(thread); // all pending: not on the PR yet
    }
    after = page.next;
  } while (after !== null);
  return threads;
}

const PULL_REQUEST_ID = `query PullRequestId($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;
const CREATE_REVIEW = `mutation CreateReview($input: AddPullRequestReviewInput!) {
  addPullRequestReview(input: $input) { pullRequestReview { id } }
}`;
const ADD_THREAD = `mutation AddThread($input: AddPullRequestReviewThreadInput!) {
  addPullRequestReviewThread(input: $input) { thread { comments(first: 1) { nodes { fullDatabaseId } } } }
}`;
const ADD_REPLY = `mutation AddReply($input: AddPullRequestReviewThreadReplyInput!) {
  addPullRequestReviewThreadReply(input: $input) { comment { fullDatabaseId } }
}`;
// A reply with no pullRequestReviewId: GitHub publishes it at once (ADR 0005), unless the viewer
// has a pending review on the PR, which it then joins.
const REPLY_TO_THREAD = `mutation ReplyToThread($input: AddPullRequestReviewThreadReplyInput!) {
  addPullRequestReviewThreadReply(input: $input) { comment { fullDatabaseId url state } }
}`;
const RESOLVE_THREAD = `mutation ResolveThread($input: ResolveReviewThreadInput!) {
  resolveReviewThread(input: $input) { thread { isResolved } }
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
// thread in order, then each reply in its existing thread (a reply publishes with the review),
// then submit it with the event and body. Threads are never resolved. Only a review this call created is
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
    const replies: { id: string }[] = [];
    for (const { threadNodeId, body } of review.replies) {
      const added = await graphql(ADD_REPLY, {
        input: { pullRequestReviewId: reviewId, pullRequestReviewThreadId: threadNodeId, body },
      });
      const comment = ghPath(added, 'addPullRequestReviewThreadReply', 'comment');
      replies.push({ id: ghString(comment, 'fullDatabaseId') });
    }
    const submitted = await graphql(SUBMIT_REVIEW, {
      input: { pullRequestReviewId: reviewId, event: review.event, body: review.body },
    });
    const posted = ghPath(submitted, 'submitPullRequestReview', 'pullRequestReview');
    return {
      id: ghString(posted, 'fullDatabaseId'),
      url: ghString(posted, 'url'),
      comments,
      replies,
    };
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
  // Each request goes in a file, so user text (bodies, paths) never passes through gh's flag
  // parsing (`-F` reads `@x` as a file) or the command line.
  const graphql =
    (repo: RepoRow): GraphQl =>
    async (query, variables) => {
      await mkdir(tmpDir, { recursive: true });
      const input = join(tmpDir, `graphql-${randomUUID()}.json`);
      await writeFile(input, JSON.stringify({ query, variables }));
      try {
        return ghPath(ghObject(await gh(repo, ['api', 'graphql', '--input', input])), 'data');
      } finally {
        await rm(input, { force: true });
      }
    };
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
    async reviewThreads(repo, number) {
      try {
        return await readReviewThreads(graphql(repo), await slug(repo), number);
      } catch (e) {
        if (e instanceof TypeError) throw e;
        throw new Error(ghErrorText(e), { cause: e });
      }
    },
    async viewer(repo) {
      return ghString(ghObject(await gh(repo, ['api', 'user'])), 'login');
    },
    async postReview(repo, number, review) {
      return postPendingReview(graphql(repo), await slug(repo), number, review);
    },
    // Always github.com (a user's GH_HOST mustn't redirect it). GitHub's "latest" is the newest
    // published non-prerelease release; the URL is built from the checked tag, not taken from gh.
    async latestRelease() {
      let stdout: string;
      try {
        ({ stdout } = await exec('gh', ['api', '--hostname', 'github.com', LATEST_RELEASE], {
          timeoutMs: 30_000,
        }));
      } catch (e) {
        // gh exits 1 with "gh: Not Found (HTTP 404)" when there is no release yet.
        if (e instanceof Error && 'stderr' in e && String(e.stderr).includes('(HTTP 404)'))
          return null;
        throw e;
      }
      const tag = ghString(ghObject(parseJson(stdout)), 'tag_name');
      const version = tag.slice(1);
      if (!tag.startsWith('v') || !RELEASE_VERSION.test(version))
        throw new TypeError(`Unexpected output from gh: ${tag} is not a release tag`);
      return { version, url: `https://github.com/froogle/review-boss/releases/tag/${tag}` };
    },
    // A failed gh run (it carries its output) is GitHub's or gh's refusal. Anything else (output
    // that can't be read, a timeout) leaves the reply unconfirmed: GitHub may have posted it.
    // `state` is PENDING or SUBMITTED; any other text counts as published, a missing one as unread.
    async replyToThread(repo, threadNodeId, body) {
      try {
        const added = await graphql(repo)(REPLY_TO_THREAD, {
          input: { pullRequestReviewThreadId: threadNodeId, body },
        });
        const comment = ghPath(added, 'addPullRequestReviewThreadReply', 'comment');
        return {
          id: ghString(comment, 'fullDatabaseId'),
          url: ghString(comment, 'url'),
          pending: ghString(comment, 'state') === 'PENDING',
        };
      } catch (e) {
        if (e instanceof Error && ('stdout' in e || 'stderr' in e))
          throw new GhPostError(ghErrorText(e), { cause: e });
        throw new ReplyUnconfirmed(errorMessage(e), { cause: e });
      }
    },
    // Resolving again is harmless, so every failure is a refusal the user can retry: gh's, or an
    // answer that doesn't show the thread resolved.
    async resolveThread(repo, threadNodeId) {
      let resolved: boolean;
      try {
        const data = await graphql(repo)(RESOLVE_THREAD, { input: { threadId: threadNodeId } });
        resolved = ghBoolean(ghPath(data, 'resolveReviewThread', 'thread'), 'isResolved');
      } catch (e) {
        throw new GhPostError(ghErrorText(e), { cause: e });
      }
      if (!resolved) throw new GhPostError('GitHub did not confirm the thread was resolved');
    },
  };
}

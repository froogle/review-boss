import type { Db } from './db';
import { type Draft, listDrafts, markPosted } from './drafts';
import type { Exec } from './exec';
import { findRepo, type GitHub } from './github';
import type { Session } from './session';

// Posting the review (spec §10.2–10.3): a preview built from the accepted drafts, which
// the user edits, then exactly one GitHub review.

export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
export const REVIEW_EVENTS: ReviewEvent[] = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'];

// An inline comment on head-side lines line..endLine. `draftIds`: the drafts it covers (one, or
// several that consolidation merged), so that posting can mark them posted (#20).
export interface PreviewComment {
  path: string;
  line: number;
  endLine: number;
  body: string;
  draftIds: number[];
}

export interface ReviewPreview {
  comments: PreviewComment[];
  body: string;
  summaryDraftIds: number[]; // the drafts under "Comments outside the diff" in `body`
  ownPr: boolean; // the viewer wrote the PR, so GitHub won't take an approve
}

// The drafts a post names aren't all still accepted (discarded, deleted or already posted since
// the preview was built): nothing is posted.
export class DraftsChanged extends Error {}

export interface PostedReview {
  id: number;
  sessionId: number;
  githubReviewId: string; // GitHub's 64-bit review id, as text
  event: ReviewEvent;
  url: string;
  postedAt: string;
}

export interface PreviewContext {
  slug: string; // owner/name
  headSha: string;
  ownPr: boolean;
  // Head-side contents of a file, or null when it can't be read.
  readFile: (path: string) => Promise<string | null>;
}

const range = (line: number, endLine: number) =>
  endLine === line ? String(line) : `${line}-${endLine}`;

export function fenced(code: string, info = ''): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${info}\n${code}\n${fence}`;
}

// One comment to render: where it goes, its text, an optional replacement for its lines, and the
// drafts it came from.
export interface PreviewItem {
  draftIds: number[];
  file: string;
  line: number;
  endLine: number;
  onDiff: boolean;
  body: string;
  suggestion: string | null;
}

export const draftItem = (d: Draft): PreviewItem => ({
  draftIds: [d.id],
  file: d.file,
  line: d.line,
  endLine: d.endLine,
  onDiff: d.onDiff,
  body: d.body,
  suggestion: d.suggestedFix,
});

// The unconsolidated preview: accepted drafts as they are. Used when there is nothing to
// consolidate, and as the fallback when consolidation (consolidation.ts) fails.
export async function buildPreviewFromDrafts(
  drafts: Draft[],
  ctx: PreviewContext,
): Promise<ReviewPreview> {
  return renderPreview(drafts.filter((d) => d.state === 'accepted').map(draftItem), '', ctx);
}

// On-diff items become inline comments (a suggestion as a ```suggestion block); off-diff
// items go into the summary, after `summary`, as a path:line link plus code excerpt (§9).
export async function renderPreview(
  items: PreviewItem[],
  summary: string,
  ctx: PreviewContext,
): Promise<ReviewPreview> {
  const comments = items
    .filter((d) => d.onDiff)
    .map((d) => ({
      path: d.file,
      line: d.line,
      endLine: d.endLine,
      body: d.suggestion === null ? d.body : `${d.body}\n\n${fenced(d.suggestion, 'suggestion')}`,
      draftIds: d.draftIds,
    }));

  const offDiff: string[] = [];
  for (const d of items) {
    if (d.onDiff) continue;
    const where = range(d.line, d.endLine);
    const anchor = d.endLine === d.line ? `L${d.line}` : `L${d.line}-L${d.endLine}`;
    const entry = [
      `[\`${d.file}:${where}\`](https://github.com/${ctx.slug}/blob/${ctx.headSha}/${d.file}#${anchor})`,
    ];
    const content = await ctx.readFile(d.file);
    if (content !== null) {
      const excerpt = content
        .split('\n')
        .slice(d.line - 1, d.endLine)
        .join('\n');
      if (excerpt) entry.push(fenced(excerpt));
    }
    entry.push(d.body);
    if (d.suggestion !== null) entry.push('', 'Suggested fix:', fenced(d.suggestion));
    offDiff.push(entry.join('\n'));
  }
  const offDiffSection =
    offDiff.length > 0 ? ['**Comments outside the diff**', ...offDiff].join('\n\n') : '';
  return {
    comments,
    body: [summary, offDiffSection].filter(Boolean).join('\n\n'),
    summaryDraftIds: items.filter((d) => !d.onDiff).flatMap((d) => d.draftIds),
    ownPr: ctx.ownPr,
  };
}

export interface PostingDeps {
  db: Db;
  exec: Exec;
  github: GitHub;
  now: () => Date;
}

// Git runs in the main repo, which holds the fetched objects (same as diffs).
export async function previewContext(deps: PostingDeps, session: Session): Promise<PreviewContext> {
  const repo = findRepo(deps.db, session.repo);
  if (!repo) throw new Error(`${session.repo} is not a known repo`);
  return {
    slug: await deps.github.slug(repo),
    headSha: session.headSha,
    ownPr: await isOwnPr(deps, session),
    readFile: (path) =>
      deps.exec('git', ['show', `${session.headSha}:${path}`], { cwd: session.repo }).then(
        (r) => r.stdout,
        () => null,
      ),
  };
}

// Whether the session's PR was written by the user `gh` acts as. If either lookup fails the
// answer is no: approving is then left to GitHub, whose error explains any refusal (#14).
export async function isOwnPr(deps: PostingDeps, session: Session): Promise<boolean> {
  const repo = findRepo(deps.db, session.repo);
  if (!repo) throw new Error(`${session.repo} is not a known repo`);
  try {
    const [pr, viewer] = await Promise.all([
      deps.github.pr(repo, session.prNumber),
      deps.github.viewer(repo),
    ]);
    return pr.author.toLowerCase() === viewer.toLowerCase(); // logins ignore case
  } catch {
    return false;
  }
}

// Every draft a post names must be one the preview could include: accepted, not stale, not a
// follow-up (#23), and named once.
function checkDraftsUnchanged(db: Db, session: Session, ids: number[]): void {
  const postable = new Set(
    listDrafts(db, session.id)
      .filter((d) => d.state === 'accepted' && !d.stale && d.followUp === null)
      .map((d) => d.id),
  );
  if (new Set(ids).size !== ids.length || ids.some((id) => !postable.has(id)))
    throw new DraftsChanged('The drafts changed since the preview; open it again');
}

// Posts one review as the user's `gh` identity, at the session's head SHA. Its drafts become
// `posted` in the same transaction that records the review; a failed post changes nothing (#20).
export async function postReview(
  deps: PostingDeps,
  session: Session,
  review: {
    event: ReviewEvent;
    body: string;
    comments: PreviewComment[];
    summaryDraftIds: number[];
  },
): Promise<PostedReview> {
  checkDraftsUnchanged(deps.db, session, [
    ...review.comments.flatMap((c) => c.draftIds),
    ...review.summaryDraftIds,
  ]);
  const payload = {
    commitSha: session.headSha,
    event: review.event,
    body: review.body,
    threads: review.comments.map((c) => ({
      path: c.path,
      startLine: c.line,
      line: c.endLine,
      body: c.body,
    })),
  };
  const repo = findRepo(deps.db, session.repo);
  if (!repo) throw new Error(`${session.repo} is not a known repo`);
  const res = await deps.github.postReview(repo, session.prNumber, payload);
  const postedAt = deps.now().toISOString();
  const { lastInsertRowid } = deps.db.transaction(() => {
    markPosted(deps.db, session.id, [
      ...review.comments.flatMap((c, i) =>
        c.draftIds.map((id) => ({ id, githubCommentId: res.comments[i]?.id ?? null })),
      ),
      ...review.summaryDraftIds.map((id) => ({ id, githubCommentId: null })),
    ]);
    return deps.db
      .prepare(
        `INSERT INTO posted_reviews (session_id, github_review_id, event, url, posted_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(session.id, res.id, review.event, res.url, postedAt);
  })();
  return {
    id: Number(lastInsertRowid),
    sessionId: session.id,
    githubReviewId: res.id,
    event: review.event,
    url: res.url,
    postedAt,
  };
}

export function listPostedReviews(db: Db, sessionId: number): PostedReview[] {
  return db
    .prepare<[number], PostedReview>(
      `SELECT id, session_id AS sessionId, CAST(github_review_id AS TEXT) AS githubReviewId, event, url, posted_at AS postedAt
       FROM posted_reviews WHERE session_id = ? ORDER BY id`,
    )
    .all(sessionId);
}

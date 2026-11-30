import type { Db } from './db';
import type { Draft } from './drafts';
import type { Exec } from './exec';
import { findRepo, type GitHub } from './github';
import type { Session } from './session';

// Posting the review (spec §10.2–10.3): a preview built from the accepted drafts, which
// the user edits, then exactly one GitHub review.

export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
export const REVIEW_EVENTS: ReviewEvent[] = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'];

// An inline comment on head-side lines line..endLine.
export interface PreviewComment {
  path: string;
  line: number;
  endLine: number;
  body: string;
}

export interface ReviewPreview {
  comments: PreviewComment[];
  body: string;
  ownPr: boolean; // the viewer wrote the PR, so GitHub won't take an approve
}

export const OWN_PR_APPROVE = "GitHub doesn't allow approving your own PR";

export interface PostedReview {
  id: number;
  sessionId: number;
  githubReviewId: number;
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

// One comment to render: where it goes, its text, and an optional replacement for its lines.
export interface PreviewItem {
  file: string;
  line: number;
  endLine: number;
  onDiff: boolean;
  body: string;
  suggestion: string | null;
}

export const draftItem = (d: Draft): PreviewItem => ({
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

// Posts one review as the user's `gh` identity, at the session's head SHA.
export async function postReview(
  deps: PostingDeps,
  session: Session,
  review: { event: ReviewEvent; body: string; comments: PreviewComment[] },
): Promise<PostedReview> {
  const payload = {
    commit_id: session.headSha,
    event: review.event,
    body: review.body,
    comments: review.comments.map((c) =>
      c.endLine === c.line
        ? { path: c.path, side: 'RIGHT', line: c.line, body: c.body }
        : {
            path: c.path,
            side: 'RIGHT',
            start_side: 'RIGHT',
            start_line: c.line,
            line: c.endLine,
            body: c.body,
          },
    ),
  };
  const repo = findRepo(deps.db, session.repo);
  if (!repo) throw new Error(`${session.repo} is not a known repo`);
  const res = await deps.github.postReview(repo, session.prNumber, payload);
  const postedAt = deps.now().toISOString();
  const { lastInsertRowid } = deps.db
    .prepare(
      `INSERT INTO posted_reviews (session_id, github_review_id, event, url, posted_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(session.id, res.id, review.event, res.url, postedAt);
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
      `SELECT id, session_id AS sessionId, github_review_id AS githubReviewId, event, url, posted_at AS postedAt
       FROM posted_reviews WHERE session_id = ? ORDER BY id`,
    )
    .all(sessionId);
}

// Shapes returned by the server API: the server's own types, type-only so no server code
// reaches the bundle.
export type { TranscriptEntry } from '../server/agents/runner';
export type { ChangedFile, FileDiff, HeadFile } from '../server/diff';
export type { DraftView as Draft, FollowUpThread } from '../server/drafts';
export type { ExplainAnswer, ExplainSymbol } from '../server/explain';
export type { PrSummary } from '../server/github';
export type { LocalBases } from '../server/localSessions';
export type { ChatTurn } from '../server/nodeChat';
export type {
  PostedReview,
  PreviewComment,
  PreviewFollowUp,
  ReviewEvent,
  ReviewPreview,
} from '../server/posting';
export type { Repo } from '../server/repos';
export type {
  Diagram,
  DiagramEdge,
  DiagramGroup,
  DiagramLayer,
  DiagramNode,
  NodeKind,
} from '../server/review/diagram';
export type { DiffSize } from '../server/review/largePr';
export type { PromptView } from '../server/review/plan';
export type { DiagramLayout, SessionDiagram } from '../server/review/sessionDiagram';
export type {
  AgentRun,
  StoredFinding as Finding,
  SessionEvent,
  StoredEntry,
} from '../server/review/storedRuns';
export type { ReviewThread, ReviewThreadList, ThreadReplyResult } from '../server/reviewThreads';
export type { SessionConfig } from '../server/routes/agents';
export type { RebaseResult, RebaseState, Session, SessionStep } from '../server/session';
export type { UpdateResult, UpdateStatus } from '../server/update';

export interface LineRange {
  line: number;
  endLine: number;
}

// A non-ok response. `data` is the server's error body ({ error, ...extra fields }).
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly data: { error?: string; [key: string]: unknown },
  ) {
    super(data.error ?? `Request failed (${status})`);
  }
}

// Reads a body from our own server as the type its route declares (the server types above). The
// server and this client are built from the same types, so re-validating every response would
// only restate them: this is the one unchecked cast of server data in the UI. Responses and SSE
// payloads (`sessionEvents.tsx`) both go through it. An empty body (a 204) reads as undefined.
/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters, @typescript-eslint/no-unsafe-type-assertion -- return-only generic by design: a typed read of our own server's JSON (see above). */
export function parseApiJson<T>(text: string): T {
  return (text === '' ? undefined : JSON.parse(text)) as T;
}
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters, @typescript-eslint/no-unsafe-type-assertion -- end of parseApiJson */

// Every API call goes through here: a non-ok response throws an ApiError.
async function request(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (!res.ok) {
    // A body that is missing or not JSON reads as {}.
    const text = await res.text().catch(() => '');
    let data: ApiError['data'] = {};
    try {
      data = text === '' ? {} : parseApiJson<ApiError['data']>(text);
    } catch {
      // not JSON: keep {}
    }
    throw new ApiError(res.status, data);
  }
  return res;
}

// A step of a request an agent answers, as its NDJSON reply reports it.
export type AgentStep = 'waiting' | 'queued' | 'working';

// POSTs `body` to a route an agent answers (Explain, node chat) and reads its NDJSON reply:
// `{step}` lines go to `onStep`, up to the reply holding the text `field`, which is returned whole
// (as the server's own type `T`), or `{error}`, which is thrown.
export async function streamReply<T>(
  url: string,
  body: unknown,
  field: keyof T & string,
  { signal, onStep }: { signal: AbortSignal; onStep: (step: AgentStep) => void },
): Promise<T> {
  const res = await request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.body) throw new Error('The server sent no response');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      const msg = parseApiJson<{ step?: AgentStep; error?: string; [key: string]: unknown }>(line);
      buffer = buffer.slice(nl + 1);
      if (msg.error !== undefined) throw new Error(msg.error);
      if (typeof msg[field] === 'string') return parseApiJson<T>(line);
      if (msg.step !== undefined) onStep(msg.step);
    }
    if (done) throw new Error('The server ended the response without an answer');
  }
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  return parseApiJson<T>(await (await request(url, init)).text());
}

const withBody =
  (method: string) =>
  // eslint-disable-next-line unicorn/prefer-options-parameter -- the client's call shape (url, body, init), as fetch takes (url, init)
  <T>(url: string, body?: unknown, init?: RequestInit): Promise<T> =>
    json<T>(url, {
      ...init,
      method,
      ...(body !== undefined && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });

export const getJson = <T>(url: string, init?: RequestInit): Promise<T> => json<T>(url, init);
export const postJson = withBody('POST');
export const putJson = withBody('PUT');
export const patchJson = withBody('PATCH');
export const deleteJson = withBody('DELETE'); // a DELETE whose response body is used
export const del = async (url: string): Promise<void> => {
  await json<unknown>(url, { method: 'DELETE' });
};

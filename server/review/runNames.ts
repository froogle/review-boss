import { createHash } from 'node:crypto';

import type { Session } from '../session';

// The name a backend shows a run under (spec §6.8: the hc terminal `review-<pr>-<reviewer>-<repo>`).
// The short hash of the repo path keeps the same PR number in two repos apart; the whole name
// stays within hc's 32 characters. The Cartographer's base-map phase runs as `base-map`.
// A local session (#32) has no PR number: `local<session id>` stands in for it.
export const runLabel = (s: Pick<Session, 'kind' | 'prNumber' | 'id'>): string =>
  s.kind === 'local' ? `local${s.id}` : String(s.prNumber);
export const runName = (
  session: Pick<Session, 'kind' | 'prNumber' | 'id' | 'repo'>,
  agentKey: string,
): string => {
  const prefix = `review-${runLabel(session)}-${agentKey}`.slice(0, 25);
  return `${prefix}-${createHash('sha1').update(session.repo).digest('hex').slice(0, 6)}`;
};

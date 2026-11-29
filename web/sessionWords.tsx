import { createContext, useContext } from 'react';

import type { Session } from './api';

// UI wording that depends on what is being reviewed: a GitHub PR, or local changes (#32), which
// are exported instead of posted. SessionView provides the kind; shared components read it here.
type SessionWords = Record<
  'published' | 'change' | 'touch' | 'changedFiles' | 'unchanged' | 'newWork' | 'large',
  string
>;

function sessionWords(kind: Session['kind']): SessionWords {
  return kind === 'local'
    ? {
        published: 'exported',
        change: 'these changes',
        touch: 'these changes touch',
        changedFiles: 'the changed files',
        unchanged: 'Not in your changes',
        newWork: 'the refreshed snapshot',
        large: 'Large change',
      }
    : {
        published: 'posted',
        change: 'this PR',
        touch: 'this PR touches',
        changedFiles: 'this PR’s changed files',
        unchanged: 'Unchanged in this PR',
        newWork: 'the new commits',
        large: 'Large PR',
      };
}

const SessionKind = createContext<Session['kind']>('pr');
export const SessionKindProvider = SessionKind.Provider;
export const useSessionWords = (): SessionWords => sessionWords(useContext(SessionKind));

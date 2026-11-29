import type { JSX, RefObject } from 'react';

import { AgentSidebar } from './AgentSidebar';
import type { ChangedFile, Session } from './api';
import type { DraftsApi } from './draftQueue';
import type { Rebase } from './Rebase';
import { type Resize, ResizeHandle } from './resizable';
import { fileTarget, type ReviewFocus } from './reviewFocus';

// The session's left rail: the agents, the changed files, and the credit at its foot; its
// resize handle follows it.
export function SessionRail({
  railRef,
  resize,
  session,
  drafts,
  rebase,
  files,
  filesError,
  focus: { code, open },
}: {
  railRef: RefObject<HTMLElement | null>;
  resize: Resize;
  session: Session;
  drafts: DraftsApi;
  rebase: Rebase;
  files: ChangedFile[] | null;
  filesError: string | null;
  focus: ReviewFocus;
}): JSX.Element {
  return (
    <>
      <nav ref={railRef} className="session-rail" aria-label="Session">
        <AgentSidebar sessionId={session.id} drafts={drafts} session={session} rebase={rebase} />
        <ChangedFiles
          files={files}
          error={filesError}
          selected={code?.nodeId === null ? code.active : null}
          onSelect={(f) => open(fileTarget(f))}
        />
        <p className="credit">
          © 2026, Peter Wright ·{' '}
          <a
            href="https://github.com/froogle/review-boss"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>
        </p>
      </nav>
      <ResizeHandle resize={resize} label="Resize agents and files" className="rail-resize" />
    </>
  );
}

function ChangedFiles({
  files,
  error,
  selected,
  onSelect,
}: {
  files: ChangedFile[] | null;
  error: string | null;
  selected: string | null;
  onSelect: (f: ChangedFile) => void;
}) {
  return (
    <section className="rail-section">
      <h2>Changed files {files && <span className="faint">{files.length}</span>}</h2>
      {error !== null && <p role="alert">Could not load the changed files: {error}</p>}
      {files === null ? (
        <div className="panel" aria-busy="true" aria-label="Loading changed files">
          <div className="skeleton" />
          <div className="skeleton" />
        </div>
      ) : (
        <ul aria-label="Changed files" className="rows file-rows">
          {files.map((f) => (
            <li key={f.path}>
              <button
                onClick={() => onSelect(f)}
                aria-current={f.path === selected || undefined}
                title={f.path}
              >
                <small>{f.status}</small>{' '}
                <span className="truncate">
                  {f.oldPath === null ? f.path : `${f.oldPath} → ${f.path}`}
                </span>{' '}
                {f.binary ? (
                  <small>binary</small>
                ) : (
                  <small>
                    +{f.additions} −{f.deletions}
                  </small>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

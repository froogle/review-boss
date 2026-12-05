import { type JSX, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import {
  type ChangedFile,
  type DiagramNode,
  getJson,
  postJson,
  type ReviewThread,
  type ReviewThreadList,
  type Session,
} from './api';
import { useChatTurns } from './chatTurns';
import { CodePane } from './CodePane';
import { type DraftsApi, useDrafts } from './draftQueue';
import { DraftsPanel } from './DraftsPanel';
import { NewCommitsBanner } from './NewCommitsBanner';
import { RebaseStatus, useRebase } from './Rebase';
import { ResizeHandle } from './resizable';
import {
  type CodeTab,
  type ReviewFocus,
  ReviewFocusProvider,
  useReviewFocusState,
} from './reviewFocus';
import { SessionEventsProvider } from './sessionEvents';
import { SessionHeader } from './SessionHeader';
import { PanelTabs, useSessionPanels } from './sessionPanels';
import { SessionRail } from './SessionRail';
import { SessionKindProvider } from './sessionWords';
import { SystemDiagram } from './SystemDiagram';

// The session screen (spec §4): a full-viewport shell. Header with the PR; left rail with the
// agents and changed files; the diagram fills the middle and splits with a code pane when a
// node or file is opened; the draft queue and posting sit in a right panel that can be hidden.
type SessionViewProps = {
  session: Session;
  onClosed: () => void;
  onSession?: (s: Session) => void; // told about changes made here (rebase)
  settings?: ReactNode; // the Settings gear, shown at the end of the header
};

// The session's SSE stream is opened here, above everything that reads it (the drafts included).
export function SessionView(props: SessionViewProps): JSX.Element {
  return (
    <SessionEventsProvider sessionId={props.session.id}>
      <SessionLayout {...props} />
    </SessionEventsProvider>
  );
}

function SessionLayout({ session: initial, onClosed, onSession, settings }: SessionViewProps) {
  const [session, setSession] = useState(initial);
  const rebase = useRebase(session, (s) => {
    setSession(s);
    onSession?.(s);
  });
  const { files, filesError, threadList, setThreadList } = useChangedFiles(session);
  const threads = threadList?.threads ?? NO_THREADS;
  const drafts = useDrafts(session.id);
  const focus = useReviewFocusState(drafts, files);
  const panels = useSessionPanels(focus.full, focus.full && !!focus.code);

  useReloadOnNewHead(session.headSha, drafts.reload, focus.open);

  async function close() {
    await postJson<Session>(`/api/sessions/${session.id}/close`);
    onClosed();
  }

  const { showRail, showDrafts } = panels;
  return (
    <SessionKindProvider value={session.kind}>
      <ReviewFocusProvider value={focus}>
        <div
          className={`session${showRail ? ' rail-open' : ''}${showDrafts ? ' drafts-open' : ''}`}
          style={panels.widths}
        >
          <SessionHeader
            session={session}
            rebase={rebase}
            panels={panels}
            focus={focus}
            hasFiles={(files ?? []).length > 0}
            drafts={[...drafts.drafts, ...drafts.followUps]} // follow-ups are posted too (#24)
            onClose={close}
            settings={settings}
          />
          {session.kind !== 'local' && ( // #32: no PR, so no GitHub banner/threads/posting
            <NewCommitsBanner
              key={session.headSha}
              sessionId={session.id}
              onRebase={() => void rebase.start()}
              rebasing={rebase.busy}
            />
          )}
          <RebaseStatus session={session} rebase={rebase} />
          <div className="session-body">
            <PanelTabs panels={panels} />
            {showRail && (
              <SessionRail
                railRef={panels.railEl}
                resize={panels.railWidth}
                session={session}
                drafts={drafts}
                rebase={rebase}
                files={files}
                filesError={filesError}
                focus={focus}
              />
            )}
            {showDrafts && (
              <ResizeHandle
                resize={panels.draftsWidth}
                label="Resize drafts"
                className="drafts-resize"
              />
            )}
            <SessionMain
              sessionId={session.id}
              files={files}
              threads={threads}
              drafts={drafts}
              focus={focus}
            />
            {showDrafts && (
              <DraftsPanel
                panelRef={panels.draftsEl}
                session={session}
                drafts={drafts}
                focus={focus}
                threads={threadList}
                onThreads={setThreadList}
              />
            )}
          </div>
        </div>
      </ReviewFocusProvider>
    </SessionKindProvider>
  );
}

// The main area: the diagram, split with the code pane when a node or file is open (or the code
// alone in the code view).
function SessionMain({
  sessionId,
  files,
  threads,
  drafts,
  focus: { code, full, open },
}: {
  sessionId: number;
  files: ChangedFile[] | null;
  threads: ReviewThread[];
  drafts: DraftsApi;
  focus: ReviewFocus;
}) {
  // Changed node -> its changed files as diffs; unchanged node (or a changed node whose files
  // don't match the diff) -> its files read-only. From its 💬, on the Chat tab (#42).
  const openNode = useCallback(
    (node: DiagramNode, chat = false) => {
      const inPr = new Map((files ?? []).map((f) => [f.path, f]));
      const tabOf = (path: string): CodeTab => {
        const diff = inPr.get(path);
        return diff ? { path, diff } : { path };
      };
      const changedTabs = node.files.filter((p) => inPr.has(p)).map(tabOf);
      const tabs = node.changed && changedTabs.length > 0 ? changedTabs : node.files.map(tabOf);
      const target = { title: node.label, tabs, active: tabs[0]?.path ?? '', nodeId: node.id };
      open(chat ? { ...target, chat: 'selected' } : target);
    },
    [files, open],
  );
  const chatNode = useCallback((node: DiagramNode) => openNode(node, true), [openNode]);
  const chatNodes = useChatNodeIds(sessionId);
  const chat = useChatTurns(sessionId, chatNodes.changed);
  // The diagram leaves out findings whose draft was suppressed (#22), so it sees those drafts too.
  const diagramDrafts = useMemo(
    () => [...drafts.drafts, ...drafts.suppressed],
    [drafts.drafts, drafts.suppressed],
  );
  return (
    <main className={`session-main${code ? ' split' : ''}${full && code ? ' full' : ''}`}>
      <SystemDiagram
        sessionId={sessionId}
        openNodeId={code?.nodeId ?? null}
        onOpenNode={openNode}
        onChatNode={chatNode}
        chatNodeIds={chatNodes.ids}
        onMapChange={chatNodes.reload}
        drafts={diagramDrafts}
      />
      {code && (
        <CodePane
          sessionId={sessionId}
          files={files ?? []}
          threads={threads}
          drafts={drafts}
          chat={chat}
        />
      )}
    </main>
  );
}

// The nodes of the session's map with a chat thread (#45): loaded with each map (`reload`), then
// kept up to date by the Chat tab (`changed`: a first answer adds its node, Clear removes it).
// Each load or change bumps `version`; a list that comes back after a newer load or change is
// out of date and dropped.
function useChatNodeIds(sessionId: number) {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  const version = useRef(0);
  const reload = useCallback(() => {
    const v = ++version.current;
    getJson<{ nodeIds: string[] }>(`/api/sessions/${sessionId}/diagram/chat`).then(
      ({ nodeIds }) => {
        if (version.current === v) setIds(new Set(nodeIds));
      },
      () => {
        // Ignored: the dots are a hint, and the map works without them.
      },
    );
  }, [sessionId]);
  const changed = useCallback((nodeId: string, has: boolean) => {
    version.current++;
    setIds((old) => {
      const next = new Set(old);
      if (has) next.add(nodeId);
      else next.delete(nodeId);
      return next;
    });
  }, []);
  return { ids, reload, changed };
}

// After a rebase the drafts have moved (or been flagged) and the open file's diff is stale.
function useReloadOnNewHead(headSha: string, reloadDrafts: () => void, open: ReviewFocus['open']) {
  const shownHead = useRef(headSha);
  useEffect(() => {
    if (shownHead.current === headSha) return;
    shownHead.current = headSha;
    open(null);
    reloadDrafts();
  }, [headSha, reloadDrafts, open]);
}

const NO_THREADS: ReviewThread[] = [];

// The session's changed files and, for a PR, its GitHub review threads (null until loaded, or if
// they can't be); reloaded when the head moves, and replaced by a thread action's list (#81).
function useChangedFiles(session: Session) {
  const [files, setFiles] = useState<ChangedFile[] | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [threadList, setThreadList] = useState<ReviewThreadList | null>(null);
  useEffect(() => {
    setFilesError(null);
    getJson<ChangedFile[]>(`/api/sessions/${session.id}/files`).then(setFiles, (e: unknown) => {
      setFiles([]);
      setFilesError(errorMessage(e));
    });
    if (session.kind !== 'local')
      // no PR, so no GitHub review threads (#36)
      // The threads are extra context: without them the review shows none.
      getJson<ReviewThreadList>(`/api/sessions/${session.id}/review-threads`).then(
        setThreadList,
        () => setThreadList(null),
      );
  }, [session.id, session.headSha, session.kind]);
  return { files, filesError, threadList, setThreadList };
}

import { type CSSProperties, type JSX, type RefObject, useEffect, useRef, useState } from 'react';

import { type Resize, useResizableWidth, useStoredFlag } from './resizable';

export interface SessionPanels {
  showRail: boolean;
  toggleRail: () => void;
  showDrafts: boolean;
  toggleDrafts: () => void;
  railEl: RefObject<HTMLElement | null>;
  draftsEl: RefObject<HTMLElement | null>;
  railWidth: Resize;
  draftsWidth: Resize;
  widths: CSSProperties; // the panels' resized widths, as the session grid's custom properties
}

const MIN_MAIN = 480; // the diagram/code keeps at least this much between the panels

// The session shell's two side panels, the rail and the drafts panel: whether each shows, its
// toggle, and its width. Each resizes from its inner edge; the main area keeps at least MIN_MAIN.
// `inFull`: the code view is showing code.
export function useSessionPanels(full: boolean, inFull: boolean): SessionPanels {
  const [draftsOpen, setDraftsOpen] = useStoredFlag('review-boss.draftsOpen', true);
  const [railOpen, setRailOpen] = useStoredFlag('review-boss.railOpen', true);
  const railEl = useRef<HTMLElement | null>(null);
  const draftsEl = useRef<HTMLElement | null>(null);
  const room = (other: typeof railEl) => (el: HTMLElement) =>
    (el.parentElement?.clientWidth ?? 0) - MIN_MAIN - (other.current?.offsetWidth ?? 0);
  const railWidth = useResizableWidth(railEl, {
    storageKey: 'review-boss.railWidth',
    min: 200,
    max: 480,
    edge: 'right',
    room: room(draftsEl),
  });
  const draftsWidth = useResizableWidth(draftsEl, {
    storageKey: 'review-boss.draftsWidth',
    min: 260,
    max: 720,
    edge: 'left',
    room: room(railEl),
  });
  const widths: CSSProperties = {
    ...(railWidth.width !== null && { ['--rail-w' as string]: `${railWidth.width}px` }),
    ...(draftsWidth.width !== null && { ['--drafts-w' as string]: `${draftsWidth.width}px` }),
  };
  // Both panels are hidden in the code view unless opened there; outside it, the user's
  // (remembered) choice stands.
  const [draftsInFull, setDraftsInFull] = useState(false);
  const [railInFull, setRailInFull] = useState(false);
  useEffect(() => {
    if (full) return;
    setDraftsInFull(false);
    setRailInFull(false);
  }, [full]);
  const showRail = inFull ? railInFull : railOpen;
  const toggleRail = () => (inFull ? setRailInFull((o) => !o) : setRailOpen(!railOpen));
  const showDrafts = inFull ? draftsInFull : draftsOpen;
  const toggleDrafts = () => (inFull ? setDraftsInFull((o) => !o) : setDraftsOpen(!draftsOpen));
  usePanelKeys(toggleRail, toggleDrafts);
  return {
    showRail,
    toggleRail,
    showDrafts,
    toggleDrafts,
    railEl,
    draftsEl,
    railWidth,
    draftsWidth,
    widths,
  };
}

// `[` / `]` toggle the rail / drafts panel, unless typing (or Monaco) has the key.
function usePanelKeys(toggleRail: () => void, toggleDrafts: () => void) {
  const toggles = useRef({ toggleRail, toggleDrafts });
  toggles.current = { toggleRail, toggleDrafts };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== '[' && e.key !== ']') || keyIsTaken(e)) return;
      e.preventDefault();
      if (e.key === '[') toggles.current.toggleRail();
      else toggles.current.toggleDrafts();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

// A modal <dialog> is open (posting a review, #15): the page behind it takes no keys, wherever
// the focus is (it can fall back to the page when the focused control goes away).
export const modalIsOpen = (): boolean => document.querySelector('dialog[open]') !== null;

// A key the session's shortcuts leave alone: pressed with a modifier, already handled, typed
// into a field (or Monaco), or meant for an open modal.
export function keyIsTaken(e: KeyboardEvent | React.KeyboardEvent): boolean {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || modalIsOpen()) return true;
  const t = e.target instanceof Element ? e.target : null;
  return !!t?.closest('textarea, input, select, [contenteditable], .monaco-editor');
}

// The slim edge tab a closed panel leaves, which opens it again.
export function PanelTabs({ panels }: { panels: SessionPanels }): JSX.Element {
  return (
    <>
      {!panels.showRail && (
        <button
          className="panel-tab panel-tab-left"
          aria-label="Show agents and files"
          title="Show the agents and changed files ([)"
          onClick={panels.toggleRail}
        >
          <PanelIcon side="left" />
        </button>
      )}
      {!panels.showDrafts && (
        <button
          className="panel-tab panel-tab-right"
          aria-label="Show drafts"
          title="Show the draft queue (])"
          onClick={panels.toggleDrafts}
        >
          <PanelIcon side="right" />
        </button>
      )}
    </>
  );
}

// A window outline with the left or right column filled: the panel the button opens.
export function PanelIcon({ side }: { side: 'left' | 'right' }): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
      <rect
        x={side === 'left' ? 2.5 : 9.5}
        y="3.5"
        width="4"
        height="9"
        fill="currentColor"
        stroke="none"
        opacity="0.6"
      />
    </svg>
  );
}

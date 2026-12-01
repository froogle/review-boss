import { createContext, useContext, useEffect, useMemo, useState } from 'react';

import type { ChangedFile, Draft } from './api';
import { type DraftRef, type DraftsApi, queueOrder } from './draftQueue';

// One file in the split: a changed file shows as a diff, any other file read-only (spec §8).
export interface CodeTab {
  path: string;
  diff?: ChangedFile;
}

// What the split's code side shows: a diagram node's files, or one file from the list / a jump.
export interface CodeView {
  title: string;
  tabs: CodeTab[];
  active: string; // path of the shown file tab
  // A node opened from its 💬 also has a Chat tab (#42): 'selected' shows it instead of `active`.
  chat?: 'open' | 'selected';
}

export interface Reveal {
  file: string;
  line: number;
  n: number; // bumps on every jump, so jumping to the same line again re-reveals
}

// What the code side shows (null: closed), and the diagram node it was opened from.
export type CodeTarget = CodeView & { nodeId: string | null };

// The review focus (spec §9): the current draft, and where the code is showing. Chosen from the
// diagram, the queue or the code, and shown in all three.
export interface ReviewFocus {
  current: number | null; // the current draft's id
  code: CodeTarget | null;
  reveal: Reveal | null; // the line the code was last taken to
  full: boolean; // the full-screen code view (spec §8)
  // Only files in the PR open as diffs; files outside it open read-only, binary ones not at all.
  canJump: (file: string) => boolean;
  select: (ref: DraftRef) => void; // makes the draft current, leaving the code where it is
  jumpTo: (file: string, line: number, ref?: DraftRef) => void; // shows the line (the draft current)
  openInCodeView: (file: string, line: number, ref?: DraftRef) => void; // jumpTo, full-screen
  // Follows a reference from Explain's answer to the code (#67); for now it jumps.
  follow: (file: string, line: number) => void;
  // The code is open where this link last took it (and, for a draft's link, on that draft):
  // a code link clicked again closes the code (#41).
  isShowing: (file: string, line: number, ref?: DraftRef) => boolean;
  close: () => void;
  // j / k (#41): the next / previous draft in queue order becomes current and gets focus; open code follows.
  next: () => void;
  prev: () => void;
  // Accepting or discarding moves on to the next undecided suggestion in queue order (#41).
  decide: (id: number, state: Draft['state']) => Promise<void>;
  open: (code: CodeTarget | null) => void;
  // Into the code view with whatever is open; with nothing open, the current draft's file or the
  // first changed file.
  toggleFull: () => void;
}

export const fileTarget = (f: ChangedFile): CodeTarget => ({
  title: f.path,
  tabs: [{ path: f.path, diff: f }],
  active: f.path,
  nodeId: null,
});

export function useReviewFocusState(
  { drafts, setState }: Pick<DraftsApi, 'drafts' | 'setState'>,
  files: ChangedFile[] | null,
): ReviewFocus {
  const [code, setCode] = useState<CodeTarget | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [current, setCurrent] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  // A moved-to draft's card gets focus: in the drafts panel, else the code view's margin.
  const [focusReq, setFocusReq] = useState<{ id: number; n: number } | null>(null);
  useEffect(() => {
    if (!focusReq) return;
    const sel = `[data-draft-id="${focusReq.id}"]`;
    const card =
      document.querySelector<HTMLElement>(`.session-drafts ${sel}`) ??
      document.querySelector<HTMLElement>(`.draft-margin ${sel}`);
    card?.focus({ preventScroll: true }); // the queue scrolls it into view (respecting reduced motion)
  }, [focusReq]);

  return useMemo(() => {
    // In the open node's tabs when the file is one of them, else on its own (as a diff when the
    // PR changed it, read-only when not).
    const show = (path: string, line: number) => {
      const f = files?.find((x) => x.path === path);
      if (code?.tabs.some((t) => t.path === path))
        setCode({ ...code, active: path, ...(code.chat && { chat: 'open' }) });
      else if (f) setCode(fileTarget(f));
      else setCode({ title: path, tabs: [{ path }], active: path, nodeId: null });
      setReveal((r) => ({ file: path, line, n: (r?.n ?? 0) + 1 }));
    };
    const refDraft = (ref?: DraftRef) =>
      ref &&
      drafts.find((x) => ('draftId' in ref ? x.id === ref.draftId : x.findingId === ref.findingId));
    const select = (ref?: DraftRef) => {
      const d = refDraft(ref);
      if (d) setCurrent(d.id);
    };
    const moveTo = (d: Draft | null) => {
      setCurrent(d?.id ?? null);
      if (!d) return;
      if (code) show(d.file, d.line);
      setFocusReq((r) => ({ id: d.id, n: (r?.n ?? 0) + 1 }));
    };
    // Decided suggestions are folded away unless one of them is current.
    const step = (by: number) => {
      const { undecided, yours, decided } = queueOrder(drafts);
      const order = [
        ...undecided,
        ...yours,
        ...(decided.some((d) => d.id === current) ? decided : []),
      ];
      const at = order.findIndex((d) => d.id === current);
      moveTo(
        at === -1
          ? (order[0] ?? null)
          : (order[Math.max(0, Math.min(order.length - 1, at + by))] ?? null),
      );
    };
    const jumpTo = (file: string, line: number, ref?: DraftRef) => {
      select(ref);
      show(file, line);
    };
    const close = () => {
      setCode(null);
      setFull(false);
    };
    return {
      current,
      code,
      reveal,
      full,
      canJump: (path) => files?.every((f) => !(f.path === path && f.binary)) ?? false,
      select,
      jumpTo,
      follow: (file, line) => jumpTo(file, line),
      openInCodeView(file, line, ref) {
        jumpTo(file, line, ref);
        setFull(true);
      },
      isShowing: (path, line, ref) =>
        code?.chat !== 'selected' &&
        code?.active === path &&
        reveal?.file === path &&
        reveal.line === line &&
        (!ref || (refDraft(ref)?.id ?? null) === current),
      close,
      next: () => step(1),
      prev: () => step(-1),
      async decide(id, state) {
        const before = queueOrder(drafts).undecided;
        await setState(id, state);
        const at = before.findIndex((d) => d.id === id);
        if (state === 'suggested' || at === -1) return;
        const rest = before.filter((d) => d.id !== id);
        moveTo(rest[at] ?? rest[0] ?? null);
      },
      open: setCode,
      toggleFull() {
        if (full) {
          setFull(false);
          return;
        }
        if (!code) {
          const d = drafts.find((x) => x.id === current);
          if (d) show(d.file, d.line);
          else if (files?.[0]) setCode(fileTarget(files[0]));
          else return;
        }
        setFull(true);
      },
    };
  }, [drafts, setState, files, code, reveal, current, full]);
}

const Focus = createContext<ReviewFocus | null>(null);
export const ReviewFocusProvider = Focus.Provider;
// Null outside a session (a component rendered on its own): no code to jump to.
export const useReviewFocus = (): ReviewFocus | null => useContext(Focus);

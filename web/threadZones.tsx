import type * as monaco from 'monaco-editor';
import { type ReactPortal, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

import type { ReviewThread } from './api';
import { ReviewThreadView } from './ReviewThreadView';
import { isExpanded, type ThreadDisplay } from './threadDisplay';

// Where a base (LEFT) line lands in the inline diff, which shows only the head editor.
// A removed line's thread goes after its removed block (Monaco draws that block after head
// line `modifiedStart - 1`, or after `modifiedStart` for a pure deletion); an unchanged line
// maps to its head line.
export function anchorBaseLine(
  changes: monaco.editor.IChange[],
  line: number,
): { afterLineNumber: number; removed: boolean } {
  let delta = 0;
  for (const c of changes) {
    const origEnd =
      c.originalEndLineNumber === 0 ? c.originalStartLineNumber : c.originalEndLineNumber;
    if (c.originalEndLineNumber !== 0 && line >= c.originalStartLineNumber && line <= origEnd) {
      const after =
        c.modifiedEndLineNumber === 0 ? c.modifiedStartLineNumber : c.modifiedStartLineNumber - 1;
      return { afterLineNumber: after, removed: true };
    }
    if (origEnd >= line) break;
    const modEnd =
      c.modifiedEndLineNumber === 0 ? c.modifiedStartLineNumber : c.modifiedEndLineNumber;
    delta = modEnd - origEnd;
  }
  return { afterLineNumber: line + delta, removed: false };
}

// Shows each thread as a Monaco view zone in the head editor (the inline diff's only visible
// editor): RIGHT threads under their head line, LEFT threads placed via anchorBaseLine.
// Returns the portals that render the threads into the zones.
export function useThreadZones(
  editor: monaco.editor.IStandaloneDiffEditor | null,
  threads: ReviewThread[],
  display: ThreadDisplay,
): ReactPortal[] {
  // Each thread with the node its portal renders into.
  const zones = useMemo(
    () =>
      threads.map((thread) => {
        const node = document.createElement('div');
        node.className = 'rb-thread-zone';
        return { thread, node };
      }),
    [threads],
  );

  // LEFT threads need the computed diff, which arrives asynchronously.
  const [changes, setChanges] = useState<monaco.editor.ILineChange[] | null>(null);
  useEffect(() => {
    if (!editor) return;
    setChanges(editor.getLineChanges());
    const sub = editor.onDidUpdateDiff(() => setChanges(editor.getLineChanges()));
    return () => sub.dispose();
  }, [editor]);

  const removedLabels = useMemo(
    () =>
      threads.map(
        (t) => changes !== null && t.side === 'LEFT' && anchorBaseLine(changes, t.line).removed,
      ),
    [threads, changes],
  );

  useEffect(() => {
    if (!editor) return;
    const head = editor.getModifiedEditor();
    const added: string[] = [];
    const observers: ResizeObserver[] = [];
    for (const { thread: t, node } of zones) {
      let afterLineNumber = t.line;
      if (t.side === 'LEFT') {
        if (!changes) continue;
        afterLineNumber = anchorBaseLine(changes, t.line).afterLineNumber;
      }
      // Monaco's removed-line zones use ordinal 10000: RIGHT threads sit right under their
      // line (before any removed block there), LEFT threads after the removed block.
      const zone: monaco.editor.IViewZone = {
        afterLineNumber,
        ordinal: t.side === 'LEFT' ? 20_000 : 0,
        heightInPx: 60,
        domNode: document.createElement('div'),
      };
      // Above Monaco's text layer, so the thread's buttons and links take clicks (#40).
      zone.domNode.className = 'rb-thread-host';
      zone.domNode.append(node);
      let zoneId = '';
      head.changeViewZones((acc) => {
        zoneId = acc.addZone(zone);
      });
      added.push(zoneId);
      // Monaco attaches the zone's DOM on its next render, so size the zone once the thread
      // is laid out (and again if it reflows).
      const ro = new ResizeObserver(() => {
        const h = node.offsetHeight + 8; // + the thread card's vertical margin
        if (node.offsetHeight === 0 || h === zone.heightInPx) return;
        zone.heightInPx = h;
        head.changeViewZones((acc) => acc.layoutZone(zoneId));
      });
      ro.observe(node);
      observers.push(ro);
    }
    // An expanded thread scrolls inside its capped height: keep the wheel from Monaco while
    // the thread can still scroll that way.
    const onWheel = (e: WheelEvent) => {
      if (!(e.target instanceof Element)) return;
      const body = e.target.closest('.review-thread-body');
      if (!body) return;
      const canScroll =
        e.deltaY < 0
          ? body.scrollTop > 0
          : e.deltaY > 0 && body.scrollTop + body.clientHeight < body.scrollHeight - 1;
      if (canScroll) e.stopPropagation();
    };
    for (const { node } of zones) node.addEventListener('wheel', onWheel);
    // A zone is as wide as the longest line; keep the thread within the visible code.
    const fit = () => {
      const { contentWidth, verticalScrollbarWidth } = head.getLayoutInfo();
      const w = contentWidth - verticalScrollbarWidth - 16; // - the card's side margins
      for (const { node } of zones) node.style.maxWidth = `${w}px`;
    };
    fit();
    const layoutSub = head.onDidLayoutChange(fit);
    return () => {
      layoutSub.dispose();
      for (const { node } of zones) node.removeEventListener('wheel', onWheel);
      for (const ro of observers) ro.disconnect();
      head.changeViewZones((acc) => {
        for (const id of added) acc.removeZone(id);
      });
    };
  }, [editor, zones, changes]);

  return zones.map(({ thread: t, node }, i) =>
    createPortal(
      <>
        {removedLabels[i] && <div className="rb-thread-removed">On removed line {t.line}</div>}
        <ReviewThreadView
          thread={t}
          expanded={isExpanded(display.state, t.id)}
          onToggle={() => display.toggle(t.id)}
          onHide={() => display.hide(t.id)}
        />
      </>,
      node,
      String(t.id),
    ),
  );
}

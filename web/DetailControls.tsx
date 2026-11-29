import { ControlButton, Controls, useViewport } from '@xyflow/react';
import { type JSX, useEffect } from 'react';

// React Flow's zoom controls, bottom-right (the legend takes the bottom-left corner), with the
// level of detail (#35) on a map with groups: open every group, or show each top-level group as
// one box.
export function DetailControls({
  grouped,
  onSetAll,
}: {
  grouped: boolean;
  onSetAll: (expanded: boolean) => void;
}): JSX.Element {
  return (
    <Controls showInteractive={false} position="bottom-right">
      {grouped && (
        <>
          <ControlButton
            aria-label="Expand all"
            title="Expand all groups"
            onClick={() => onSetAll(true)}
          >
            <LodIcon expand />
          </ControlButton>
          <ControlButton
            aria-label="Collapse all"
            title="Collapse all groups"
            onClick={() => onSetAll(false)}
          >
            <LodIcon />
          </ControlButton>
        </>
      )}
    </Controls>
  );
}

// Four boxes (expand all) or one box (collapse all), drawn like the other control icons.
function LodIcon({ expand = false }: { expand?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden>
      {expand ? (
        <path d="M1 1h6v6H1zM9 1h6v6H9zM1 9h6v6H1zM9 9h6v6H9z" />
      ) : (
        <path d="M1 1h14v14H1z" />
      )}
    </svg>
  );
}

// Reports the zoom (React Flow's viewport, inside the flow) to the level of detail.
export function ZoomWatch({ onZoom }: { onZoom: (zoom: number) => void }): null {
  const { zoom } = useViewport();
  useEffect(() => onZoom(zoom), [zoom, onZoom]);
  return null;
}

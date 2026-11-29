import { type Dispatch, type JSX, type ReactNode, type SetStateAction, useState } from 'react';

import { Markdown } from './Markdown';

// Grow a text box to fit its text (CSS `field-sizing: content` does this natively where supported;
// this covers the rest). Capped by the CSS max-height, after which it scrolls.
function fitToContent(el: HTMLTextAreaElement | null) {
  const native =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('field-sizing', 'content');
  if (!el || native) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

// A review text box with a Write/Preview switch; Preview shows the text rendered as Markdown.
export function MarkdownField({
  heading,
  label,
  value,
  disabled,
  onChange,
}: {
  heading: ReactNode;
  label: string;
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
}): JSX.Element {
  const [preview, setPreview] = useState(false);
  return (
    <div className="stack">
      <div className="row">
        <span className="grow">{heading}</span>
        <WriteOrPreview label={label} preview={preview} onPreview={setPreview} />
      </div>
      {preview ? (
        <div className="markdown-preview">
          {value.trim() ? (
            <Markdown>{value}</Markdown>
          ) : (
            <p className="faint">Nothing to preview.</p>
          )}
        </div>
      ) : (
        <textarea
          className="autogrow"
          ref={fitToContent}
          aria-label={label}
          value={value}
          disabled={disabled}
          onChange={(e) => {
            fitToContent(e.target);
            onChange(e.target.value);
          }}
        />
      )}
    </div>
  );
}

function WriteOrPreview({
  label,
  preview,
  onPreview,
}: {
  label: string;
  preview: boolean;
  onPreview: Dispatch<SetStateAction<boolean>>;
}) {
  return (
    <span className="segmented">
      <button
        type="button"
        aria-label={`Write ${label}`}
        aria-pressed={!preview}
        onClick={() => onPreview(false)}
      >
        Write
      </button>
      {/* Clicking Preview again goes back to writing. */}
      <button
        type="button"
        aria-label={`Preview ${label}`}
        aria-pressed={preview}
        onClick={() => onPreview((p) => !p)}
      >
        Preview
      </button>
    </span>
  );
}

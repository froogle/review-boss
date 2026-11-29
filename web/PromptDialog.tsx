import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { deleteJson, getJson, type PromptView, putJson } from './api';
import { Spinner } from './Spinner';

// An agent's system prompt as this session would send it (#45): the read-only text greyed out
// around the editable part. A large dialog over the main area, following RerunDialog's pattern
// (Cancel focused, Esc cancels). Save stores the edited text as the repo's prompt override, Reset
// to default deletes it; both hand the updated view to `onChange`. No confirmations.
export function PromptDialog({
  sessionId,
  agentKey,
  name,
  onClose,
  onChange,
}: {
  sessionId: number;
  agentKey: string;
  name: string;
  onClose: () => void;
  onChange: (view: PromptView) => void;
}): JSX.Element {
  type Loaded =
    { state: 'loading' } | { state: 'ready'; view: PromptView } | { state: 'error'; error: string };
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [text, setText] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const url = `/api/sessions/${sessionId}/agents/${agentKey}/prompt`;

  useEffect(() => {
    setLoaded({ state: 'loading' });
    getJson<PromptView>(url).then(
      (view) => {
        setLoaded({ state: 'ready', view });
        setText(view.text);
      },
      (e: unknown) => setLoaded({ state: 'error', error: errorMessage(e) }),
    );
  }, [url]);

  // A rejected save or reset keeps the dialog open with the user's text.
  async function change(request: () => Promise<PromptView>) {
    setSaveError(null);
    try {
      onChange(await request());
    } catch (e) {
      setSaveError(errorMessage(e));
    }
  }

  const editable = loaded.state === 'ready' && loaded.view.editable;
  return (
    <div
      role="dialog"
      aria-label={`${name} prompt`}
      className="panel prompt-dialog stack"
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <h3>{name} prompt</h3>
      {loaded.state === 'loading' && (
        <p className="muted">
          <Spinner /> Loading the prompt
        </p>
      )}
      {loaded.state === 'error' && <p role="alert">Could not read the prompt: {loaded.error}</p>}
      {loaded.state === 'ready' && (
        <PromptText
          view={loaded.view}
          label={agentKey === 'cartographer' ? 'Guidance' : 'Focus'}
          text={text}
          onText={setText}
        />
      )}
      {saveError !== null && <p role="alert">{saveError}</p>}
      <span className="row">
        {editable && (
          <>
            <button
              className="btn-primary"
              onClick={() => void change(() => putJson<PromptView>(url, { text }))}
            >
              Save
            </button>
            <button
              className="btn-subtle"
              onClick={() => void change(() => deleteJson<PromptView>(url))}
            >
              Reset to default
            </button>
          </>
        )}
        <button className="btn-subtle" onClick={onClose} autoFocus>
          Cancel
        </button>
      </span>
    </div>
  );
}

function PromptText({
  view,
  label,
  text,
  onText,
}: {
  view: PromptView;
  label: string; // the editable part's name: a reviewer's focus, the Cartographer's guidance
  text: string;
  onText: (text: string) => void;
}): JSX.Element {
  // An extra reviewer's prompt is edited in its file in the repo: all of it is read-only here.
  if (!view.editable)
    return (
      <div className="stack grow">
        <p className="muted">
          This reviewer is defined by <code>{view.file}</code>; its prompt is edited in that file in
          the repo.
        </p>
        <pre className="prompt-fixed">{view.before + view.text + view.after}</pre>
      </div>
    );
  return (
    <div className="stack grow">
      {view.before !== '' && <pre className="prompt-fixed">{view.before}</pre>}
      <label className="stack">
        <span className="muted">{label}</span>
        <textarea
          className="prompt-editable"
          value={text}
          onChange={(e) => onText(e.target.value)}
        />
      </label>
      {view.after !== '' && <pre className="prompt-fixed">{view.after}</pre>}
    </div>
  );
}

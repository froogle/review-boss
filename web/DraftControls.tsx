import { type JSX, type ReactNode, useState } from 'react';

import { errorMessage } from '../shared/errors';
import type { Draft } from './api';
import type { DraftsApi } from './draftQueue';
import { ReviewBody, splitTitle, SuggestedFix } from './ReviewCard';
import { useReviewFocus } from './reviewFocus';
import { Spinner } from './Spinner';

// A draft's body and fix plus its actions: edit, accept/discard (agent drafts) or delete (yours);
// none once it is posted (#20). Shared by the queue and the agent detail view; the card around it
// shows the title and location.
export function DraftControls({ draft, drafts }: { draft: Draft; drafts: DraftsApi }): JSX.Element {
  const [editing, setEditing] = useState<string | null>(null);
  const setState = useReviewFocus()?.decide ?? drafts.setState;
  if (editing !== null) {
    return (
      <DraftEditor
        text={editing}
        onChange={setEditing}
        onSave={async () => {
          await drafts.edit(draft.id, editing);
          setEditing(null);
        }}
        onCancel={() => setEditing(null)}
      />
    );
  }
  const content = (
    <>
      <ReviewBody text={splitTitle(draft.body).rest} />
      {draft.suggestedFix !== null && draft.suggestedFix !== '' && (
        <SuggestedFix fix={draft.suggestedFix} file={draft.file} />
      )}
    </>
  );
  if (draft.state === 'posted') return content;
  // A repeat of a prior issue (#22) only becomes a suggestion again before anything else.
  if (draft.state === 'suppressed')
    return (
      <>
        {content}
        <div className="review-card-actions">
          <ActionButton onClick={() => drafts.restore(draft.id)}>Restore</ActionButton>
        </div>
      </>
    );
  return (
    <>
      {content}
      <div className="review-card-actions">
        {draft.state === 'suggested' && (
          <ActionButton
            className="btn-primary"
            action="accept"
            onClick={() => setState(draft.id, 'accepted')}
          >
            Accept
          </ActionButton>
        )}
        <span className="review-card-secondary">
          <button onClick={() => setEditing(draft.body)}>Edit</button>
          <SecondaryAction draft={draft} drafts={drafts} setState={setState} />
        </span>
      </div>
    </>
  );
}

// Beside Edit: Delete for your own draft, Discard for a suggestion, Undo for a decided one.
function SecondaryAction({
  draft,
  drafts,
  setState,
}: {
  draft: Draft;
  drafts: DraftsApi;
  setState: DraftsApi['setState'];
}) {
  if (draft.origin === 'user') {
    return <ActionButton onClick={() => drafts.remove(draft.id)}>Delete</ActionButton>;
  }
  if (draft.state === 'suggested') {
    return (
      <ActionButton action="discard" onClick={() => setState(draft.id, 'discarded')}>
        Discard
      </ActionButton>
    );
  }
  return <ActionButton onClick={() => setState(draft.id, 'suggested')}>Undo</ActionButton>;
}

// Editing a draft's body: Save (while it isn't blank) or Cancel.
function DraftEditor({
  text,
  onChange,
  onSave,
  onCancel,
}: {
  text: string;
  onChange: (text: string) => void;
  onSave: () => Promise<void>;
  onCancel: () => void;
}) {
  return (
    <>
      <textarea aria-label="Edit draft" value={text} onChange={(e) => onChange(e.target.value)} />
      <span className="row">
        <ActionButton disabled={!text.trim()} onClick={onSave}>
          Save
        </ActionButton>
        <button onClick={onCancel}>Cancel</button>
      </span>
    </>
  );
}

// Disabled with a spinner while its action runs; shows the error if it fails.
function ActionButton({
  onClick,
  disabled = false,
  className,
  action,
  children,
}: {
  onClick: () => Promise<void>;
  disabled?: boolean;
  className?: string;
  action?: string; // data-action: what the drafts panel's a / d shortcuts click
  children: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setPending(true);
    setError(null);
    try {
      await onClick();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <button
        className={className}
        data-action={action}
        disabled={disabled || pending}
        onClick={() => void run()}
      >
        {pending && <Spinner />}
        {children}
      </button>
      {error !== null && <span role="alert">{error}</span>}
    </>
  );
}

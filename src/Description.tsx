import { useEffect, useRef, useState } from "react";

/** The diagram's description: shown in a box at the top of the Run tab, editable in place. */
export function Description({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);

  const save = () => {
    onChange(draft.trim());
    setEditing(false);
  };

  if (editing)
    return (
      <div className="dr-desc-edit">
        <textarea
          ref={ref}
          rows={4}
          value={draft}
          maxLength={600}
          placeholder="What does this architecture do, and what should people watch for when it runs?"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
          }}
        />
        <div className="dr-desc-actions">
          <span className="dr-muted">{draft.length}/600 · Cmd+Enter to save</span>
          <button className="ghost" onClick={() => setEditing(false)}>
            Cancel
          </button>
          <button onClick={save}>Save</button>
        </div>
      </div>
    );

  if (!value)
    return (
      <button className="dr-desc-add" onClick={() => setEditing(true)}>
        + Add a description
      </button>
    );

  return (
    <div className="dr-blurb dr-desc" onClick={() => setEditing(true)} title="Click to edit">
      <p>{value}</p>
      <button className="dr-desc-pencil" aria-label="Edit description" onClick={() => setEditing(true)}>
        <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M11.3 2.3a1.6 1.6 0 0 1 2.3 2.3l-8 8-3.1.8.8-3.1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
      </button>
    </div>
  );
}

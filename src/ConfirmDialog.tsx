import { useEffect, useRef } from "react";

export interface ConfirmRequest {
  title: string;
  body?: string;
  confirmLabel: string;
}

/** An in-app "are you sure?" dialog. Enter confirms, Escape or a click outside cancels. */
export function ConfirmDialog({ req, onClose }: { req: ConfirmRequest; onClose: (ok: boolean) => void }) {
  const confirmBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    confirmBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div className="dr-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose(false)}>
      <div className="dr-modal" role="alertdialog" aria-modal="true" aria-labelledby="dr-modal-title" aria-describedby={req.body ? "dr-modal-body" : undefined}>
        <h2 id="dr-modal-title">{req.title}</h2>
        {req.body ? <p id="dr-modal-body">{req.body}</p> : null}
        <div className="dr-modal-actions">
          <button className="ghost" onClick={() => onClose(false)}>
            Cancel
          </button>
          <button ref={confirmBtn} className="dr-danger" onClick={() => onClose(true)}>
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

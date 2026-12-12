import { useEffect, useRef, useState } from "react";

export type MenuItem = { label: string; onClick: () => void; disabled?: boolean; hint?: string; checked?: boolean; shortcut?: string } | { heading: string } | "separator";

/** A desktop-style menu-bar dropdown (File, Edit, Templates, View). */
export function Menu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <div className="dr-menu" ref={ref}>
      <button className={`dr-menu-btn ${open ? "on" : ""}`} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}>
        {label}
      </button>
      {open ? (
        <div className="dr-menu-list" role="menu">
          {items.map((it, i) =>
            it === "separator" ? (
              <div key={i} className="dr-menu-sep" />
            ) : "heading" in it ? (
              <div key={i} className="dr-menu-heading">
                {it.heading}
              </div>
            ) : (
              <button
                key={i}
                role="menuitem"
                className="dr-menu-item"
                disabled={it.disabled}
                title={it.hint}
                onClick={() => {
                  setOpen(false);
                  it.onClick();
                }}
              >
                <span className="dr-menu-check">{it.checked ? "✓" : ""}</span>
                <span className="dr-grow">{it.label}</span>
                {it.shortcut ? <kbd className="dr-menu-shortcut">{it.shortcut}</kbd> : null}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

export const PlayIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
    <path d="M3 1.8v10.4a.6.6 0 0 0 .9.5l8.4-5.2a.6.6 0 0 0 0-1L3.9 1.3a.6.6 0 0 0-.9.5z" fill="currentColor" />
  </svg>
);

export const PauseIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
    <rect x="2.5" y="1.5" width="3.2" height="11" rx="0.8" fill="currentColor" />
    <rect x="8.3" y="1.5" width="3.2" height="11" rx="0.8" fill="currentColor" />
  </svg>
);

import { useCallback, useEffect, useRef, useState } from "react";

const LIMIT = 100;

/** True when every top-level field is the same reference (snapshots share their parts). */
function sameFields<T extends object>(a: T, b: T): boolean {
  const ka = Object.keys(a) as (keyof T)[];
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/**
 * Undo/redo over snapshots of the editable state. Changes that arrive in a quick burst
 * (typing a name, a Tidy up animation) settle into one step after `settleMs`.
 * `apply` puts a snapshot back; its own state updates aren't recorded as new steps.
 */
export function useHistory<T extends object>(state: T, apply: (s: T) => void, settleMs = 400) {
  const r = useRef({ past: [] as T[], future: [] as T[], current: state, before: null as T | null, timer: undefined as ReturnType<typeof setTimeout> | undefined });
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const [, rerender] = useState(0);

  const settle = useCallback(() => {
    const h = r.current;
    clearTimeout(h.timer);
    if (h.before === null) return;
    h.past.push(h.before);
    if (h.past.length > LIMIT) h.past.shift();
    h.before = null;
    rerender((n) => n + 1);
  }, []);

  useEffect(() => {
    const h = r.current;
    if (sameFields(state, h.current)) return;
    if (h.before === null) {
      h.before = h.current;
      h.future = []; // a new change after an undo drops the redo steps
    }
    h.current = state;
    clearTimeout(h.timer);
    h.timer = setTimeout(settle, settleMs);
  }, [state, settle, settleMs]);

  useEffect(() => () => clearTimeout(r.current.timer), []);

  const go = useCallback(
    (from: "past" | "future") => {
      settle();
      const h = r.current;
      const target = h[from].pop();
      if (!target) return false;
      (from === "past" ? h.future : h.past).push(h.current);
      h.current = target;
      applyRef.current(target);
      rerender((n) => n + 1);
      return true;
    },
    [settle],
  );

  return {
    undo: useCallback(() => go("past"), [go]),
    redo: useCallback(() => go("future"), [go]),
    canUndo: r.current.past.length > 0 || r.current.before !== null,
    canRedo: r.current.future.length > 0,
  };
}

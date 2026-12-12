import { useState } from "react";
import { describeCheck, describeFault } from "./customTests";
import type { CustomTest } from "./model";
import type { TestResult } from "./suite";

const MARK = { pass: "PASS", warn: "WARN", fail: "FAIL" } as const;

export interface TestMeta {
  id: string;
  title: string;
  what: string;
  custom?: CustomTest;
}

export function SuitePanel(props: {
  tests: TestMeta[];
  results: Record<string, TestResult>;
  running: string | null;
  /** The test whose run is playing on the canvas right now. */
  current: string | null;
  stale: boolean;
  disabled: boolean;
  onRunAll: () => void;
  onRunOne: (id: string) => void;
  onWatch: (r: TestResult) => void;
  onDeleteCustom: (id: string) => void;
  onNewCustom: () => void;
  onEditCustom: (id: string) => void;
}) {
  const { results, running, tests } = props;
  const [open, setOpen] = useState<string | null>(null);
  const done = tests.filter((t) => results[t.id]);
  const passed = done.filter((t) => results[t.id].status === "pass").length;
  const warned = done.filter((t) => results[t.id].status === "warn").length;
  const failed = done.filter((t) => results[t.id].status === "fail").length;
  const complete = tests.length > 0 && done.length === tests.length;
  const custom = tests.filter((t) => t.custom);
  const builtIn = tests.filter((t) => !t.custom);

  const row = (t: TestMeta) => {
    const r = results[t.id];
    const busy = props.current === t.id || (!props.current && (running === t.id || (running === "all" && !r)));
    const queued = !busy && !r && (running === "all" || running === t.id);
    const isOpen = open === t.id;
    return (
      <div key={t.id} className={`dr-test ${r?.status ?? (busy && props.current ? "running" : "")}`}>
        <div className="dr-test-head" onClick={() => setOpen(isOpen ? null : t.id)}>
          <span className="dr-test-mark">{busy ? <span className="dr-spin" /> : r ? <span className={`dr-mark ${r.status}`}>{MARK[r.status]}</span> : <span className="dr-test-icon">·</span>}</span>
          <div className="dr-grow-wrap">
            <b>
              {t.title}
              {t.custom ? <span className="dr-tag">{t.custom.createdBy === "ai" ? "by AI" : "by you"}</span> : null}
            </b>
            <div className={r ? "dr-test-headline" : "dr-muted"}>{r ? r.headline : busy && props.current ? "Running… watch the diagram." : queued ? "Queued" : t.what}</div>
          </div>
        </div>
        {isOpen || (r && r.status !== "pass" && open === null) ? (
          <div className="dr-test-body">
            {r ? <p className="dr-muted">{t.what}</p> : null}
            {t.custom && !r ? (
              <ul className="dr-test-spec">
                {(t.custom.faults ?? []).map((f, i) => (
                  <li key={"f" + i}>Fault: {describeFault(f)}</li>
                ))}
                {t.custom.checks.map((c, i) => (
                  <li key={"c" + i}>Check: {describeCheck(c)}</li>
                ))}
              </ul>
            ) : null}
            {r && r.findings.length > 1 ? (
              <ul>
                {r.findings.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            ) : null}
            {r?.hints.length ? (
              <div className="dr-hints">
                <b>How to fix</b>
                <ul>
                  {r.hints.map((h) => (
                    <li key={h}>{h}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="dr-test-actions">
              <button className="ghost" disabled={props.disabled || !!running} onClick={() => props.onRunOne(t.id)}>
                Run this one
              </button>
              {r ? (
                <button className="ghost" disabled={!!running} onClick={() => props.onWatch(r)}>
                  Watch it
                </button>
              ) : null}
              {t.custom ? (
                <button className="ghost" disabled={!!running} onClick={() => props.onEditCustom(t.id)}>
                  Edit
                </button>
              ) : null}
              {t.custom ? (
                <button className="ghost danger" disabled={!!running} onClick={() => confirm(`Delete the custom test "${t.title}"?`) && props.onDeleteCustom(t.id)}>
                  Delete
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="dr-suite">
      <div className="dr-suite-head">
        <div>
          <b>Test suite</b>
          <div className="dr-muted">
            {custom.length ? `${custom.length} custom + ` : ""}
            {builtIn.length} built-in scenarios against your current diagram and test input.
          </div>
        </div>
        {complete ? (
          <div className={`dr-score ${failed ? "bad" : warned ? "meh" : "good"}`} title={`${passed} passed · ${warned} warnings · ${failed} failed`}>
            {passed + warned}/{tests.length}
            <span>survived</span>
          </div>
        ) : null}
      </div>
      <button className="dr-run dr-suite-run" disabled={props.disabled || !!running} onClick={props.onRunAll}>
        {running === "all" ? `Testing… ${done.length}/${tests.length} done` : "Run all tests"}
      </button>
      {props.stale && done.length ? <p className="dr-hint">The diagram changed since these results. Run again to update them.</p> : null}

      <div className="dr-suite-section dr-suite-section-row">
        <span>Custom tests</span>
        <button className="ghost dr-small" disabled={!!running} onClick={props.onNewCustom}>
          + New test
        </button>
      </div>
      {custom.length ? (
        custom.map(row)
      ) : (
        <p className="dr-hint">
          None yet. Click <b>New test</b> to describe a situation (e.g. DynamoDB is down for 2 seconds) and what must be true afterwards (e.g. one invoice per order). An AI assistant connected through the File menu can add tests too.
        </p>
      )}
      <div className="dr-suite-section">Built-in scenarios</div>
      {builtIn.map(row)}
    </div>
  );
}

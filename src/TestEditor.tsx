import { useMemo, useState } from "react";
import { CHECK_METRICS, CHECK_OPS, SERVICE_META, type Architecture, type Check, type CustomTest, type FaultRule, type ServiceType, isCompute } from "./model";
import { canFault, describeCheck, describeFault, testProblems } from "./customTests";

/** What each check metric counts, and which services it can be scoped to. */
export const METRIC_INFO: Record<Check["metric"], { label: string; types: ServiceType[]; prefix?: boolean; status?: boolean }> = {
  objects: { label: "S3 objects", types: ["s3"], prefix: true },
  items: { label: "DynamoDB items", types: ["dynamodb"], prefix: true },
  messages_left: { label: "Messages left in queues", types: ["sqs"] },
  dlq: { label: "Messages moved to a DLQ", types: ["sqs"] },
  invocations: { label: "Invocations (Lambda, EC2, ECS)", types: ["lambda", "ec2", "ecs"] },
  failures: { label: "Failed runs (Lambda, EC2, ECS)", types: ["lambda", "ec2", "ecs"] },
  api_responses: { label: "API / load balancer responses", types: ["apigw", "alb"], status: true },
  lost: { label: "Events or records lost silently", types: ["lambda", "kinesis", "dynamodb"] },
  published: { label: "Messages published", types: ["sns", "eventbridge"] },
  rejected_writes: { label: "Rejected conditional writes", types: ["dynamodb"] },
  emails: { label: "Emails sent", types: ["ses"] },
  rows: { label: "Database rows (RDS)", types: ["rds"], prefix: true },
  failed_executions: { label: "Failed workflow executions", types: ["stepfunctions"] },
  alarms: { label: "Alarms that fired", types: ["cloudwatch"] },
};

const FAULT_LABEL: Record<FaultRule["kind"], string> = { error: "Fails (throws an error)", timeout: "Times out", slow: "Runs slower", unavailable: "Is unavailable" };
const kindsFor = (t: ServiceType): FaultRule["kind"][] => (isCompute(t) ? ["error", "timeout", "slow"] : ["unavailable"]);

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "test";

const blankCheck = (): Check => ({ metric: "lost", op: "==", value: 0 });

/** A form for writing a custom test: setup (input, chaos, faults) and checks. */
export function TestEditor({ arch, initial, existingIds, onSave, onCancel }: { arch: Architecture; initial?: CustomTest; existingIds: string[]; onSave: (t: CustomTest) => void; onCancel: () => void }) {
  const [t, setT] = useState<CustomTest>(() => structuredClone(initial ?? { id: "", title: "", checks: [blankCheck()], createdBy: "user" }));
  const [showInput, setShowInput] = useState(!!initial?.input);
  const set = (patch: Partial<CustomTest>) => setT((x) => ({ ...x, ...patch }));
  const services = arch.nodes;
  const faultable = services.filter((n) => canFault(n.type));
  const injectable = services.filter((n) => SERVICE_META[n.type].injectable);

  const draft = useMemo<CustomTest>(() => {
    let id = initial?.id ?? slug(t.title);
    if (!initial) for (let i = 2; existingIds.includes(id); i++) id = `${slug(t.title)}-${i}`;
    const input = showInput && t.input ? Object.fromEntries(Object.entries(t.input).filter(([, v]) => v !== undefined && v !== "")) : undefined;
    const chaos = t.chaos && Object.values(t.chaos).some((v) => v) ? t.chaos : undefined;
    return { ...t, id, title: t.title.trim(), description: t.description?.trim() || undefined, input: input && Object.keys(input).length ? input : undefined, chaos, faults: t.faults?.length ? t.faults : undefined };
  }, [t, showInput, initial, existingIds]);
  const problems = testProblems(arch, draft);

  const setFault = (i: number, patch: Partial<FaultRule>) => set({ faults: (t.faults ?? []).map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  const setCheck = (i: number, patch: Partial<Check>) => set({ checks: t.checks.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const sec = (ms?: number) => (ms === undefined ? "" : String(ms / 1000));
  const ms = (v: string) => (v.trim() === "" ? undefined : Math.max(0, Number(v) * 1000));

  return (
    <div className="dr-editor">
      <div className="dr-editor-head">
        <b>{initial ? "Edit test" : "New custom test"}</b>
        <span className="dr-muted">Describe a situation, then say what must be true afterwards.</span>
      </div>

      <label>Title</label>
      <input value={t.title} placeholder="e.g. Invoices survive a DynamoDB outage" onChange={(e) => set({ title: e.target.value })} autoFocus />
      <label>
        Description <span className="dr-muted">(optional)</span>
      </label>
      <input value={t.description ?? ""} placeholder="What this test is about" onChange={(e) => set({ description: e.target.value })} />

      <h4>When</h4>
      <p className="dr-hint">Faults to inject during the run. Leave empty to test with no failures.</p>
      {(t.faults ?? []).map((f, i) => {
        const node = services.find((n) => n.name === f.service);
        const kinds = node ? kindsFor(node.type) : [];
        return (
          <div key={i} className="dr-editor-card">
            <div className="dr-editor-row">
              <select
                value={f.service}
                onChange={(e) => {
                  const n = services.find((x) => x.name === e.target.value);
                  setFault(i, { service: e.target.value, kind: n ? kindsFor(n.type)[0] : f.kind });
                }}
              >
                {[...new Set(faultable.map((n) => n.type))].map((type) => (
                  <optgroup key={type} label={SERVICE_META[type].label}>
                    {faultable
                      .filter((n) => n.type === type)
                      .map((n) => (
                        <option key={n.id} value={n.name}>
                          {n.name}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
              <select value={f.kind} onChange={(e) => setFault(i, { kind: e.target.value as FaultRule["kind"] })}>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {FAULT_LABEL[k]}
                  </option>
                ))}
              </select>
              <button className="ghost dr-x" aria-label="Remove fault" onClick={() => set({ faults: (t.faults ?? []).filter((_, j) => j !== i) })}>
                ×
              </button>
            </div>
            <div className="dr-editor-grid">
              <div>
                <label>From (s)</label>
                <input type="number" min={0} step={0.5} placeholder="start" value={sec(f.fromMs)} onChange={(e) => setFault(i, { fromMs: ms(e.target.value) })} />
              </div>
              <div>
                <label>To (s)</label>
                <input type="number" min={0} step={0.5} placeholder="end" value={sec(f.toMs)} onChange={(e) => setFault(i, { toMs: ms(e.target.value) })} />
              </div>
              <div>
                <label>Calls (%)</label>
                <input type="number" min={1} max={100} placeholder="100" value={f.pct ?? ""} onChange={(e) => setFault(i, { pct: e.target.value === "" ? undefined : Math.min(100, Math.max(1, Number(e.target.value))) })} />
              </div>
              {f.kind === "slow" ? (
                <div>
                  <label>Slower ×</label>
                  <input type="number" min={1} max={100} placeholder="5" value={f.factor ?? ""} onChange={(e) => setFault(i, { factor: e.target.value === "" ? undefined : Math.max(1, Number(e.target.value)) })} />
                </div>
              ) : null}
            </div>
            <label>
              Only when the payload contains <span className="dr-muted">(optional)</span>
            </label>
            <input value={f.match ?? ""} placeholder='e.g. "amount": 0' onChange={(e) => setFault(i, { match: e.target.value || undefined })} />
            <div className="dr-field-hint">{describeFault(f)}</div>
          </div>
        );
      })}
      <button
        className="ghost dr-add"
        disabled={!faultable.length}
        onClick={() => {
          const n = faultable.find((x) => x.type === "dynamodb") ?? faultable[0];
          set({ faults: [...(t.faults ?? []), { service: n.name, kind: kindsFor(n.type)[0], fromMs: 0, toMs: 1000 }] });
        }}
      >
        + Add fault
      </button>

      <div className="dr-editor-toggle">
        <label className="dr-check">
          <input type="checkbox" checked={!!t.chaos && Object.values(t.chaos).some((v) => v)} onChange={(e) => set({ chaos: e.target.checked ? { duplicatePct: 50 } : undefined })} />
          Random chaos
        </label>
        <label className="dr-check">
          <input type="checkbox" checked={showInput} onChange={(e) => (setShowInput(e.target.checked), e.target.checked && !t.input && set({ input: {} }))} />
          Use different test input
        </label>
      </div>
      {t.chaos && Object.values(t.chaos).some((v) => v) ? (
        <div className="dr-editor-grid">
          {(
            [
              ["duplicatePct", "Duplicates (%)"],
              ["errorPct", "Failures (%)"],
              ["timeoutPct", "Timeouts (%)"],
              ["concurrencyCap", "Concurrency cap"],
            ] as const
          ).map(([k, l]) => (
            <div key={k}>
              <label>{l}</label>
              <input type="number" min={0} max={k === "concurrencyCap" ? 1000 : 100} value={t.chaos?.[k] ?? 0} onChange={(e) => set({ chaos: { ...t.chaos, [k]: Math.max(0, Number(e.target.value) || 0) } })} />
            </div>
          ))}
        </div>
      ) : null}
      {showInput ? (
        <div className="dr-editor-card">
          <label>Send to</label>
          <select value={t.input?.target ?? ""} onChange={(e) => set({ input: { ...t.input, target: e.target.value || undefined } })}>
            <option value="">Same as the Run tab</option>
            {injectable.map((n) => (
              <option key={n.id} value={n.name}>
                {SERVICE_META[n.type].label}: {n.name}
              </option>
            ))}
          </select>
          <label>
            Message <span className="dr-muted">(empty = same as the Run tab)</span>
          </label>
          <textarea className="dr-code" rows={3} value={t.input?.payload ?? ""} onChange={(e) => set({ input: { ...t.input, payload: e.target.value || undefined } })} />
          <div className="dr-editor-grid">
            <div>
              <label>How many</label>
              <input type="number" min={1} max={200} placeholder="same" value={t.input?.count ?? ""} onChange={(e) => set({ input: { ...t.input, count: e.target.value === "" ? undefined : Number(e.target.value) } })} />
            </div>
            <div>
              <label>Every (ms)</label>
              <input type="number" min={0} placeholder="same" value={t.input?.intervalMs ?? ""} onChange={(e) => set({ input: { ...t.input, intervalMs: e.target.value === "" ? undefined : Number(e.target.value) } })} />
            </div>
          </div>
        </div>
      ) : null}

      <h4>Then</h4>
      <p className="dr-hint">Every check must hold when the run ends. "Inputs" means the number of test messages sent.</p>
      {t.checks.map((c, i) => {
        const info = METRIC_INFO[c.metric];
        const scoped = services.filter((n) => info.types.includes(n.type));
        return (
          <div key={i} className="dr-editor-card">
            <div className="dr-editor-row">
              <select value={c.metric} onChange={(e) => setCheck(i, { metric: e.target.value as Check["metric"], service: undefined, keyPrefix: undefined, status: undefined })}>
                {CHECK_METRICS.map((m) => (
                  <option key={m} value={m}>
                    {METRIC_INFO[m].label}
                  </option>
                ))}
              </select>
              <select value={c.service ?? ""} onChange={(e) => setCheck(i, { service: e.target.value || undefined })}>
                <option value="">in all services</option>
                {scoped.map((n) => (
                  <option key={n.id} value={n.name}>
                    in {n.name}
                  </option>
                ))}
              </select>
              <button className="ghost dr-x" aria-label="Remove check" disabled={t.checks.length === 1} onClick={() => set({ checks: t.checks.filter((_, j) => j !== i) })}>
                ×
              </button>
            </div>
            <div className="dr-editor-row">
              <select className="dr-op" value={c.op} onChange={(e) => setCheck(i, { op: e.target.value as Check["op"] })}>
                {CHECK_OPS.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
              <select className="dr-op-kind" value={c.value === "inputs" ? "inputs" : "n"} onChange={(e) => setCheck(i, { value: e.target.value === "inputs" ? "inputs" : 0 })}>
                <option value="n">a number</option>
                <option value="inputs">the number of inputs</option>
              </select>
              {c.value !== "inputs" ? <input type="number" className="dr-op-n" value={c.value} onChange={(e) => setCheck(i, { value: Number(e.target.value) || 0 })} /> : null}
            </div>
            {info.prefix ? <input value={c.keyPrefix ?? ""} placeholder="Only keys starting with… (optional)" onChange={(e) => setCheck(i, { keyPrefix: e.target.value || undefined })} /> : null}
            {info.status ? <input value={c.status ?? ""} placeholder="Only status… e.g. 200 or 5xx (optional)" onChange={(e) => setCheck(i, { status: e.target.value || undefined })} /> : null}
            <div className="dr-field-hint">{describeCheck(c)}</div>
          </div>
        );
      })}
      <button className="ghost dr-add" onClick={() => set({ checks: [...t.checks, blankCheck()] })}>
        + Add check
      </button>
      <label className="dr-check">
        <input type="checkbox" checked={t.mustSettle !== false} onChange={(e) => set({ mustSettle: e.target.checked ? undefined : false })} />
        The run must settle (fails on endless retries or loops)
      </label>

      {problems.length && t.title.trim() ? (
        <ul className="dr-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <div className="dr-editor-actions">
        <button disabled={problems.length > 0} onClick={() => onSave({ ...draft, createdBy: initial?.createdBy ?? "user" })}>
          {initial ? "Save changes" : "Add test"}
        </button>
        <button className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

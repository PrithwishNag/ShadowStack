import { patternError } from "./sim/eventPattern";
import { useState } from "react";
import { DEFAULT_DYNAMO, DEFAULT_LAMBDA, DEFAULT_SQS, SERVICE_META, type ServiceNode } from "./model";
import type { InvocationView, NodeView } from "./view";
import { ServiceIcon } from "./canvas";

const pretty = (v: unknown) => {
  if (typeof v === "string") {
    try {
      return JSON.stringify(JSON.parse(v), null, 2);
    } catch {
      return v;
    }
  }
  return JSON.stringify(v, null, 2);
};

function Num({ label, value, min, max, onChange, suffix }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void; suffix?: string }) {
  return (
    <div>
      <label>
        {label}
        {suffix ? <span className="dr-muted"> ({suffix})</span> : null}
      </label>
      <input type="number" value={value} min={min} max={max} onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || min)))} />
    </div>
  );
}

function Expand({ head, children, tone }: { head: React.ReactNode; children: React.ReactNode; tone?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`dr-row ${tone ?? ""} ${open ? "open" : ""}`}>
      <button className="dr-row-head" onClick={() => setOpen((o) => !o)}>
        <span className="dr-caret">{open ? "▾" : "▸"}</span>
        {head}
      </button>
      {open ? <div className="dr-row-body">{children}</div> : null}
    </div>
  );
}

function Invocation({ inv }: { inv: InvocationView }) {
  const tone = inv.status === "ok" ? "ok" : inv.status === "running" ? "run" : "error";
  const icon = { ok: "✓", running: "…", error: "✗", timeout: "✗" }[inv.status];
  return (
    <Expand
      tone={tone}
      head={
        <>
          <span className="dr-st">{icon}</span>
          <span className="dr-grow">{inv.trigger}{inv.attempt > 1 ? ` · retry ${inv.attempt - 1}` : ""}</span>
          <span className="dr-muted">{inv.durationMs !== undefined ? `${inv.durationMs} ms` : "running"} · t={(inv.t / 1000).toFixed(2)}s</span>
        </>
      }
    >
      <div className="dr-k">Input event</div>
      <pre>{pretty(inv.event)}</pre>
      {inv.logs.length ? (
        <>
          <div className="dr-k">Logs</div>
          <pre className="dr-logs">{inv.logs.join("\n")}</pre>
        </>
      ) : null}
      {inv.error ? (
        <>
          <div className="dr-k">Error</div>
          <pre className="dr-err">{inv.error}</pre>
        </>
      ) : inv.status === "ok" ? (
        <>
          <div className="dr-k">Returned</div>
          <pre>{pretty(inv.output ?? null)}</pre>
        </>
      ) : null}
    </Expand>
  );
}

export function Inspector({
  node,
  view,
  onChange,
  onDelete,
  onUseAsInput,
  isInput,
  targets = [],
}: {
  /** For an EventBridge bus: the services its rules deliver to. */
  targets?: ServiceNode[];
  node: ServiceNode;
  view?: NodeView;
  onChange: (n: ServiceNode) => void;
  onDelete: () => void;
  onUseAsInput: () => void;
  isInput: boolean;
}) {
  const meta = SERVICE_META[node.type];
  const sqs = node.config.sqs ?? DEFAULT_SQS;
  const fn = node.config.lambda ?? DEFAULT_LAMBDA;
  const ddb = node.config.dynamodb ?? DEFAULT_DYNAMO;
  const set = (config: ServiceNode["config"]) => onChange({ ...node, config: { ...node.config, ...config } });

  return (
    <div className="dr-panel">
      <div className="dr-insp-head">
        <ServiceIcon type={node.type} size={36} />
        <div className="dr-grow">
          <input className="dr-name-input" value={node.name} onChange={(e) => onChange({ ...node, name: e.target.value.replace(/\s+/g, "-") })} />
          <div className="dr-muted">{meta.label}</div>
        </div>
      </div>
      {meta.injectable ? (
        <button className={isInput ? "ghost" : ""} onClick={onUseAsInput} disabled={isInput}>
          {isInput ? "Test input goes here" : "Send test input here"}
        </button>
      ) : null}

      {node.type === "sqs" ? (
        <>
          <div className="dr-grid3">
            <Num label="Batch size" value={sqs.batchSize} min={1} max={10} onChange={(batchSize) => set({ sqs: { ...sqs, batchSize } })} />
            <Num label="Visibility" suffix="s" value={sqs.visibilityTimeoutSec} min={1} max={900} onChange={(visibilityTimeoutSec) => set({ sqs: { ...sqs, visibilityTimeoutSec } })} />
            <Num label="Max receives" value={sqs.maxReceiveCount} min={1} max={10} onChange={(maxReceiveCount) => set({ sqs: { ...sqs, maxReceiveCount } })} />
          </div>
          <p className="dr-hint">Connect this queue to another queue to use it as the dead-letter queue. Messages move there after “max receives” failed attempts.</p>
          <h4>Messages</h4>
          {view && view.messages.size ? (
            [...view.messages.values()].reverse().map((m) => (
              <Expand
                key={m.uid}
                tone={m.state === "dlq" ? "error" : m.state === "deleted" ? "ok" : m.state === "inflight" ? "run" : ""}
                head={
                  <>
                    <span className="dr-grow">
                      {m.messageId}
                      {m.duplicate ? <span className="dr-tag warn">duplicate</span> : null}
                    </span>
                    <span className={`dr-tag st-${m.state}`}>{m.state === "deleted" ? "processed" : m.state === "dlq" ? "→ DLQ" : m.state === "inflight" ? "in flight" : "waiting"}</span>
                    <span className="dr-muted">×{m.receiveCount}</span>
                  </>
                }
              >
                <pre>{pretty(m.body)}</pre>
              </Expand>
            ))
          ) : (
            <p className="dr-muted">No messages yet.</p>
          )}
        </>
      ) : null}

      {node.type === "lambda" ? (
        <>
          <label>Handler code</label>
          <textarea
            className="dr-code"
            spellCheck={false}
            rows={14}
            value={fn.code}
            onChange={(e) => set({ lambda: { ...fn, code: e.target.value } })}
            onKeyDown={(e) => {
              if (e.key !== "Tab") return;
              e.preventDefault();
              const t = e.currentTarget;
              const { selectionStart: a, selectionEnd: b } = t;
              const code = fn.code.slice(0, a) + "  " + fn.code.slice(b);
              set({ lambda: { ...fn, code } });
              requestAnimationFrame(() => t.setSelectionRange(a + 2, a + 2));
            }}
          />
          <p className="dr-hint">
            <code>ctx.s3.put(key, body)</code> · <code>ctx.s3.get(key)</code> · <code>ctx.dynamo.put(item, {"{ ifNotExists }"})</code> · <code>ctx.dynamo.get(key)</code> · <code>ctx.sqs.send(body)</code> ·{" "}
            <code>ctx.sns.publish(msg)</code> · <code>ctx.events.put(entry)</code>. A Lambda can only reach services it's connected to. Runs sandboxed in your browser with no network access.
          </p>
          <div className="dr-grid2">
            <Num label="Timeout" suffix="s" value={fn.timeoutSec} min={1} max={900} onChange={(timeoutSec) => set({ lambda: { ...fn, timeoutSec } })} />
            <Num label="Concurrency" value={fn.concurrency} min={1} max={1000} onChange={(concurrency) => set({ lambda: { ...fn, concurrency } })} />
            <Num label="Run time" suffix="ms" value={fn.durationMs} min={1} max={60000} onChange={(durationMs) => set({ lambda: { ...fn, durationMs } })} />
            <Num label="Memory" suffix="MB" value={fn.memoryMb ?? 128} min={128} max={10240} onChange={(memoryMb) => set({ lambda: { ...fn, memoryMb } })} />
          </div>
          <h4>Invocations</h4>
          {view && view.invocations.size ? (
            [...view.invocations.values()].reverse().map((inv) => <Invocation key={inv.invId} inv={inv} />)
          ) : (
            <p className="dr-muted">Not invoked yet.</p>
          )}
        </>
      ) : null}

      {node.type === "s3" ? (
        <>
          <h4>Objects</h4>
          {view && view.objects.size ? (
            [...view.objects.values()]
              .sort((a, b) => a.key.localeCompare(b.key))
              .map((o) => (
                <Expand
                  key={o.key}
                  tone={o.writes > 1 ? "warn" : "ok"}
                  head={
                    <>
                      <span className="dr-grow">{o.key}</span>
                      {o.writes > 1 ? <span className="dr-tag warn">written ×{o.writes}</span> : null}
                      <span className="dr-muted">{o.body.length} B</span>
                    </>
                  }
                >
                  <pre>{pretty(o.body)}</pre>
                </Expand>
              ))
          ) : (
            <p className="dr-muted">Bucket is empty.</p>
          )}
        </>
      ) : null}

      {node.type === "dynamodb" ? (
        <>
          <label>Partition key</label>
          <input value={ddb.partitionKey} onChange={(e) => set({ dynamodb: { partitionKey: e.target.value.trim() || "id" } })} />
          <h4>
            Items {view?.conditionFailures ? <span className="dr-tag warn">{view.conditionFailures} conditional writes rejected</span> : null}
          </h4>
          {view && view.items.size ? (
            [...view.items.entries()].map(([k, it]) => (
              <Expand
                key={k}
                tone={it.writes > 1 ? "warn" : "ok"}
                head={
                  <>
                    <span className="dr-grow">
                      {ddb.partitionKey} = {k}
                    </span>
                    {it.writes > 1 ? <span className="dr-tag warn">written ×{it.writes}</span> : null}
                  </>
                }
              >
                <pre>{pretty(it.item)}</pre>
              </Expand>
            ))
          ) : (
            <p className="dr-muted">Table is empty.</p>
          )}
        </>
      ) : null}

      {node.type === "sns" ? (
        <>
          <p className="dr-hint">Every subscriber (SQS queue or Lambda) connected to this topic gets its own copy of each message.</p>
          <h4>Published</h4>
          {view?.published.length ? (
            view.published
              .slice()
              .reverse()
              .map((p) => (
                <Expand key={p.messageId} head={<span className="dr-grow">{p.messageId}</span>}>
                  <pre>{pretty(p.body)}</pre>
                </Expand>
              ))
          ) : (
            <p className="dr-muted">Nothing published yet.</p>
          )}
        </>
      ) : null}

      {node.type === "eventbridge" ? (
        <>
          <p className="dr-hint">
            Each connection from this bus is a rule. An event goes to a target only if it matches that rule's pattern; an empty pattern (<code>{"{}"}</code>) matches every event. Lambdas send events with <code>ctx.events.put({"{ source, \"detail-type\", detail }"})</code>.
          </p>
          <h4>Rules</h4>
          {targets.length ? (
            targets.map((t) => {
              const text = node.config.eventbridge?.rules[t.id] ?? "";
              const err = patternError(text);
              return (
                <div key={t.id} className="dr-rule">
                  <label>
                    → {t.name} <span className="dr-muted">({SERVICE_META[t.type].label})</span>
                  </label>
                  <textarea
                    className="dr-code"
                    rows={3}
                    spellCheck={false}
                    placeholder='{} matches every event, e.g. { "detail-type": ["OrderPlaced"] }'
                    value={text}
                    onChange={(e) => set({ eventbridge: { rules: { ...(node.config.eventbridge?.rules ?? {}), [t.id]: e.target.value } } })}
                  />
                  {err ? <div className="dr-rule-err">{err}</div> : null}
                </div>
              );
            })
          ) : (
            <p className="dr-muted">Connect this bus to a Lambda, queue or topic to add a rule.</p>
          )}
          <h4>
            Events received{view?.unmatched ? <span className="dr-tag warn">{view.unmatched} matched no rule</span> : null}
          </h4>
          {view?.published.length ? (
            view.published
              .slice()
              .reverse()
              .map((p) => (
                <Expand key={p.messageId} head={<span className="dr-grow">{p.messageId}</span>}>
                  <pre>{pretty(p.body)}</pre>
                </Expand>
              ))
          ) : (
            <p className="dr-muted">No events yet.</p>
          )}
        </>
      ) : null}

      {node.type === "apigw" ? (
        <>
          <p className="dr-hint">Connected to a Lambda: proxy integration (waits for the response). Connected to SQS/SNS: fire-and-forget, returns the MessageId.</p>
          <h4>Requests</h4>
          {view && view.requests.size ? (
            [...view.requests.values()].reverse().map((r) => (
              <Expand
                key={r.reqId}
                tone={!r.status ? "run" : r.status < 400 ? "ok" : "error"}
                head={
                  <>
                    <span className="dr-grow">POST {r.reqId}</span>
                    <span className={`dr-tag ${r.status && r.status >= 400 ? "err" : ""}`}>{r.status ?? "…"}</span>
                  </>
                }
              >
                <div className="dr-k">Request body</div>
                <pre>{pretty(r.body)}</pre>
                {r.response !== undefined ? (
                  <>
                    <div className="dr-k">Response</div>
                    <pre>{pretty(r.response)}</pre>
                  </>
                ) : null}
              </Expand>
            ))
          ) : (
            <p className="dr-muted">No requests yet.</p>
          )}
        </>
      ) : null}

      <button className="danger ghost dr-del" onClick={onDelete}>
        Delete {meta.label}
      </button>
    </div>
  );
}

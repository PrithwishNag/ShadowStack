import { patternError } from "./sim/eventPattern";
import { useState } from "react";
import {
  ALARM_FOR,
  ALARM_LABEL,
  ALARM_METRICS,
  DEFAULT_ALARM,
  DEFAULT_COGNITO,
  DEFAULT_DYNAMO,
  DEFAULT_FIREHOSE,
  DEFAULT_KINESIS,
  DEFAULT_LAMBDA,
  DEFAULT_RDS,
  DEFAULT_SERVER,
  DEFAULT_SFN,
  DEFAULT_SQS,
  SERVICE_META,
  isCompute,
  isServer,
  type ServiceNode,
} from "./model";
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
  sources = [],
}: {
  /** Services this one connects to (EventBridge rule targets, Step Functions steps). */
  targets?: ServiceNode[];
  /** Services connected to this one (what an alarm watches). */
  sources?: ServiceNode[];
  node: ServiceNode;
  view?: NodeView;
  onChange: (n: ServiceNode) => void;
  onDelete: () => void;
  onUseAsInput: () => void;
  isInput: boolean;
}) {
  const meta = SERVICE_META[node.type];
  const sqs = node.config.sqs ?? DEFAULT_SQS;
  const fn = node.config.lambda ?? (isServer(node.type) ? DEFAULT_SERVER : DEFAULT_LAMBDA);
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
          <label className="dr-check">
            <input type="checkbox" checked={!!sqs.fifo} onChange={(e) => set({ sqs: { ...sqs, fifo: e.target.checked || undefined } })} /> FIFO queue
          </label>
          <p className="dr-hint">
            Connect this queue to another queue to use it as the dead-letter queue. Messages move there after “max receives” failed attempts.
            {sqs.fifo ? (
              <>
                {" "}
                FIFO: delivered in order per message group (a <code>groupId</code> field in the body, or <code>ctx.sqs.send(body, {"{ groupId }"})</code>), never duplicated, and the same body sent twice within 5 minutes is dropped. A failing message holds up the rest of its group.
              </>
            ) : null}
          </p>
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

      {isCompute(node.type) ? (
        <>
          {node.type !== "lambda" ? (
            <p className="dr-hint">
              {node.type === "ec2" ? "Always-on instances" : "Fargate tasks"} running your handler for each request from an API or load balancer, or each message from a queue. Capacity is instances × workers; when every worker is busy, requests wait (up to 5× capacity, then 503). Billed per hour whether busy or not.
            </p>
          ) : null}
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
          <details className="dr-sdk">
            <summary>What your code can call</summary>
            <ul>
              <li>
                <code>ctx.s3.put(key, body)</code> · <code>ctx.s3.get(key)</code>
              </li>
              <li>
                <code>ctx.dynamo.put(item, {"{ ifNotExists }"})</code> · <code>ctx.dynamo.get(key)</code>
              </li>
              <li>
                <code>ctx.sqs.send(body)</code> · <code>ctx.sns.publish(msg)</code> · <code>ctx.events.put(entry)</code>
              </li>
              <li>
                <code>ctx.sfn.start(input)</code> · <code>ctx.kinesis.put(data, {"{ partitionKey }"})</code> · <code>ctx.firehose.put(record)</code>
              </li>
              <li>
                <code>ctx.rds.insert(table, row)</code> · <code>ctx.rds.update(table, id, patch)</code> · <code>ctx.rds.select(table, where)</code>
              </li>
              <li>
                <code>ctx.cache.get(key)</code> · <code>ctx.cache.set(key, value, {"{ ttlSec }"})</code> · <code>ctx.secrets.get(name)</code>
              </li>
              <li>
                <code>ctx.ses.send({"{ to, subject, body }"})</code>
              </li>
            </ul>
            With several services of one kind connected, name the one you mean, e.g. <code>{"{ bucket: \"invoices\" }"}</code> or <code>{"{ db: \"orders-db\" }"}</code>.
          </details>
          <p className="dr-hint">Your code can only reach services it's connected to. It runs sandboxed in your browser with no network access.</p>
          <div className="dr-grid2">
            <Num label="Timeout" suffix="s" value={fn.timeoutSec} min={1} max={900} onChange={(timeoutSec) => set({ lambda: { ...fn, timeoutSec } })} />
            {isServer(node.type) ? (
              <>
                <Num label={node.type === "ec2" ? "Instances" : "Tasks"} value={fn.instances ?? 1} min={1} max={50} onChange={(instances) => set({ lambda: { ...fn, instances } })} />
                <Num label="Workers each" value={fn.concurrency} min={1} max={64} onChange={(concurrency) => set({ lambda: { ...fn, concurrency } })} />
              </>
            ) : (
              <Num label="Concurrency" value={fn.concurrency} min={1} max={1000} onChange={(concurrency) => set({ lambda: { ...fn, concurrency } })} />
            )}
            <Num label="Run time" suffix="ms" value={fn.durationMs} min={1} max={60000} onChange={(durationMs) => set({ lambda: { ...fn, durationMs } })} />
            {node.type === "lambda" ? <Num label="Memory" suffix="MB" value={fn.memoryMb ?? 128} min={128} max={10240} onChange={(memoryMb) => set({ lambda: { ...fn, memoryMb } })} /> : null}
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
          <p className="dr-hint">Connect this table to a Lambda to turn on its stream: the Lambda gets an INSERT or MODIFY record for every write, in order. A failing batch is retried 3 times, then skipped.</p>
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

      {node.type === "apigw" || node.type === "alb" ? (
        <>
          <p className="dr-hint">
            {node.type === "apigw"
              ? "Connected to a Lambda, EC2 or ECS: waits for the response. Connected to SQS, SNS, EventBridge, Step Functions or Kinesis: fire-and-forget, returns an id. "
              : "Spreads requests round-robin across its targets (Lambda, EC2, ECS) and waits for the response: 502 when the target fails, 504 when it times out, 503 when it's overloaded. "}
            Connect a Cognito user pool to it to require sign-in.
          </p>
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

      <MoreServices node={node} view={view} set={set} targets={targets} sources={sources} />

      <button className="danger ghost dr-del" onClick={onDelete}>
        Delete {meta.label}
      </button>
    </div>
  );
}

const shortTime = (t: number) => `t=${(t / 1000).toFixed(2)}s`;

/** Config and run state for the services beyond the original seven. */
function MoreServices({ node, view, set, targets, sources }: { node: ServiceNode; view?: NodeView; set: (c: ServiceNode["config"]) => void; targets: ServiceNode[]; sources: ServiceNode[] }) {
  if (node.type === "stepfunctions") {
    const cfg = node.config.stepfunctions ?? DEFAULT_SFN;
    const lambdas = targets.filter((t) => t.type === "lambda");
    const rank = (id: string) => (cfg.order.indexOf(id) < 0 ? cfg.order.length + lambdas.findIndex((l) => l.id === id) : cfg.order.indexOf(id));
    const steps = [...lambdas].sort((a, b) => rank(a.id) - rank(b.id));
    const move = (i: number, d: number) => {
      const ids = steps.map((x) => x.id);
      [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
      set({ stepfunctions: { ...cfg, order: ids } });
    };
    const xs = [...(view?.executions.values() ?? [])].reverse();
    return (
      <>
        <p className="dr-hint">Runs its connected Lambdas one after another, passing each one's return value to the next. A failing step is retried with backoff (1 s, 2 s, 4 s…); when the retries run out, the execution fails.</p>
        <h4>Steps</h4>
        {steps.length ? (
          <ol className="dr-steps">
            {steps.map((st, i) => (
              <li key={st.id}>
                <span className="dr-grow">{st.name}</span>
                <button className="dr-small ghost" disabled={i === 0} onClick={() => move(i, -1)} title="Move up">
                  ↑
                </button>
                <button className="dr-small ghost" disabled={i === steps.length - 1} onClick={() => move(i, 1)} title="Move down">
                  ↓
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <p className="dr-muted">Connect this state machine to Lambdas to add steps.</p>
        )}
        <div className="dr-grid2">
          <Num label="Retries per step" value={cfg.retries} min={0} max={6} onChange={(retries) => set({ stepfunctions: { ...cfg, retries } })} />
        </div>
        <h4>Executions</h4>
        {xs.length ? (
          xs.map((x) => (
            <Expand
              key={x.execId}
              tone={x.status === "succeeded" ? "ok" : x.status === "failed" ? "error" : "run"}
              head={
                <>
                  <span className="dr-st">{x.status === "succeeded" ? "✓" : x.status === "failed" ? "✗" : "…"}</span>
                  <span className="dr-grow">{x.execId}</span>
                  <span className="dr-muted">{shortTime(x.t)}</span>
                </>
              }
            >
              <div className="dr-k">Started by</div>
              <pre>{x.source}</pre>
              <div className="dr-k">Input</div>
              <pre>{pretty(x.input)}</pre>
              {x.error ? (
                <>
                  <div className="dr-k">Error</div>
                  <pre className="dr-err">{x.error}</pre>
                </>
              ) : x.status === "succeeded" ? (
                <>
                  <div className="dr-k">Output</div>
                  <pre>{pretty(x.output ?? null)}</pre>
                </>
              ) : null}
            </Expand>
          ))
        ) : (
          <p className="dr-muted">No executions yet.</p>
        )}
      </>
    );
  }

  if (node.type === "kinesis") {
    const cfg = node.config.kinesis ?? DEFAULT_KINESIS;
    const recs = [...(view?.records.values() ?? [])];
    return (
      <>
        <div className="dr-grid3">
          <Num label="Shards" value={cfg.shards} min={1} max={16} onChange={(shards) => set({ kinesis: { ...cfg, shards } })} />
          <Num label="Batch size" value={cfg.batchSize} min={1} max={100} onChange={(batchSize) => set({ kinesis: { ...cfg, batchSize } })} />
          <Num label="Retries" value={cfg.maxRetries} min={0} max={10} onChange={(maxRetries) => set({ kinesis: { ...cfg, maxRetries } })} />
        </div>
        <p className="dr-hint">
          Records go to a shard by partition key and are read in order, one batch per shard at a time. A failing batch is retried and blocks its shard; after the retries it is skipped and lost. Handlers read <code>atob(record.kinesis.data)</code>.
        </p>
        <h4>Records</h4>
        {recs.length ? (
          recs
            .slice(-60)
            .reverse()
            .map((r) => (
              <Expand
                key={r.seq}
                tone={r.state === "done" ? "ok" : r.state === "skipped" ? "error" : r.state === "processing" ? "run" : ""}
                head={
                  <>
                    <span className="dr-grow">
                      #{r.seq} <span className="dr-muted">shard {r.shard} · key {r.key}</span>
                    </span>
                    <span className={`dr-tag ${r.state === "skipped" ? "err" : ""}`}>{r.state === "done" ? "processed" : r.state}</span>
                    {r.attempts > 1 ? <span className="dr-muted">×{r.attempts}</span> : null}
                  </>
                }
              >
                <pre>{pretty(r.data)}</pre>
              </Expand>
            ))
        ) : (
          <p className="dr-muted">No records yet.</p>
        )}
      </>
    );
  }

  if (node.type === "firehose") {
    const cfg = node.config.firehose ?? DEFAULT_FIREHOSE;
    return (
      <>
        <div className="dr-grid2">
          <Num label="Buffer" suffix="records" value={cfg.bufferRecords} min={1} max={500} onChange={(bufferRecords) => set({ firehose: { ...cfg, bufferRecords } })} />
          <Num label="Or after" suffix="s" value={cfg.bufferSeconds} min={1} max={900} onChange={(bufferSeconds) => set({ firehose: { ...cfg, bufferSeconds } })} />
        </div>
        <label>S3 key prefix</label>
        <input value={cfg.prefix} onChange={(e) => set({ firehose: { ...cfg, prefix: e.target.value } })} />
        <p className="dr-hint">Collects records and writes them to the connected S3 bucket as one file (one record per line) when the buffer fills or the time runs out, whichever comes first.</p>
        <h4>Now</h4>
        <p>
          {view?.buffered ?? 0} buffered · {view?.files ?? 0} file{view?.files === 1 ? "" : "s"} delivered
        </p>
      </>
    );
  }

  if (node.type === "ses") {
    const mails = [...(view?.emails ?? [])].reverse();
    return (
      <>
        <p className="dr-hint">
          Sends email from code: <code>ctx.ses.send({"{ to, subject, body }"})</code>. Nothing leaves your browser; emails land in the outbox below.
        </p>
        <h4>Outbox</h4>
        {mails.length ? (
          mails.map((m, i) => (
            <Expand
              key={i}
              tone="ok"
              head={
                <>
                  <span className="dr-grow">{m.subject}</span>
                  <span className="dr-muted">{m.to}</span>
                </>
              }
            >
              <pre>{m.body || "(no body)"}</pre>
            </Expand>
          ))
        ) : (
          <p className="dr-muted">No emails sent yet.</p>
        )}
      </>
    );
  }

  if (node.type === "rds") {
    const cfg = node.config.rds ?? DEFAULT_RDS;
    const rows = [...(view?.rows.entries() ?? [])];
    return (
      <>
        <div className="dr-grid2">
          <Num label="Max connections" value={cfg.maxConnections} min={1} max={5000} onChange={(maxConnections) => set({ rds: { ...cfg, maxConnections } })} />
        </div>
        <label className="dr-check">
          <input type="checkbox" checked={cfg.proxy} onChange={(e) => set({ rds: { ...cfg, proxy: e.target.checked } })} /> Use RDS Proxy (pools connections)
        </label>
        <p className="dr-hint">Without a proxy, every invocation that touches the database holds a connection until it ends. More concurrent invocations than connections means “too many clients” errors. Rows need an <code>id</code>; inserting the same id twice fails.</p>
        <h4>
          Connections{" "}
          {view?.dbErrors ? <span className="dr-tag err">{view.dbErrors} refused</span> : null}
        </h4>
        <p>{cfg.proxy ? "Pooled by the proxy." : `${view?.connections ?? 0} open now · peak ${view?.peakConnections ?? 0} of ${cfg.maxConnections}`}</p>
        <h4>Rows</h4>
        {rows.length ? (
          rows.map(([k, r]) => (
            <Expand
              key={k}
              tone={r.writes > 1 ? "warn" : "ok"}
              head={
                <>
                  <span className="dr-grow">{k}</span>
                  {r.writes > 1 ? <span className="dr-tag warn">written ×{r.writes}</span> : null}
                </>
              }
            >
              <pre>{pretty(r.row)}</pre>
            </Expand>
          ))
        ) : (
          <p className="dr-muted">No rows yet.</p>
        )}
      </>
    );
  }

  if (node.type === "elasticache") {
    const keys = [...(view?.cacheKeys ?? [])];
    return (
      <>
        <p className="dr-hint">
          An in-memory key-value cache: <code>ctx.cache.get(key)</code> returns <code>null</code> on a miss; <code>ctx.cache.set(key, value, {"{ ttlSec }"})</code> stores a value that expires after the TTL.
        </p>
        <h4>Hits and misses</h4>
        <p>
          {view?.cacheHits ?? 0} hits · {view?.cacheMisses ?? 0} misses
          {view && view.cacheHits + view.cacheMisses ? ` · ${Math.round((100 * view.cacheHits) / (view.cacheHits + view.cacheMisses))}% hit rate` : ""}
        </p>
        <h4>Keys</h4>
        {keys.length ? <p className="dr-keys">{keys.join(" · ")}</p> : <p className="dr-muted">Empty.</p>}
      </>
    );
  }

  if (node.type === "secrets") {
    const secrets = node.config.secrets?.secrets ?? {};
    const entries = Object.entries(secrets);
    const write = (next: [string, string][]) => set({ secrets: { secrets: Object.fromEntries(next.filter(([k]) => k)) } });
    return (
      <>
        <p className="dr-hint">
          Code reads these with <code>ctx.secrets.get(name)</code>. Use made-up values: this is a simulator, and a shared link includes them.
        </p>
        <h4>Secrets</h4>
        {entries.map(([k, v], i) => (
          <div key={i} className="dr-kv">
            <input value={k} aria-label="Secret name" onChange={(e) => write(entries.map((x, j) => (j === i ? [e.target.value.trim(), x[1]] : x)))} />
            <input value={v} aria-label="Value" onChange={(e) => write(entries.map((x, j) => (j === i ? [x[0], e.target.value] : x)))} />
            <button className="dr-x" title="Remove" onClick={() => write(entries.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        ))}
        <button className="dr-add" onClick={() => write([...entries, [`secret-${entries.length + 1}`, "example"]])}>
          + Add a secret
        </button>
        <p className="dr-muted">{view?.reads ?? 0} reads this run.</p>
      </>
    );
  }

  if (node.type === "cloudwatch") {
    const cfg = node.config.alarm ?? DEFAULT_ALARM;
    const watched = sources[0];
    const metrics = ALARM_METRICS.filter((m) => !watched || ALARM_FOR[m].includes(watched.type));
    return (
      <>
        <p className="dr-hint">
          {watched ? (
            <>
              Watches <b>{watched.name}</b>.{" "}
            </>
          ) : (
            "Connect a service to this alarm to watch it. "
          )}
          Goes into ALARM when the metric reaches the threshold during a run, and notifies every SNS topic it's connected to.
        </p>
        <label>Metric</label>
        <select value={cfg.metric} onChange={(e) => set({ alarm: { ...cfg, metric: e.target.value as typeof cfg.metric } })}>
          {(metrics.includes(cfg.metric) ? metrics : [cfg.metric, ...metrics]).map((m) => (
            <option key={m} value={m}>
              {ALARM_LABEL[m]}
            </option>
          ))}
        </select>
        <div className="dr-grid2">
          <Num label="Threshold" value={cfg.threshold} min={1} max={10000} onChange={(threshold) => set({ alarm: { ...cfg, threshold } })} />
        </div>
        <h4>State</h4>
        {view?.alarm ? (
          <p className="dr-alarm-on">
            In ALARM since {shortTime(view.alarm.t)}: {view.alarm.reason}
          </p>
        ) : (
          <p className="dr-muted">OK</p>
        )}
      </>
    );
  }

  if (node.type === "cognito") {
    const users = (node.config.cognito ?? DEFAULT_COGNITO).users;
    const write = (next: typeof users) => set({ cognito: { users: next } });
    return (
      <>
        <p className="dr-hint">
          Connect this user pool to an API Gateway or load balancer to require sign-in. A request passes only when its body has the <code>token</code> of a user below (a stand-in for the Authorization header); others get 401 and never reach your code. Your code sees{" "}
          <code>event.requestContext.authorizer.claims.username</code>.
        </p>
        <h4>Users</h4>
        {users.map((u, i) => (
          <div key={i} className="dr-kv">
            <input value={u.username} aria-label="Username" onChange={(e) => write(users.map((x, j) => (j === i ? { ...x, username: e.target.value } : x)))} />
            <input value={u.token} aria-label="Token" onChange={(e) => write(users.map((x, j) => (j === i ? { ...x, token: e.target.value.trim() } : x)))} />
            <button className="dr-x" title="Remove" onClick={() => write(users.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        ))}
        <button className="dr-add" onClick={() => write([...users, { username: `user${users.length + 1}`, token: `token-user${users.length + 1}` }])}>
          + Add a user
        </button>
        <p className="dr-muted">
          {view?.authOk ?? 0} signed in · {view?.authDenied ?? 0} rejected this run.
        </p>
      </>
    );
  }
  return null;
}

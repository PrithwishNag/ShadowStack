import type { SimEvent, RunStats } from "./sim/events";

export interface MsgView {
  uid: string;
  messageId: string;
  body: string;
  state: "visible" | "inflight" | "deleted" | "dlq";
  receiveCount: number;
  duplicate: boolean;
}
export interface InvocationView {
  invId: string;
  t: number;
  trigger: string;
  attempt: number;
  event: unknown;
  status: "running" | "ok" | "error" | "timeout";
  output?: unknown;
  error?: string;
  logs: string[];
  durationMs?: number;
}
export interface ObjectView {
  key: string;
  body: string;
  writes: number;
  t: number;
}
export interface RequestView {
  reqId: string;
  body: string;
  status?: number;
  response?: string;
}

export interface NodeView {
  messages: Map<string, MsgView>;
  invocations: Map<string, InvocationView>;
  objects: Map<string, ObjectView>;
  items: Map<string, { item: Record<string, unknown>; writes: number }>;
  conditionFailures: number;
  published: { messageId: string; body: string }[];
  requests: Map<string, RequestView>;
  throttles: number;
  dropped: number;
  unmatched: number;
  lastActiveT: number;
}

export interface LogLine {
  t: number;
  nodeId: string;
  text: string;
  tone: "info" | "ok" | "warn" | "error";
}

export interface RunView {
  t: number;
  nodes: Record<string, NodeView>;
  edges: Record<string, { count: number; lastT: number }>;
  log: LogLine[];
  stats?: RunStats;
  finished: boolean;
  problems: string[];
}

const blank = (): NodeView => ({
  messages: new Map(),
  invocations: new Map(),
  objects: new Map(),
  items: new Map(),
  conditionFailures: 0,
  published: [],
  requests: new Map(),
  throttles: 0,
  dropped: 0,
  unmatched: 0,
  lastActiveT: -1e9,
});

const clip = (s: string, n = 80) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Folds events[0..upto) into the state the canvas and inspectors show. */
export function reduce(events: SimEvent[], upto: number, names: Record<string, string>): RunView {
  const v: RunView = { t: 0, nodes: {}, edges: {}, log: [], finished: false, problems: [] };
  const node = (id: string) => (v.nodes[id] ??= blank());
  const name = (id: string) => names[id] ?? id;
  const log = (t: number, nodeId: string, text: string, tone: LogLine["tone"] = "info") => v.log.push({ t, nodeId, text, tone });

  for (let i = 0; i < Math.min(upto, events.length); i++) {
    const e = events[i];
    v.t = e.t;
    switch (e.type) {
      case "inject":
        node(e.nodeId).lastActiveT = e.t;
        log(e.t, e.nodeId, `Test input ${e.label} → ${name(e.nodeId)}`);
        break;
      case "enqueue": {
        const n = node(e.nodeId);
        n.messages.set(e.uid, { uid: e.uid, messageId: e.messageId, body: e.body, state: "visible", receiveCount: 0, duplicate: !!e.duplicate });
        n.lastActiveT = e.t;
        log(e.t, e.nodeId, `${name(e.nodeId)} received ${e.messageId}${e.duplicate ? " (duplicate copy)" : ""}`, e.duplicate ? "warn" : "info");
        break;
      }
      case "receive": {
        const n = node(e.nodeId);
        for (const uid of e.uids) {
          const m = n.messages.get(uid);
          if (m) {
            m.state = "inflight";
            m.receiveCount++;
          }
        }
        n.lastActiveT = e.t;
        break;
      }
      case "visible": {
        const m = node(e.nodeId).messages.get(e.uid);
        if (m) m.state = "visible";
        log(e.t, e.nodeId, `${m?.messageId ?? e.uid} is visible again in ${name(e.nodeId)} (receive count ${e.receiveCount})`, "warn");
        break;
      }
      case "delete": {
        const m = node(e.nodeId).messages.get(e.uid);
        if (m) m.state = "deleted";
        break;
      }
      case "to_dlq": {
        const m = node(e.nodeId).messages.get(e.uid);
        if (m) m.state = "dlq";
        log(e.t, e.nodeId, `${m?.messageId ?? e.uid} moved to DLQ ${name(e.dlqId)} after ${e.receiveCount} receives`, "error");
        break;
      }
      case "publish": {
        const n = node(e.nodeId);
        n.published.push({ messageId: e.messageId, body: e.body });
        n.lastActiveT = e.t;
        log(e.t, e.nodeId, `${name(e.nodeId)} published ${e.messageId}`);
        break;
      }
      case "invoke_start": {
        const n = node(e.nodeId);
        n.invocations.set(e.invId, { invId: e.invId, t: e.t, trigger: e.trigger, attempt: e.attempt, event: e.event, status: "running", logs: [] });
        n.lastActiveT = e.t;
        log(e.t, e.nodeId, `${name(e.nodeId)} invoked by ${e.trigger}${e.attempt > 1 ? ` (retry ${e.attempt - 1})` : ""}`);
        break;
      }
      case "invoke_end": {
        const n = node(e.nodeId);
        const inv = n.invocations.get(e.invId);
        if (inv) Object.assign(inv, { status: e.status, output: e.output, error: e.error, logs: e.logs, durationMs: e.durationMs });
        n.lastActiveT = e.t;
        if (e.status === "ok") log(e.t, e.nodeId, `${name(e.nodeId)} succeeded in ${e.durationMs} ms`, "ok");
        else log(e.t, e.nodeId, `${name(e.nodeId)} ${e.status === "timeout" ? "timed out" : "failed"}: ${clip(e.error ?? "")}`, "error");
        break;
      }
      case "throttle":
        node(e.nodeId).throttles++;
        log(e.t, e.nodeId, `${name(e.nodeId)}: ${e.detail}`, "warn");
        break;
      case "s3_put": {
        const n = node(e.nodeId);
        const prev = n.objects.get(e.key);
        n.objects.set(e.key, { key: e.key, body: e.body, writes: (prev?.writes ?? 0) + 1, t: e.t });
        n.lastActiveT = e.t;
        log(e.t, e.nodeId, `${name(e.nodeId)}: ${e.overwrite ? "overwrote" : "stored"} ${e.key}`, e.overwrite ? "warn" : "ok");
        break;
      }
      case "ddb_put": {
        const n = node(e.nodeId);
        n.lastActiveT = e.t;
        if (e.conditionFailed) {
          n.conditionFailures++;
          log(e.t, e.nodeId, `${name(e.nodeId)}: conditional write rejected for ${e.key} (already exists)`, "warn");
        } else {
          const prev = n.items.get(e.key);
          n.items.set(e.key, { item: e.item, writes: (prev?.writes ?? 0) + 1 });
          log(e.t, e.nodeId, `${name(e.nodeId)}: ${prev ? "overwrote" : "put"} item ${e.key}`, prev ? "warn" : "ok");
        }
        break;
      }
      case "api_request": {
        const n = node(e.nodeId);
        n.requests.set(e.reqId, { reqId: e.reqId, body: e.body });
        n.lastActiveT = e.t;
        log(e.t, e.nodeId, `POST ${name(e.nodeId)} (${e.reqId})`);
        break;
      }
      case "api_response": {
        const r = node(e.nodeId).requests.get(e.reqId);
        if (r) Object.assign(r, { status: e.status, response: e.body });
        log(e.t, e.nodeId, `${name(e.nodeId)} responded ${e.status} to ${e.reqId}`, e.status < 400 ? "ok" : "error");
        break;
      }
      case "flow": {
        const ed = (v.edges[e.edgeId] ??= { count: 0, lastT: -1e9 });
        ed.count++;
        ed.lastT = e.t;
        break;
      }
      case "dropped":
        if (e.nodeId) node(e.nodeId).dropped++;
        else v.problems.push(e.detail);
        log(e.t, e.nodeId, e.detail, "error");
        break;
      case "unmatched":
        node(e.nodeId).unmatched++;
        log(e.t, e.nodeId, `${name(e.nodeId)}: event ${e.messageId} matched no rule`, "warn");
        break;
      case "rejected":
        log(e.t, e.nodeId, `${name(e.nodeId)} rejected a request: ${e.detail}`, "error");
        break;
      case "chaos":
        log(e.t, e.nodeId, `Chaos: ${e.detail}`, "warn");
        break;
      case "run_end":
        v.stats = e.stats;
        v.finished = true;
        if (e.reason !== "done") log(e.t, "", e.reason === "time_limit" ? "Stopped: simulated time limit reached (something is still retrying)" : "Stopped: event limit reached (runaway loop?)", "warn");
        break;
    }
  }
  return v;
}

export function nodeSummary(type: string, n: NodeView | undefined): { text: string; tone?: "warn" | "error" | "ok" } | null {
  if (!n) return null;
  if (type === "sqs") {
    const ms = [...n.messages.values()];
    const waiting = ms.filter((m) => m.state === "visible").length;
    const flight = ms.filter((m) => m.state === "inflight").length;
    const dlq = ms.filter((m) => m.state === "dlq").length;
    const done = ms.filter((m) => m.state === "deleted").length;
    const parts = [`${waiting} waiting`, `${flight} in flight`];
    if (done) parts.push(`${done} done`);
    if (dlq) parts.push(`${dlq} → DLQ`);
    return { text: parts.join(" · "), tone: dlq ? "error" : undefined };
  }
  if (type === "lambda") {
    const inv = [...n.invocations.values()];
    const running = inv.filter((i) => i.status === "running").length;
    const ok = inv.filter((i) => i.status === "ok").length;
    const bad = inv.filter((i) => i.status === "error" || i.status === "timeout").length;
    const parts = [`${running} running`, `✓ ${ok}`];
    if (bad) parts.push(`✗ ${bad}`);
    if (n.throttles) parts.push(`${n.throttles} throttled`);
    if (n.dropped) parts.push(`${n.dropped} lost`);
    return { text: parts.join(" · "), tone: n.dropped ? "error" : bad ? "warn" : ok ? "ok" : undefined };
  }
  if (type === "s3") {
    const objs = [...n.objects.values()];
    const over = objs.filter((o) => o.writes > 1).length;
    return { text: `${objs.length} object${objs.length === 1 ? "" : "s"}${over ? ` · ${over} overwritten` : ""}`, tone: over ? "warn" : objs.length ? "ok" : undefined };
  }
  if (type === "dynamodb") {
    return { text: `${n.items.size} item${n.items.size === 1 ? "" : "s"}${n.conditionFailures ? ` · ${n.conditionFailures} dup rejected` : ""}`, tone: n.items.size ? "ok" : undefined };
  }
  if (type === "sns") return { text: `${n.published.length} published` };
  if (type === "eventbridge") return { text: `${n.published.length} event${n.published.length === 1 ? "" : "s"}${n.unmatched ? ` · ${n.unmatched} unmatched` : ""}`, tone: n.unmatched ? "warn" : n.published.length ? "ok" : undefined };
  if (type === "apigw") {
    const rs = [...n.requests.values()];
    const last = rs.filter((r) => r.status).at(-1);
    return { text: `${rs.length} request${rs.length === 1 ? "" : "s"}${last ? ` · last ${last.status}` : ""}`, tone: last && last.status! >= 400 ? "error" : last ? "ok" : undefined };
  }
  return null;
}

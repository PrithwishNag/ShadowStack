import type { Architecture, Chaos, Connection, FaultRule, Injection, ServiceNode, ServiceType } from "../model";
import { matchesPattern } from "./eventPattern";
import { DEFAULT_DYNAMO, DEFAULT_LAMBDA, DEFAULT_SQS, NO_CHAOS, connectionKind, validate } from "../model";
import type { RunStats, SimEvent } from "./events";

// ---------------------------------------------------------------------------
// The Lambda runner executes real handler code. The browser uses a sandboxed
// Web Worker; tests use an in-process runner.
// ---------------------------------------------------------------------------

export type ServiceCall = (service: string, op: string, args: Record<string, unknown>) => Promise<unknown>;

export interface InvokeResult {
  status: "ok" | "error" | "timeout";
  output?: unknown;
  error?: string;
  logs: string[];
}

export interface LambdaRunner {
  invoke(fn: ServiceNode, event: unknown, invId: string, call: ServiceCall, wallTimeoutMs: number): Promise<InvokeResult>;
  dispose(): void;
}

export class SimError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

// ---------------------------------------------------------------------------

/** A custom-test fault, with the service resolved to its node id. */
export interface EngineFault extends Omit<FaultRule, "service"> {
  nodeId: string;
  label: string;
}

export interface SimLimits {
  maxVirtualMs: number;
  maxEvents: number;
}
export const DEFAULT_LIMITS: SimLimits = { maxVirtualMs: 10 * 60_000, maxEvents: 6000 };

const POLL_DELAY = 20; // ms between a message becoming visible and the poller picking it up
const NOTIFY_DELAY = 40; // S3 event notification / SNS delivery latency
const API_LATENCY = 15;
const ASYNC_RETRY_DELAYS = [1000, 2000]; // async invoke retries (real AWS: ~1 min, ~2 min; compressed)
const MAX_WALL_MS = 3000; // a handler that hangs in real time is killed after this

interface QueueMsg {
  uid: string;
  messageId: string;
  body: string;
  receiveCount: number;
  state: "visible" | "inflight" | "deleted" | "dlq";
  visibleAt: number;
  sentAt: number;
}

type Trigger =
  | { kind: "poll"; queueId: string; edgeId: string; uids: string[] }
  | { kind: "async"; source: string; attempt: number }
  | { kind: "sync"; apiId: string; reqId: string };

/**
 * Discrete-event simulation: tasks run in virtual-time order, so a whole run
 * (including retries 30 s apart) is computed in milliseconds, then animated.
 */
export async function simulate(
  arch: Architecture,
  injections: Injection[],
  chaos: Chaos = NO_CHAOS,
  runner: LambdaRunner,
  limits: SimLimits = DEFAULT_LIMITS,
  faults: EngineFault[] = [],
): Promise<SimEvent[]> {
  const events: SimEvent[] = [];
  const stats: RunStats = { invocations: 0, failures: 0, dlq: 0, dropped: 0, duplicates: 0, s3Writes: 0, ddbWrites: 0 };
  const byId = new Map(arch.nodes.map((n) => [n.id, n]));
  // Separate random streams so chaos outcomes don't shift when timing or ids change.
  const rand = mulberry32(chaos.seed); // chaos decisions
  const jitter = mulberry32(chaos.seed + 1); // durations and retry spacing
  const idRand = mulberry32(chaos.seed + 2); // {{uuid}} in payload templates
  const faultRand = mulberry32(chaos.seed + 3); // custom-test faults
  const json = (v: unknown) => {
    try {
      return typeof v === "string" ? v : JSON.stringify(v) ?? "";
    } catch {
      return "";
    }
  };
  const faultFor = (nodeId: string, kinds: readonly string[], t: number, payload: unknown) =>
    faults.find(
      (f) =>
        f.nodeId === nodeId &&
        kinds.includes(f.kind) &&
        (f.fromMs === undefined || t >= f.fromMs) &&
        (f.toMs === undefined || t < f.toMs) &&
        (!f.match || json(payload).replace(/\\"/g, '"').includes(f.match)) && // nested JSON bodies are escaped
        ((f.pct ?? 100) >= 100 || faultRand() * 100 < (f.pct ?? 100)),
    );
  let now = 0;
  let seq = 0;
  let idCounter = 0;
  const nextId = (p: string) => `${p}-${(++idCounter).toString().padStart(4, "0")}`;

  const emit = (e: SimEvent) => {
    events.push(e);
  };

  const problems = validate(arch);
  if (problems.length) {
    emit({ type: "dropped", t: 0, nodeId: "", detail: problems.join(" ") });
    emit({ type: "run_end", t: 0, reason: "done", stats });
    return events;
  }

  // ---- scheduler --------------------------------------------------------------
  type Task = { t: number; seq: number; fn: () => void | Promise<void> };
  const tasks: Task[] = [];
  const schedule = (t: number, fn: Task["fn"]) => {
    tasks.push({ t, seq: seq++, fn });
  };
  const popNext = () => {
    let best = 0;
    for (let i = 1; i < tasks.length; i++) {
      if (tasks[i].t < tasks[best].t || (tasks[i].t === tasks[best].t && tasks[i].seq < tasks[best].seq)) best = i;
    }
    return tasks.splice(best, 1)[0];
  };

  // ---- state ------------------------------------------------------------------
  const queues = new Map<string, QueueMsg[]>();
  const buckets = new Map<string, Map<string, string>>();
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const active = new Map<string, number>();
  const pollScheduled = new Set<string>();
  const lastEvent = new Map<string, unknown>(); // invocation id -> event, for async retries

  for (const n of arch.nodes) {
    if (n.type === "sqs") queues.set(n.id, []);
    if (n.type === "s3") buckets.set(n.id, new Map());
    if (n.type === "dynamodb") tables.set(n.id, new Map());
  }

  const outEdges = (id: string) => arch.edges.filter((e) => e.source === id);
  const edgeTo = (from: string, to: string) => arch.edges.find((e) => e.source === from && e.target === to);
  const sqsCfg = (n: ServiceNode) => n.config.sqs ?? DEFAULT_SQS;
  const fnCfg = (n: ServiceNode) => n.config.lambda ?? DEFAULT_LAMBDA;
  const limitOf = (n: ServiceNode) => {
    const c = fnCfg(n).concurrency;
    return chaos.concurrencyCap > 0 ? Math.min(c, chaos.concurrencyCap) : c;
  };
  const roll = (pct: number) => pct > 0 && rand() * 100 < pct;
  const flow = (edge: Connection | undefined, t = now) => edge && emit({ type: "flow", t, edgeId: edge.id });

  // ---- SQS --------------------------------------------------------------------
  function enqueue(queueId: string, body: string, t = now, messageId = nextId("msg")) {
    const q = queues.get(queueId)!;
    const add = (duplicate: boolean) => {
      const msg: QueueMsg = { uid: nextId("q"), messageId, body, receiveCount: 0, state: "visible", visibleAt: t, sentAt: t };
      q.push(msg);
      emit({ type: "enqueue", t, nodeId: queueId, uid: msg.uid, messageId, body, duplicate });
    };
    add(false);
    if (roll(chaos.duplicatePct)) {
      // Standard queues are at-least-once: the same message can be delivered twice.
      stats.duplicates++;
      emit({ type: "chaos", t, nodeId: queueId, detail: `Duplicate delivery of ${messageId}` });
      add(true);
    }
    wakeQueue(queueId, t);
    return messageId;
  }

  function wakeQueue(queueId: string, t = now) {
    for (const e of outEdges(queueId)) {
      const target = byId.get(e.target)!;
      if (target.type !== "lambda" || pollScheduled.has(e.id)) continue;
      pollScheduled.add(e.id);
      schedule(Math.max(t, now) + POLL_DELAY, () => {
        pollScheduled.delete(e.id);
        poll(queueId, e);
      });
    }
  }

  function poll(queueId: string, edge: Connection) {
    const queue = byId.get(queueId)!;
    const fn = byId.get(edge.target)!;
    const cfg = sqsCfg(queue);
    const q = queues.get(queueId)!;
    const dlqEdge = outEdges(queueId).find((e) => byId.get(e.target)?.type === "sqs");

    while ((active.get(fn.id) ?? 0) < limitOf(fn)) {
      const visible = q.filter((m) => m.state === "visible" && m.visibleAt <= now);
      if (!visible.length) return;
      const batch: QueueMsg[] = [];
      for (const m of visible) {
        if (batch.length >= cfg.batchSize) break;
        if (m.receiveCount >= cfg.maxReceiveCount && dlqEdge) {
          m.state = "dlq";
          stats.dlq++;
          emit({ type: "to_dlq", t: now, nodeId: queueId, uid: m.uid, dlqId: dlqEdge.target, receiveCount: m.receiveCount });
          flow(dlqEdge);
          enqueue(dlqEdge.target, m.body, now, m.messageId);
          continue;
        }
        m.state = "inflight";
        m.receiveCount++;
        m.visibleAt = now + cfg.visibilityTimeoutSec * 1000;
        batch.push(m);
        // After the visibility timeout, an undeleted message goes back on the queue.
        schedule(m.visibleAt, () => {
          if (m.state !== "inflight") return;
          m.state = "visible";
          emit({ type: "visible", t: now, nodeId: queueId, uid: m.uid, receiveCount: m.receiveCount });
          wakeQueue(queueId);
        });
      }
      if (!batch.length) continue;
      const invId = nextId("inv");
      emit({ type: "receive", t: now, nodeId: queueId, uids: batch.map((m) => m.uid), lambdaId: fn.id, invId });
      flow(edge);
      const event = {
        Records: batch.map((m) => ({
          messageId: m.messageId,
          receiptHandle: m.uid,
          body: m.body,
          attributes: { ApproximateReceiveCount: String(m.receiveCount), SentTimestamp: String(m.sentAt) },
          eventSource: "aws:sqs",
          eventSourceARN: `arn:aws:sqs:sim:000000000000:${queue.name}`,
        })),
      };
      startInvoke(fn, event, invId, { kind: "poll", queueId, edgeId: edge.id, uids: batch.map((m) => m.uid) });
    }
  }

  // ---- SNS --------------------------------------------------------------------
  function publish(topicId: string, message: string, t = now) {
    const messageId = nextId("sns");
    emit({ type: "publish", t, nodeId: topicId, messageId, body: message });
    for (const e of outEdges(topicId)) {
      const target = byId.get(e.target)!;
      const copies = roll(chaos.duplicatePct) ? 2 : 1;
      if (copies === 2) {
        stats.duplicates++;
        emit({ type: "chaos", t, nodeId: topicId, detail: `Duplicate delivery of ${messageId} to ${target.name}` });
      }
      for (let c = 0; c < copies; c++) {
        schedule(t + NOTIFY_DELAY, () => {
          flow(e);
          if (target.type === "sqs") enqueue(target.id, message);
          if (target.type === "lambda") {
            const event = { Records: [{ EventSource: "aws:sns", Sns: { MessageId: messageId, Message: message, TopicArn: `arn:aws:sns:sim:000000000000:${byId.get(topicId)!.name}` } }] };
            asyncInvoke(target, event, `SNS ${byId.get(topicId)!.name}`, 1);
          }
        });
      }
    }
    return messageId;
  }

  // ---- S3 ---------------------------------------------------------------------
  function s3Put(bucketId: string, key: string, body: string, invId?: string) {
    const b = buckets.get(bucketId)!;
    const overwrite = b.has(key);
    b.set(key, body);
    stats.s3Writes++;
    emit({ type: "s3_put", t: now, nodeId: bucketId, key, body, invId, overwrite });
    for (const e of outEdges(bucketId)) {
      const fn = byId.get(e.target)!;
      const copies = roll(chaos.duplicatePct) ? 2 : 1;
      if (copies === 2) {
        stats.duplicates++;
        emit({ type: "chaos", t: now, nodeId: bucketId, detail: `Duplicate event notification for ${key}` });
      }
      for (let c = 0; c < copies; c++) {
        schedule(now + NOTIFY_DELAY, () => {
          flow(e);
          const event = {
            Records: [
              {
                eventSource: "aws:s3",
                eventName: "ObjectCreated:Put",
                s3: { bucket: { name: byId.get(bucketId)!.name }, object: { key, size: body.length } },
              },
            ],
          };
          asyncInvoke(fn, event, `S3 ${byId.get(bucketId)!.name}`, 1);
        });
      }
    }
  }

  // ---- EventBridge ------------------------------------------------------------
  /** Returns the event id, or null when the entry is rejected (PutEvents MalformedDetail). */
  function putEvent(busId: string, raw: unknown, t = now): string | null {
    const bus = byId.get(busId)!;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      emit({ type: "rejected", t, nodeId: busId, detail: "MalformedDetail: an event must be a JSON object" });
      return null;
    }
    const e = raw as Record<string, unknown>;
    const hasEnvelope = "source" in e || "detail-type" in e || "detailType" in e;
    const id = nextId("evt");
    const envelope = {
      version: "0",
      id,
      "detail-type": String(e["detail-type"] ?? e.detailType ?? "Event"),
      source: String(e.source ?? "custom"),
      account: "000000000000",
      time: new Date(Date.UTC(2026, 0, 1) + t).toISOString(),
      region: "sim",
      resources: [],
      detail: hasEnvelope ? (e.detail ?? {}) : e,
    };
    const body = JSON.stringify(envelope);
    emit({ type: "publish", t, nodeId: busId, messageId: id, body });
    let matched = 0;
    for (const edge of outEdges(busId)) {
      const target = byId.get(edge.target)!;
      let pattern: unknown = null;
      try {
        pattern = JSON.parse(bus.config.eventbridge?.rules[target.id] || "{}");
      } catch {
        /* invalid pattern matches nothing */
      }
      if (!matchesPattern(pattern, envelope)) continue;
      matched++;
      const copies = roll(chaos.duplicatePct) ? 2 : 1;
      if (copies === 2) {
        stats.duplicates++;
        emit({ type: "chaos", t, nodeId: busId, detail: `Duplicate delivery of ${id} to ${target.name}` });
      }
      for (let c = 0; c < copies; c++) {
        schedule(t + NOTIFY_DELAY, () => {
          flow(edge);
          if (target.type === "sqs") enqueue(target.id, body);
          else if (target.type === "sns") publish(target.id, body);
          else if (target.type === "lambda") asyncInvoke(target, envelope, `EventBridge ${bus.name}`, 1);
        });
      }
    }
    if (!matched) emit({ type: "unmatched", t, nodeId: busId, messageId: id });
    return id;
  }

  // ---- Lambda -----------------------------------------------------------------
  function asyncInvoke(fn: ServiceNode, event: unknown, source: string, attempt: number) {
    if ((active.get(fn.id) ?? 0) >= limitOf(fn)) {
      emit({ type: "throttle", t: now, nodeId: fn.id, detail: `Throttled (concurrency ${limitOf(fn)}); retrying` });
      schedule(now + 200 + Math.floor(jitter() * 200), () => asyncInvoke(fn, event, source, attempt));
      return;
    }
    startInvoke(fn, event, nextId("inv"), { kind: "async", source, attempt });
  }

  function triggerLabel(tr: Trigger) {
    if (tr.kind === "poll") return `SQS ${byId.get(tr.queueId)!.name}`;
    if (tr.kind === "sync") return `API ${byId.get(tr.apiId)!.name}`;
    return tr.source;
  }

  function startInvoke(fn: ServiceNode, event: unknown, invId: string, trigger: Trigger) {
    active.set(fn.id, (active.get(fn.id) ?? 0) + 1);
    lastEvent.set(invId, event);
    stats.invocations++;
    const started = now;
    const attempt = trigger.kind === "async" ? trigger.attempt : 1;
    emit({ type: "invoke_start", t: started, nodeId: fn.id, invId, trigger: triggerLabel(trigger), event, attempt });

    // Run the handler now (virtual time `started`); it finishes at started + duration.
    schedule(started, async () => {
      const cfg = fnCfg(fn);
      let result: InvokeResult;
      let duration = Math.round(cfg.durationMs * (0.8 + jitter() * 0.4));

      const fault = faultFor(fn.id, ["error", "timeout", "slow", "unavailable"], started, event);
      if (fault?.kind === "slow") duration = Math.round(duration * (fault.factor ?? 5));
      if (fault && (fault.kind === "error" || fault.kind === "unavailable")) {
        result = { status: "error", error: `Injected fault: ${fault.label}`, logs: [] };
        emit({ type: "chaos", t: started, nodeId: fn.id, detail: `Fault in ${invId}: ${fault.label}` });
      } else if (fault?.kind === "timeout") {
        result = { status: "timeout", error: `Task timed out after ${cfg.timeoutSec.toFixed(2)} seconds`, logs: [] };
        duration = cfg.timeoutSec * 1000;
        emit({ type: "chaos", t: started, nodeId: fn.id, detail: `Fault in ${invId}: ${fault.label}` });
      } else if (roll(chaos.errorPct)) {
        result = { status: "error", error: "Chaos: injected failure (e.g. a downstream dependency is down)", logs: [] };
        emit({ type: "chaos", t: started, nodeId: fn.id, detail: `Injected failure in ${invId}` });
      } else if (roll(chaos.timeoutPct)) {
        result = { status: "timeout", error: `Task timed out after ${cfg.timeoutSec.toFixed(2)} seconds`, logs: [] };
        duration = cfg.timeoutSec * 1000;
        emit({ type: "chaos", t: started, nodeId: fn.id, detail: `Injected slowness in ${invId}` });
      } else {
        const callAt = started + Math.min(Math.round(duration * 0.6), cfg.timeoutSec * 1000 - 1);
        const call: ServiceCall = (service, op, args) => serviceCall(fn, invId, service, op, args, callAt);
        result = await runner.invoke(fn, event, invId, call, Math.min(MAX_WALL_MS, cfg.timeoutSec * 1000));
        if (result.status === "timeout") duration = cfg.timeoutSec * 1000;
      }
      // Running longer than the configured timeout is a timeout, whatever the handler did.
      if (duration > cfg.timeoutSec * 1000) {
        if (result.status === "ok") result = { ...result, status: "timeout", output: undefined, error: `Task timed out after ${cfg.timeoutSec.toFixed(2)} seconds` };
        duration = cfg.timeoutSec * 1000;
      }

      schedule(started + duration, () => finishInvoke(fn, invId, trigger, result, duration));
    });
  }

  function finishInvoke(fn: ServiceNode, invId: string, trigger: Trigger, result: InvokeResult, duration: number) {
    active.set(fn.id, (active.get(fn.id) ?? 1) - 1);
    if (result.status !== "ok") stats.failures++;
    emit({ type: "invoke_end", t: now, nodeId: fn.id, invId, status: result.status, output: result.output, error: result.error, logs: result.logs, durationMs: duration });

    if (trigger.kind === "poll") {
      const q = queues.get(trigger.queueId)!;
      const failedIds = new Set<string>();
      if (result.status === "ok") {
        // Partial batch response: { batchItemFailures: [{ itemIdentifier: messageId }] }
        const out = result.output as { batchItemFailures?: { itemIdentifier?: string }[] } | undefined;
        for (const f of out?.batchItemFailures ?? []) if (f.itemIdentifier) failedIds.add(f.itemIdentifier);
        for (const m of q) {
          if (trigger.uids.includes(m.uid) && m.state === "inflight" && !failedIds.has(m.messageId)) {
            m.state = "deleted";
            emit({ type: "delete", t: now, nodeId: trigger.queueId, uid: m.uid });
          }
        }
      }
      // Failed messages stay in flight until their visibility timeout expires.
      wakeQueue(trigger.queueId);
    }

    if (trigger.kind === "async" && result.status !== "ok") {
      const delay = ASYNC_RETRY_DELAYS[trigger.attempt - 1];
      if (delay !== undefined) {
        schedule(now + delay, () => asyncInvoke(fn, (lastEvent.get(invId) ?? {}) as unknown, trigger.source, trigger.attempt + 1));
      } else {
        stats.dropped++;
        emit({ type: "dropped", t: now, nodeId: fn.id, detail: `Event from ${trigger.source} discarded after ${trigger.attempt} attempts (no on-failure destination)` });
      }
    }

    if (trigger.kind === "sync") {
      let status = 200;
      let body: string;
      if (result.status !== "ok") {
        status = result.status === "timeout" ? 504 : 502;
        body = JSON.stringify({ message: result.status === "timeout" ? "Endpoint request timed out" : "Internal server error" });
      } else {
        const out = result.output as { statusCode?: number; body?: unknown } | null;
        if (out && typeof out === "object" && "statusCode" in out) {
          status = Number(out.statusCode) || 200;
          body = typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? null);
        } else body = JSON.stringify(out ?? null);
      }
      schedule(now + API_LATENCY, () => emit({ type: "api_response", t: now, nodeId: trigger.apiId, reqId: trigger.reqId, status, body }));
    }

    // Capacity freed up: let waiting queues deliver.
    for (const e of arch.edges) if (e.target === fn.id && byId.get(e.source)?.type === "sqs") wakeQueue(e.source);
  }

  // ---- SDK calls from handlers ---------------------------------------------------
  async function serviceCall(fn: ServiceNode, invId: string, service: string, op: string, args: Record<string, unknown>, t: number): Promise<unknown> {
    const type = service as ServiceType;
    const allowed = outEdges(fn.id)
      .map((e) => ({ e, n: byId.get(e.target)! }))
      .filter(({ n }) => n.type === type);
    const wanted = (args.bucket ?? args.table ?? args.queue ?? args.topic ?? args.bus) as string | undefined;
    const pick = wanted ? allowed.find(({ n }) => n.name === wanted) : allowed.length === 1 ? allowed[0] : undefined;
    if (!pick) {
      const what = { s3: "S3 bucket", dynamodb: "DynamoDB table", sqs: "SQS queue", sns: "SNS topic", eventbridge: "EventBridge bus" }[service] ?? service;
      if (!allowed.length) throw new SimError("AccessDenied", `${fn.name} is not connected to any ${what}. Draw a connection to grant access.`);
      if (wanted) throw new SimError("AccessDenied", `${fn.name} is not connected to ${what} "${wanted}".`);
      throw new SimError("ValidationError", `${fn.name} is connected to several ${what}s; pass { ${service === "s3" ? "bucket" : service === "dynamodb" ? "table" : service === "sqs" ? "queue" : service === "eventbridge" ? "bus" : "topic"}: "name" }.`);
    }
    const { e, n } = pick;
    const prevNow = now;
    now = t;
    try {
      const down = faultFor(n.id, ["unavailable"], t, args);
      if (down) {
        emit({ type: "chaos", t, nodeId: n.id, detail: `${n.name} unavailable to ${fn.name}: ${down.label}` });
        throw new SimError("ServiceUnavailable", `${n.name} is unavailable (injected fault: ${down.label})`);
      }
      if (service === "eventbridge" && op === "put") {
        flow(e);
        const eventId = putEvent(n.id, args.entry);
        return eventId ? { EventId: eventId, FailedEntryCount: 0 } : { FailedEntryCount: 1, ErrorCode: "MalformedDetail", ErrorMessage: "Detail is malformed." };
      }
      if (service === "s3" && op === "put") {
        flow(e);
        s3Put(n.id, String(args.key), String(args.body ?? ""), invId);
        return { ETag: `"${hash(String(args.body ?? ""))}"` };
      }
      if (service === "s3" && op === "get") {
        emit({ type: "read", t: now, nodeId: n.id, op: "s3_get", invId });
        const body = buckets.get(n.id)!.get(String(args.key));
        if (body === undefined) throw new SimError("NoSuchKey", `The specified key does not exist: ${args.key}`);
        return body;
      }
      if (service === "dynamodb" && op === "put") {
        const pk = (n.config.dynamodb ?? DEFAULT_DYNAMO).partitionKey;
        const item = args.item as Record<string, unknown>;
        if (!item || item[pk] === undefined) throw new SimError("ValidationException", `Item is missing the partition key "${pk}".`);
        const key = String(item[pk]);
        const table = tables.get(n.id)!;
        flow(e);
        stats.ddbWrites++;
        if (args.ifNotExists && table.has(key)) {
          emit({ type: "ddb_put", t: now, nodeId: n.id, key, item, invId, conditionFailed: true });
          throw new SimError("ConditionalCheckFailedException", `The conditional request failed: ${pk}=${key} already exists`);
        }
        table.set(key, structuredClone(item));
        emit({ type: "ddb_put", t: now, nodeId: n.id, key, item, invId, conditionFailed: false });
        return {};
      }
      if (service === "dynamodb" && op === "get") {
        emit({ type: "read", t: now, nodeId: n.id, op: "ddb_get", invId });
        return tables.get(n.id)!.get(String(args.key)) ?? null;
      }
      if (service === "sqs" && op === "send") {
        flow(e);
        return { MessageId: enqueue(n.id, String(args.body ?? "")) };
      }
      if (service === "sns" && op === "publish") {
        flow(e);
        return { MessageId: publish(n.id, String(args.message ?? "")) };
      }
      throw new SimError("UnknownOperation", `${service}.${op} is not supported by the simulator.`);
    } finally {
      now = prevNow;
    }
  }

  // ---- inputs -------------------------------------------------------------------
  function render(template: string, i: number) {
    return template.replaceAll("{{i}}", String(i + 1)).replace(/\{\{uuid\}\}/g, () => uuid(idRand));
  }

  function inject(inj: Injection, i: number) {
    const node = byId.get(inj.nodeId);
    if (!node) return;
    const payload = render(inj.payload, i);
    emit({ type: "inject", t: now, nodeId: node.id, label: inj.label ?? `#${i + 1}` });
    if (node.type === "sqs") enqueue(node.id, payload);
    else if (node.type === "sns") publish(node.id, payload);
    else if (node.type === "s3") s3Put(node.id, render(inj.key || "uploads/{{i}}.json", i), payload);
    else if (node.type === "lambda") asyncInvoke(node, parseMaybe(payload), "Test event", 1);
    else if (node.type === "eventbridge") putEvent(node.id, parseMaybe(payload));
    else if (node.type === "apigw") {
      const reqId = nextId("req");
      emit({ type: "api_request", t: now, nodeId: node.id, reqId, body: payload });
      for (const e of outEdges(node.id)) {
        const target = byId.get(e.target)!;
        const kind = connectionKind(node.type, target.type);
        schedule(now + API_LATENCY, () => {
          flow(e);
          if (kind === "api-sync") {
            const event = { httpMethod: "POST", path: "/", headers: { "content-type": "application/json" }, body: payload, requestContext: { requestId: reqId } };
            if ((active.get(target.id) ?? 0) >= limitOf(target)) {
              emit({ type: "throttle", t: now, nodeId: target.id, detail: "Throttled: API returned 429" });
              emit({ type: "api_response", t: now, nodeId: node.id, reqId, status: 429, body: JSON.stringify({ message: "Too Many Requests" }) });
              return;
            }
            startInvoke(target, event, nextId("inv"), { kind: "sync", apiId: node.id, reqId });
          } else if (target.type === "sqs") {
            const id = enqueue(target.id, payload);
            emit({ type: "api_response", t: now + API_LATENCY, nodeId: node.id, reqId, status: 200, body: JSON.stringify({ MessageId: id }) });
          } else if (target.type === "sns") {
            const id = publish(target.id, payload);
            emit({ type: "api_response", t: now + API_LATENCY, nodeId: node.id, reqId, status: 200, body: JSON.stringify({ MessageId: id }) });
          } else if (target.type === "eventbridge") {
            const id = putEvent(target.id, parseMaybe(payload));
            emit({ type: "api_response", t: now + API_LATENCY, nodeId: node.id, reqId, status: id ? 200 : 400, body: JSON.stringify(id ? { EventId: id } : { message: "MalformedDetail" }) });
          }
        });
      }
    }
  }

  for (const inj of injections) {
    for (let i = 0; i < Math.max(1, Math.min(inj.count, 200)); i++) schedule((inj.offsetMs ?? 0) + i * inj.intervalMs, () => inject(inj, i));
  }

  // ---- main loop ----------------------------------------------------------------
  let reason: "done" | "time_limit" | "event_limit" = "done";
  try {
    while (tasks.length) {
      const task = popNext();
      if (task.t > limits.maxVirtualMs) {
        reason = "time_limit";
        break;
      }
      if (events.length > limits.maxEvents) {
        reason = "event_limit";
        break;
      }
      now = Math.max(now, task.t);
      await task.fn();
    }
  } finally {
    runner.dispose();
  }

  events.sort((a, b) => a.t - b.t);
  emit({ type: "run_end", t: events.length ? events[events.length - 1].t : 0, reason, stats });
  return events;
}

// ---------------------------------------------------------------------------

function parseMaybe(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuid(rand: () => number) {
  const h = () => Math.floor(rand() * 16).toString(16);
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => (c === "x" ? h() : ((parseInt(h(), 16) & 0x3) | 0x8).toString(16)));
}

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}

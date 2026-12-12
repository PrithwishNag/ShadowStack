import type { AlarmMetric, Architecture, Chaos, Connection, FaultRule, Injection, ServiceNode, ServiceType } from "../model";
import { matchesPattern } from "./eventPattern";
import {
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
  NO_CHAOS,
  SERVICE_META,
  connectionKind,
  isCompute,
  isServer,
  validate,
} from "../model";
import type { RunStats, SimEvent } from "./events";

// ---------------------------------------------------------------------------
// The runner executes real handler code (Lambda, EC2, ECS). The browser uses a
// sandboxed Web Worker; tests use an in-process runner.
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
const FIFO_DEDUP_MS = 5 * 60_000;
const BACKLOG_FACTOR = 5; // a server queues up to 5× its workers before refusing requests
const ALARM_DELAY = 1000; // CloudWatch evaluates periodically; compressed

/** The option that picks which connected service an SDK call goes to. */
const PICK_KEY: Record<string, string> = {
  s3: "bucket",
  dynamodb: "table",
  sqs: "queue",
  sns: "topic",
  eventbridge: "bus",
  stepfunctions: "stateMachine",
  kinesis: "stream",
  firehose: "stream",
  ses: "identity",
  rds: "db",
  elasticache: "cluster",
  secrets: "store",
};

interface QueueMsg {
  uid: string;
  messageId: string;
  body: string;
  receiveCount: number;
  state: "visible" | "inflight" | "deleted" | "dlq";
  visibleAt: number;
  sentAt: number;
  group?: string;
}

interface StreamRec {
  seq: string;
  shard: number;
  key: string;
  data: string;
  t: number;
  ddb?: { eventName: "INSERT" | "MODIFY"; keys: Record<string, unknown>; newImage: Record<string, unknown>; oldImage?: Record<string, unknown> };
}

interface Iterator {
  key: string;
  streamId: string;
  edge: Connection;
  fnId: string;
  shard: number;
  pos: number;
  busy: number; // records in the batch being processed (0 = idle)
  attempt: number;
  scheduled: boolean;
}

interface Execution {
  id: string;
  smId: string;
  data: unknown;
  step: number;
  attempt: number;
  transitions: number;
}

type Trigger =
  | { kind: "poll"; queueId: string; edgeId: string; uids: string[] }
  | { kind: "async"; source: string; attempt: number }
  | { kind: "sync"; apiId: string; reqId: string; alb: boolean }
  | { kind: "step"; execId: string; attempt: number }
  | { kind: "stream"; key: string; attempt: number };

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

  // ---- CloudWatch alarms watch the event stream ---------------------------------
  const alarms = arch.nodes
    .filter((n) => n.type === "cloudwatch")
    .map((n) => {
      const watch = arch.edges.find((e) => e.target === n.id);
      return { node: n, watch, cfg: n.config.alarm ?? DEFAULT_ALARM, value: 0, fired: false };
    });
  const counts = (m: AlarmMetric, e: SimEvent) =>
    (m === "errors" && e.type === "invoke_end" && e.status !== "ok") ||
    (m === "throttles" && e.type === "throttle") ||
    (m === "5xx" && e.type === "api_response" && e.status >= 500) ||
    (m === "messages" && e.type === "enqueue") ||
    (m === "failed_executions" && e.type === "sfn_end" && e.status === "failed") ||
    (m === "lost" && e.type === "dropped");

  const emit = (e: SimEvent) => {
    events.push(e);
    if (!alarms.length || !("nodeId" in e)) return;
    for (const a of alarms) {
      if (a.fired || !a.watch || a.watch.source !== e.nodeId || !counts(a.cfg.metric, e)) continue;
      a.value++;
      if (a.value < Math.max(1, a.cfg.threshold)) continue;
      a.fired = true;
      const at = e.t + ALARM_DELAY;
      const reason = `Threshold crossed: ${a.value} ${a.cfg.metric.replace(/_/g, " ")} (threshold ${a.cfg.threshold})`;
      schedule(at, () => {
        flow(a.watch);
        emit({ type: "alarm", t: now, nodeId: a.node.id, value: a.value, reason });
        for (const out of outEdges(a.node.id)) {
          if (byId.get(out.target)?.type !== "sns") continue;
          flow(out);
          publish(out.target, JSON.stringify({ AlarmName: a.node.name, NewStateValue: "ALARM", NewStateReason: reason, StateChangeTime: new Date(Date.UTC(2026, 0, 1) + now).toISOString() }));
        }
      });
    }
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
  function schedule(t: number, fn: Task["fn"]) {
    tasks.push({ t, seq: seq++, fn });
  }
  const popNext = () => {
    let best = 0;
    for (let i = 1; i < tasks.length; i++) {
      if (tasks[i].t < tasks[best].t || (tasks[i].t === tasks[best].t && tasks[i].seq < tasks[best].seq)) best = i;
    }
    return tasks.splice(best, 1)[0];
  };

  // ---- state ------------------------------------------------------------------
  const queues = new Map<string, QueueMsg[]>();
  const dedup = new Map<string, Map<string, number>>();
  const buckets = new Map<string, Map<string, string>>();
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const active = new Map<string, number>();
  const pollScheduled = new Set<string>();
  const lastEvent = new Map<string, unknown>(); // invocation id -> event, for async retries
  const backlog = new Map<string, (() => void)[]>(); // server id -> waiting requests
  const streams = new Map<string, StreamRec[][]>(); // Kinesis / DynamoDB stream -> shards
  const iterators = new Map<string, Iterator>();
  const executions = new Map<string, Execution>();
  const firehoses = new Map<string, { buf: string[]; gen: number; files: number }>();
  const rdsRows = new Map<string, Map<string, Record<string, unknown>>>();
  const rdsConns = new Map<string, Set<string>>();
  const caches = new Map<string, Map<string, { v: unknown; exp?: number }>>();
  const rr = new Map<string, number>(); // load balancer round-robin position
  let streamSeq = 0;

  const outEdges = (id: string) => arch.edges.filter((e) => e.source === id);
  for (const n of arch.nodes) {
    if (n.type === "sqs") {
      queues.set(n.id, []);
      dedup.set(n.id, new Map());
    }
    if (n.type === "s3") buckets.set(n.id, new Map());
    if (n.type === "dynamodb") tables.set(n.id, new Map());
    if (n.type === "firehose") firehoses.set(n.id, { buf: [], gen: 0, files: 0 });
    if (n.type === "rds") {
      rdsRows.set(n.id, new Map());
      rdsConns.set(n.id, new Set());
    }
    if (n.type === "elasticache") caches.set(n.id, new Map());
    const streamEdges = outEdges(n.id).filter((e) => connectionKind(n.type, byId.get(e.target)?.type ?? "s3") === "stream");
    if (n.type === "kinesis" || streamEdges.length) {
      const shardCount = n.type === "kinesis" ? Math.max(1, Math.min(16, (n.config.kinesis ?? DEFAULT_KINESIS).shards)) : 1;
      streams.set(
        n.id,
        Array.from({ length: shardCount }, () => []),
      );
      for (const e of streamEdges) {
        for (let s = 0; s < shardCount; s++) {
          const key = `${e.id}:${s}`;
          iterators.set(key, { key, streamId: n.id, edge: e, fnId: e.target, shard: s, pos: 0, busy: 0, attempt: 1, scheduled: false });
        }
      }
    }
  }

  const sqsCfg = (n: ServiceNode) => n.config.sqs ?? DEFAULT_SQS;
  const fnCfg = (n: ServiceNode) => n.config.lambda ?? (isServer(n.type) ? DEFAULT_SERVER : DEFAULT_LAMBDA);
  const streamCfg = (n: ServiceNode) => n.config.kinesis ?? DEFAULT_KINESIS;
  /** Concurrent invocations: Lambda concurrency, or workers × instances for a server. */
  const limitOf = (n: ServiceNode) => {
    const c = fnCfg(n);
    if (isServer(n.type)) return Math.max(1, c.concurrency) * Math.max(1, c.instances ?? 1);
    return chaos.concurrencyCap > 0 ? Math.min(c.concurrency, chaos.concurrencyCap) : c.concurrency;
  };
  const busy = (n: ServiceNode) => (active.get(n.id) ?? 0) >= limitOf(n);
  const roll = (pct: number) => pct > 0 && rand() * 100 < pct;
  function flow(edge: Connection | undefined, t = now) {
    if (edge) emit({ type: "flow", t, edgeId: edge.id });
  }
  const clock = (t: number) => new Date(Date.UTC(2026, 0, 1) + t).toISOString();

  // ---- SQS --------------------------------------------------------------------
  function groupOf(body: string) {
    const v = parseMaybe(body) as { groupId?: unknown } | null;
    return v && typeof v === "object" && v.groupId !== undefined ? String(v.groupId) : "default";
  }

  function enqueue(queueId: string, body: string, t = now, messageId = nextId("msg"), opts: { group?: string; dedupId?: string; redrive?: boolean } = {}) {
    const q = queues.get(queueId)!;
    const fifo = !!sqsCfg(byId.get(queueId)!).fifo;
    if (fifo && !opts.redrive) {
      // Content-based deduplication: the same body (or dedup id) within 5 minutes is accepted but not delivered again.
      const id = opts.dedupId ?? hash(body);
      const seen = dedup.get(queueId)!;
      const prev = seen.get(id);
      if (prev !== undefined && t - prev < FIFO_DEDUP_MS) {
        emit({ type: "deduped", t, nodeId: queueId, messageId });
        return messageId;
      }
      seen.set(id, t);
    }
    const group = fifo ? (opts.group ?? groupOf(body)) : undefined;
    const add = (duplicate: boolean) => {
      const msg: QueueMsg = { uid: nextId("q"), messageId, body, receiveCount: 0, state: "visible", visibleAt: t, sentAt: t, group };
      q.push(msg);
      emit({ type: "enqueue", t, nodeId: queueId, uid: msg.uid, messageId, body, duplicate });
    };
    add(false);
    if (!fifo && roll(chaos.duplicatePct)) {
      // Standard queues are at-least-once: the same message can be delivered twice. FIFO queues are exactly-once.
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
      if (!isCompute(target.type) || pollScheduled.has(e.id)) continue;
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

    while (!busy(fn)) {
      let visible = q.filter((m) => m.state === "visible" && m.visibleAt <= now);
      if (cfg.fifo) {
        // FIFO: one batch per message group at a time, in order. A message in flight blocks the rest of its group.
        const blocked = new Set(q.filter((m) => m.state === "inflight").map((m) => m.group));
        const firstOfGroup = new Map<string | undefined, QueueMsg>();
        for (const m of q) if ((m.state === "visible" || m.state === "inflight") && !firstOfGroup.has(m.group)) firstOfGroup.set(m.group, m);
        visible = visible.filter((m) => !blocked.has(m.group));
        const head = visible.find((m) => firstOfGroup.get(m.group) === m && m.visibleAt <= now);
        visible = head ? visible.filter((m) => m.group === head.group) : [];
      }
      if (!visible.length) return;
      const batch: QueueMsg[] = [];
      for (const m of visible) {
        if (batch.length >= cfg.batchSize) break;
        if (m.receiveCount >= cfg.maxReceiveCount && dlqEdge) {
          m.state = "dlq";
          stats.dlq++;
          emit({ type: "to_dlq", t: now, nodeId: queueId, uid: m.uid, dlqId: dlqEdge.target, receiveCount: m.receiveCount });
          flow(dlqEdge);
          enqueue(dlqEdge.target, m.body, now, m.messageId, { redrive: true, group: m.group });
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
          attributes: { ApproximateReceiveCount: String(m.receiveCount), SentTimestamp: String(m.sentAt), ...(m.group ? { MessageGroupId: m.group } : {}) },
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
      time: clock(t),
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
          else if (target.type === "stepfunctions") startExecution(target.id, envelope, `EventBridge ${bus.name}`);
          else if (target.type === "kinesis") streamPut(target.id, body, id);
          else if (target.type === "firehose") firehosePut(target.id, body);
        });
      }
    }
    if (!matched) emit({ type: "unmatched", t, nodeId: busId, messageId: id });
    return id;
  }

  // ---- Step Functions -----------------------------------------------------------
  function stepsOf(smId: string) {
    const sm = byId.get(smId)!;
    const order = (sm.config.stepfunctions ?? DEFAULT_SFN).order ?? [];
    const edges = outEdges(smId).filter((e) => byId.get(e.target)?.type === "lambda");
    const rank = (e: Connection) => {
      const i = order.indexOf(e.target);
      return i < 0 ? order.length + edges.indexOf(e) : i;
    };
    return [...edges].sort((a, b) => rank(a) - rank(b));
  }

  function startExecution(smId: string, input: unknown, source: string): string {
    const id = nextId("exec");
    emit({ type: "sfn_start", t: now, nodeId: smId, execId: id, input, source });
    const ex: Execution = { id, smId, data: input, step: 0, attempt: 1, transitions: 1 };
    executions.set(id, ex);
    schedule(now + 10, () => runStep(ex));
    return id;
  }

  function runStep(ex: Execution) {
    const steps = stepsOf(ex.smId);
    if (ex.step >= steps.length) {
      ex.transitions++;
      emit({ type: "sfn_end", t: now, nodeId: ex.smId, execId: ex.id, status: "succeeded", output: ex.data, transitions: ex.transitions });
      return;
    }
    const edge = steps[ex.step];
    const fn = byId.get(edge.target)!;
    if (busy(fn)) {
      // Lambda.TooManyRequestsException: the state machine's retry policy backs off and tries again.
      emit({ type: "throttle", t: now, nodeId: fn.id, detail: `Throttled (concurrency ${limitOf(fn)}); Step Functions retries` });
      schedule(now + 200 + Math.floor(jitter() * 200), () => runStep(ex));
      return;
    }
    ex.transitions++;
    flow(edge);
    startInvoke(fn, ex.data, nextId("inv"), { kind: "step", execId: ex.id, attempt: ex.attempt });
  }

  function stepDone(ex: Execution, fn: ServiceNode, result: InvokeResult) {
    const retries = (byId.get(ex.smId)!.config.stepfunctions ?? DEFAULT_SFN).retries;
    if (result.status === "ok") {
      ex.data = result.output ?? null;
      ex.step++;
      ex.attempt = 1;
      schedule(now + 10, () => runStep(ex));
    } else if (ex.attempt <= retries) {
      const delay = 1000 * 2 ** (ex.attempt - 1);
      ex.attempt++;
      schedule(now + delay, () => runStep(ex));
    } else {
      ex.transitions++;
      emit({ type: "sfn_end", t: now, nodeId: ex.smId, execId: ex.id, status: "failed", error: `${fn.name} failed after ${ex.attempt} attempts: ${result.error ?? result.status}`, transitions: ex.transitions });
    }
  }

  // ---- Kinesis and DynamoDB streams --------------------------------------------
  function streamPut(streamId: string, data: string, partitionKey: string, ddb?: StreamRec["ddb"]) {
    const shards = streams.get(streamId)!;
    const shard = parseInt(hash(partitionKey), 16) % shards.length;
    const seqNo = String(++streamSeq).padStart(6, "0");
    shards[shard].push({ seq: seqNo, shard, key: partitionKey, data, t: now, ddb });
    emit({ type: "stream_put", t: now, nodeId: streamId, shard, seq: seqNo, key: partitionKey, data });
    for (const it of iterators.values()) if (it.streamId === streamId && it.shard === shard) wakeIterator(it, now + POLL_DELAY);
    return { SequenceNumber: seqNo, ShardId: `shardId-${String(shard).padStart(12, "0")}` };
  }

  function wakeIterator(it: Iterator, t = now) {
    if (it.scheduled || it.busy) return;
    it.scheduled = true;
    schedule(Math.max(t, now), () => {
      it.scheduled = false;
      pump(it);
    });
  }

  function pump(it: Iterator) {
    const fn = byId.get(it.fnId)!;
    const recs = streams.get(it.streamId)![it.shard];
    if (it.busy || it.pos >= recs.length || busy(fn)) return; // a busy function wakes the iterator when it frees up
    const stream = byId.get(it.streamId)!;
    const batch = recs.slice(it.pos, it.pos + Math.max(1, streamCfg(stream).batchSize));
    it.busy = batch.length;
    const invId = nextId("inv");
    emit({ type: "stream_read", t: now, nodeId: it.streamId, seqs: batch.map((r) => r.seq), invId });
    flow(it.edge);
    const event =
      stream.type === "kinesis"
        ? {
            Records: batch.map((r) => ({
              kinesis: { partitionKey: r.key, sequenceNumber: r.seq, data: b64(r.data), approximateArrivalTimestamp: r.t / 1000 },
              eventSource: "aws:kinesis",
              eventID: `shardId-${String(r.shard).padStart(12, "0")}:${r.seq}`,
              eventSourceARN: `arn:aws:kinesis:sim:000000000000:stream/${stream.name}`,
            })),
          }
        : {
            Records: batch.map((r) => ({
              eventID: r.seq,
              eventName: r.ddb!.eventName,
              eventSource: "aws:dynamodb",
              dynamodb: { Keys: r.ddb!.keys, NewImage: r.ddb!.newImage, ...(r.ddb!.oldImage ? { OldImage: r.ddb!.oldImage } : {}), SequenceNumber: r.seq },
              eventSourceARN: `arn:aws:dynamodb:sim:000000000000:table/${stream.name}/stream`,
            })),
          };
    startInvoke(fn, event, invId, { kind: "stream", key: it.key, attempt: it.attempt });
  }

  function streamDone(it: Iterator, result: InvokeResult) {
    const stream = byId.get(it.streamId)!;
    const recs = streams.get(it.streamId)![it.shard];
    const seqs = recs.slice(it.pos, it.pos + it.busy).map((r) => r.seq);
    const maxRetries = stream.type === "kinesis" ? streamCfg(stream).maxRetries : DEFAULT_KINESIS.maxRetries;
    if (result.status === "ok") {
      emit({ type: "stream_done", t: now, nodeId: it.streamId, seqs, outcome: "ok" });
      it.pos += it.busy;
      it.attempt = 1;
      it.busy = 0;
      wakeIterator(it);
    } else if (it.attempt <= maxRetries) {
      // The whole batch is retried, and nothing behind it in the shard moves until it succeeds.
      emit({ type: "stream_done", t: now, nodeId: it.streamId, seqs, outcome: "retry" });
      it.attempt++;
      it.busy = 0;
      wakeIterator(it, now + 500 * it.attempt);
    } else {
      emit({ type: "stream_done", t: now, nodeId: it.streamId, seqs, outcome: "skipped" });
      stats.dropped++;
      emit({ type: "dropped", t: now, nodeId: it.streamId, detail: `${seqs.length} record${seqs.length > 1 ? "s" : ""} from ${stream.name} skipped after ${it.attempt} failed attempts by ${byId.get(it.fnId)!.name} (no on-failure destination)` });
      it.pos += it.busy;
      it.attempt = 1;
      it.busy = 0;
      wakeIterator(it);
    }
  }

  // ---- Firehose -----------------------------------------------------------------
  function firehosePut(id: string, record: string) {
    const s = firehoses.get(id)!;
    const cfg = byId.get(id)!.config.firehose ?? DEFAULT_FIREHOSE;
    s.buf.push(record);
    emit({ type: "buffer", t: now, nodeId: id, size: s.buf.length });
    if (s.buf.length >= Math.max(1, cfg.bufferRecords)) flush(id);
    else if (s.buf.length === 1) {
      const gen = s.gen;
      schedule(now + Math.max(0.1, cfg.bufferSeconds) * 1000, () => {
        if (s.gen === gen) flush(id);
      });
    }
    return { RecordId: nextId("rec") };
  }

  function flush(id: string) {
    const s = firehoses.get(id)!;
    const node = byId.get(id)!;
    const cfg = node.config.firehose ?? DEFAULT_FIREHOSE;
    s.gen++;
    if (!s.buf.length) return;
    const records = s.buf.splice(0);
    const d = clock(now);
    const key = `${cfg.prefix}${d.slice(0, 4)}/${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(11, 13)}/${node.name}-${++s.files}`;
    emit({ type: "fh_flush", t: now, nodeId: id, key, count: records.length });
    emit({ type: "buffer", t: now, nodeId: id, size: 0 });
    const edge = outEdges(id).find((e) => byId.get(e.target)?.type === "s3");
    if (!edge) return;
    flow(edge);
    s3Put(edge.target, key, records.join("\n"));
  }

  // ---- Compute (Lambda, EC2, ECS) ---------------------------------------------------
  function asyncInvoke(fn: ServiceNode, event: unknown, source: string, attempt: number) {
    if (busy(fn)) {
      emit({ type: "throttle", t: now, nodeId: fn.id, detail: `Throttled (concurrency ${limitOf(fn)}); retrying` });
      schedule(now + 200 + Math.floor(jitter() * 200), () => asyncInvoke(fn, event, source, attempt));
      return;
    }
    startInvoke(fn, event, nextId("inv"), { kind: "async", source, attempt });
  }

  /** A request from API Gateway or a load balancer that waits for the response. */
  function syncInvoke(fn: ServiceNode, event: unknown, front: ServiceNode, reqId: string) {
    const alb = front.type === "alb";
    const start = () => startInvoke(fn, event, nextId("inv"), { kind: "sync", apiId: front.id, reqId, alb });
    if (!busy(fn)) return start();
    if (isServer(fn.type)) {
      // Every worker is busy: the request waits in the server's backlog, unless that is full too.
      const b = backlog.get(fn.id) ?? [];
      backlog.set(fn.id, b);
      if (b.length >= limitOf(fn) * BACKLOG_FACTOR) {
        emit({ type: "rejected", t: now, nodeId: fn.id, detail: `Overloaded: ${b.length} requests already waiting, returned 503` });
        emit({ type: "api_response", t: now + API_LATENCY, nodeId: front.id, reqId, status: 503, body: JSON.stringify({ message: "Service Unavailable" }) });
        return;
      }
      b.push(start);
      emit({ type: "backlog", t: now, nodeId: fn.id, size: b.length });
      return;
    }
    emit({ type: "throttle", t: now, nodeId: fn.id, detail: `Throttled: ${alb ? "load balancer returned 503" : "API returned 429"}` });
    emit({ type: "api_response", t: now, nodeId: front.id, reqId, status: alb ? 503 : 429, body: JSON.stringify({ message: alb ? "Service Unavailable" : "Too Many Requests" }) });
  }

  function triggerLabel(tr: Trigger) {
    if (tr.kind === "poll") return `SQS ${byId.get(tr.queueId)!.name}`;
    if (tr.kind === "sync") return `${tr.alb ? "Load balancer" : "API"} ${byId.get(tr.apiId)!.name}`;
    if (tr.kind === "step") {
      const ex = executions.get(tr.execId)!;
      return `Step Functions ${byId.get(ex.smId)!.name} (step ${ex.step + 1})`;
    }
    if (tr.kind === "stream") {
      const s = byId.get(iterators.get(tr.key)!.streamId)!;
      return `${s.type === "kinesis" ? "Kinesis" : "DynamoDB stream"} ${s.name}`;
    }
    return tr.source;
  }

  function startInvoke(fn: ServiceNode, event: unknown, invId: string, trigger: Trigger) {
    active.set(fn.id, (active.get(fn.id) ?? 0) + 1);
    lastEvent.set(invId, event);
    stats.invocations++;
    const started = now;
    const attempt = "attempt" in trigger ? trigger.attempt : 1;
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

    // Database connections opened by this invocation close with it.
    for (const [dbId, held] of rdsConns) if (held.delete(invId)) emit({ type: "rds_conn", t: now, nodeId: dbId, open: held.size });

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
        body = JSON.stringify({ message: result.status === "timeout" ? (trigger.alb ? "Gateway Timeout" : "Endpoint request timed out") : trigger.alb ? "Bad Gateway" : "Internal server error" });
      } else {
        const out = result.output as { statusCode?: number; body?: unknown } | null;
        if (out && typeof out === "object" && "statusCode" in out) {
          status = Number(out.statusCode) || 200;
          body = typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? null);
        } else body = JSON.stringify(out ?? null);
      }
      schedule(now + API_LATENCY, () => emit({ type: "api_response", t: now, nodeId: trigger.apiId, reqId: trigger.reqId, status, body }));
    }

    if (trigger.kind === "step") stepDone(executions.get(trigger.execId)!, fn, result);
    if (trigger.kind === "stream") streamDone(iterators.get(trigger.key)!, result);

    // Capacity freed up: waiting requests first, then queues and streams.
    const waiting = backlog.get(fn.id);
    while (waiting?.length && !busy(fn)) {
      const next = waiting.shift()!;
      emit({ type: "backlog", t: now, nodeId: fn.id, size: waiting.length });
      next();
    }
    for (const e of arch.edges) if (e.target === fn.id && byId.get(e.source)?.type === "sqs") wakeQueue(e.source);
    for (const it of iterators.values()) if (it.fnId === fn.id) wakeIterator(it);
  }

  // ---- SDK calls from handlers ---------------------------------------------------
  async function serviceCall(fn: ServiceNode, invId: string, service: string, op: string, args: Record<string, unknown>, t: number): Promise<unknown> {
    const type = service as ServiceType;
    const allowed = outEdges(fn.id)
      .map((e) => ({ e, n: byId.get(e.target)! }))
      .filter(({ n }) => n.type === type);
    const pickKey = PICK_KEY[service] ?? "name";
    const wanted = args[pickKey] as string | undefined;
    const pick = wanted ? allowed.find(({ n }) => n.name === wanted) : allowed.length === 1 ? allowed[0] : undefined;
    if (!pick) {
      const what = SERVICE_META[type]?.label ?? service;
      if (!allowed.length) throw new SimError("AccessDenied", `${fn.name} is not connected to any ${what}. Draw a connection to grant access.`);
      if (wanted) throw new SimError("AccessDenied", `${fn.name} is not connected to ${what} "${wanted}".`);
      throw new SimError("ValidationError", `${fn.name} is connected to several ${what}s; pass { ${pickKey}: "name" }.`);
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
        const old = table.get(key);
        table.set(key, structuredClone(item));
        emit({ type: "ddb_put", t: now, nodeId: n.id, key, item, invId, conditionFailed: false });
        if (streams.has(n.id)) {
          const newImage = structuredClone(item);
          streamPut(n.id, JSON.stringify(newImage), key, { eventName: old ? "MODIFY" : "INSERT", keys: { [pk]: item[pk] }, newImage, oldImage: old });
        }
        return {};
      }
      if (service === "dynamodb" && op === "get") {
        emit({ type: "read", t: now, nodeId: n.id, op: "ddb_get", invId });
        return tables.get(n.id)!.get(String(args.key)) ?? null;
      }
      if (service === "sqs" && op === "send") {
        flow(e);
        return { MessageId: enqueue(n.id, String(args.body ?? ""), now, nextId("msg"), { group: args.groupId as string | undefined, dedupId: args.dedupId as string | undefined }) };
      }
      if (service === "sns" && op === "publish") {
        flow(e);
        return { MessageId: publish(n.id, String(args.message ?? "")) };
      }
      if (service === "stepfunctions" && op === "start") {
        flow(e);
        const id = startExecution(n.id, args.input ?? {}, `${SERVICE_META[fn.type].label} ${fn.name}`);
        return { executionArn: `arn:aws:states:sim:000000000000:execution:${n.name}:${id}`, startDate: clock(now) };
      }
      if (service === "kinesis" && op === "put") {
        if (args.partitionKey === undefined || args.partitionKey === "") throw new SimError("ValidationException", "PutRecord needs a partitionKey.");
        flow(e);
        return streamPut(n.id, String(args.data ?? ""), String(args.partitionKey));
      }
      if (service === "firehose" && op === "put") {
        flow(e);
        return firehosePut(n.id, String(args.record ?? ""));
      }
      if (service === "ses" && op === "send") {
        const m = (args.message ?? {}) as { to?: unknown; subject?: unknown; body?: unknown };
        if (!m.to || !m.subject) throw new SimError("ValidationError", "An email needs a `to` address and a `subject`.");
        flow(e);
        const id = nextId("mail");
        emit({ type: "email", t: now, nodeId: n.id, to: String(m.to), subject: String(m.subject), body: String(m.body ?? ""), invId });
        return { MessageId: id };
      }
      if (service === "rds") {
        const cfg = n.config.rds ?? DEFAULT_RDS;
        const sqlTable = String(args.sqlTable ?? "");
        if (!/^[A-Za-z_][\w]*$/.test(sqlTable)) throw new SimError("DatabaseError", `relation "${sqlTable}" is not a valid table name`);
        if (!cfg.proxy) {
          // Without a proxy, every concurrent invocation holds its own database connection.
          const held = rdsConns.get(n.id)!;
          if (!held.has(invId)) {
            if (held.size >= Math.max(1, cfg.maxConnections)) {
              emit({ type: "rds", t: now, nodeId: n.id, op: op as "insert", table: sqlTable, error: "too many connections", invId });
              throw new SimError("DatabaseError", `FATAL: sorry, too many clients already (max_connections = ${cfg.maxConnections})`);
            }
            held.add(invId);
            emit({ type: "rds_conn", t: now, nodeId: n.id, open: held.size });
          }
        }
        const rows = rdsRows.get(n.id)!;
        if (op === "insert") {
          const row = (args.row ?? {}) as Record<string, unknown>;
          if (row.id === undefined) throw new SimError("DatabaseError", `null value in column "id" of relation "${sqlTable}" violates not-null constraint`);
          const key = `${sqlTable}/${row.id}`;
          flow(e);
          if (rows.has(key)) {
            emit({ type: "rds", t: now, nodeId: n.id, op: "insert", table: sqlTable, id: String(row.id), row, error: "duplicate key", invId });
            throw new SimError("DatabaseError", `duplicate key value violates unique constraint "${sqlTable}_pkey" (id=${row.id})`);
          }
          rows.set(key, structuredClone(row));
          emit({ type: "rds", t: now, nodeId: n.id, op: "insert", table: sqlTable, id: String(row.id), row, invId });
          return { rowCount: 1 };
        }
        if (op === "update") {
          const key = `${sqlTable}/${args.id}`;
          const prev = rows.get(key);
          flow(e);
          if (!prev) return { rowCount: 0 };
          const row = { ...prev, ...(args.patch as object), id: prev.id };
          rows.set(key, row);
          emit({ type: "rds", t: now, nodeId: n.id, op: "update", table: sqlTable, id: String(args.id), row, invId });
          return { rowCount: 1 };
        }
        if (op === "select") {
          const where = (args.where ?? {}) as Record<string, unknown>;
          const out = [...rows.entries()].filter(([k, r]) => k.startsWith(`${sqlTable}/`) && Object.entries(where).every(([c, v]) => r[c] === v)).map(([, r]) => structuredClone(r));
          emit({ type: "rds", t: now, nodeId: n.id, op: "select", table: sqlTable, invId });
          return out;
        }
      }
      if (service === "elasticache") {
        const store = caches.get(n.id)!;
        const key = String(args.key ?? "");
        if (op === "get") {
          const hit = store.get(key);
          const live = !!hit && (hit.exp === undefined || hit.exp > now);
          emit({ type: "cache", t: now, nodeId: n.id, op: "get", key, hit: live, invId });
          return live ? structuredClone(hit!.v) : null;
        }
        if (op === "set") {
          flow(e);
          const ttl = Number(args.ttlSec);
          store.set(key, { v: structuredClone(args.value ?? null), exp: ttl > 0 ? now + ttl * 1000 : undefined });
          emit({ type: "cache", t: now, nodeId: n.id, op: "set", key, invId });
          return "OK";
        }
        if (op === "del") {
          flow(e);
          const had = store.delete(key);
          emit({ type: "cache", t: now, nodeId: n.id, op: "del", key, invId });
          return had ? 1 : 0;
        }
      }
      if (service === "secrets" && op === "get") {
        emit({ type: "read", t: now, nodeId: n.id, op: "secret_get", invId });
        const name = String(args.name ?? "");
        const value = n.config.secrets?.secrets[name];
        if (value === undefined) throw new SimError("ResourceNotFoundException", `Secrets Manager can't find the specified secret: ${name}`);
        return value;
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

  /** API Gateway and load balancers: a Cognito user pool, when connected, checks the token first. */
  function authorize(front: ServiceNode, reqId: string, payload: string): { ok: boolean; user?: string; token?: string } {
    const authEdge = arch.edges.find((e) => e.target === front.id && byId.get(e.source)?.type === "cognito");
    const body = parseMaybe(payload) as { token?: unknown } | null;
    const token = body && typeof body === "object" && typeof body.token === "string" ? body.token : undefined;
    if (!authEdge) return { ok: true, token };
    const pool = byId.get(authEdge.source)!;
    const user = (pool.config.cognito ?? DEFAULT_COGNITO).users.find((u) => u.token && u.token === token);
    flow(authEdge);
    emit({ type: "auth", t: now, nodeId: pool.id, reqId, ok: !!user, user: user?.username });
    return { ok: !!user, user: user?.username, token };
  }

  function httpEvent(front: ServiceNode, reqId: string, payload: string, auth: { user?: string; token?: string }) {
    return {
      httpMethod: "POST",
      path: "/",
      headers: { "content-type": "application/json", ...(auth.token ? { authorization: auth.token } : {}) },
      body: payload,
      requestContext: front.type === "alb" ? { elb: { targetGroupArn: `arn:aws:elasticloadbalancing:sim:000000000000:targetgroup/${front.name}` }, ...(auth.user ? { authorizer: { claims: { username: auth.user } } } : {}) } : { requestId: reqId, ...(auth.user ? { authorizer: { claims: { username: auth.user } } } : {}) },
    };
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
    else if (node.type === "stepfunctions") startExecution(node.id, parseMaybe(payload), "Test input");
    else if (node.type === "kinesis") streamPut(node.id, payload, render(inj.key || "{{i}}", i));
    else if (node.type === "firehose") firehosePut(node.id, payload);
    else if (node.type === "apigw" || node.type === "alb") {
      const reqId = nextId("req");
      emit({ type: "api_request", t: now, nodeId: node.id, reqId, body: payload });
      const auth = authorize(node, reqId, payload);
      if (!auth.ok) {
        emit({ type: "api_response", t: now + API_LATENCY, nodeId: node.id, reqId, status: 401, body: JSON.stringify({ message: "Unauthorized" }) });
        return;
      }
      if (node.type === "alb") {
        const targets = outEdges(node.id).filter((e) => isCompute(byId.get(e.target)!.type));
        if (!targets.length) return;
        const pos = rr.get(node.id) ?? 0;
        rr.set(node.id, pos + 1);
        const e = targets[pos % targets.length];
        schedule(now + API_LATENCY, () => {
          flow(e);
          syncInvoke(byId.get(e.target)!, httpEvent(node, reqId, payload, auth), node, reqId);
        });
        return;
      }
      for (const e of outEdges(node.id)) {
        const target = byId.get(e.target)!;
        const kind = connectionKind(node.type, target.type);
        if (kind === "monitor") continue;
        schedule(now + API_LATENCY, () => {
          flow(e);
          const reply = (status: number, body: unknown) => emit({ type: "api_response", t: now + API_LATENCY, nodeId: node.id, reqId, status, body: JSON.stringify(body) });
          if (kind === "api-sync") syncInvoke(target, httpEvent(node, reqId, payload, auth), node, reqId);
          else if (target.type === "sqs") reply(200, { MessageId: enqueue(target.id, payload) });
          else if (target.type === "sns") reply(200, { MessageId: publish(target.id, payload) });
          else if (target.type === "eventbridge") {
            const id = putEvent(target.id, parseMaybe(payload));
            reply(id ? 200 : 400, id ? { EventId: id } : { message: "MalformedDetail" });
          } else if (target.type === "stepfunctions") {
            const id = startExecution(target.id, parseMaybe(payload), `API ${node.name}`);
            reply(200, { executionArn: `arn:aws:states:sim:000000000000:execution:${target.name}:${id}` });
          } else if (target.type === "kinesis") reply(200, streamPut(target.id, payload, reqId));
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

/** Base64 of the UTF-8 bytes, as Kinesis delivers record data. */
function b64(s: string) {
  let bin = "";
  for (const byte of new TextEncoder().encode(s)) bin += String.fromCharCode(byte);
  return btoa(bin);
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

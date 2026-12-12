// ---------------------------------------------------------------------------
// Architecture model: services (nodes) and connections (edges).
// ---------------------------------------------------------------------------

export const SERVICE_TYPES = ["apigw", "sqs", "sns", "lambda", "s3", "dynamodb", "eventbridge"] as const;
/** Shown in the main palette; the rest are under "More". */
export const CORE_TYPES = ["apigw", "sqs", "sns", "lambda", "s3", "dynamodb"] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

export interface SqsConfig {
  batchSize: number;
  visibilityTimeoutSec: number;
  maxReceiveCount: number;
}
export interface LambdaConfig {
  code: string;
  timeoutSec: number;
  concurrency: number;
  /** Simulated run time per invocation, in ms of virtual time. */
  durationMs: number;
  /** Memory in MB. Only affects the cost estimate. */
  memoryMb?: number;
}
export interface DynamoConfig {
  partitionKey: string;
}
export interface EventBridgeConfig {
  /** Event pattern (JSON text) per target service id. A missing or empty pattern matches every event. */
  rules: Record<string, string>;
}

export interface ServiceConfig {
  sqs?: SqsConfig;
  lambda?: LambdaConfig;
  dynamodb?: DynamoConfig;
  eventbridge?: EventBridgeConfig;
}

export interface ServiceNode {
  id: string;
  type: ServiceType;
  name: string;
  config: ServiceConfig;
  position?: { x: number; y: number };
}

export interface Connection {
  id: string;
  source: string;
  target: string;
}

export interface Architecture {
  name: string;
  /** What the diagram does and what to watch for; shown at the top of the Run tab. */
  description?: string;
  nodes: ServiceNode[];
  edges: Connection[];
}

export const SERVICE_META: Record<ServiceType, { label: string; short: string; color: string; injectable: boolean }> = {
  apigw: { label: "API Gateway", short: "API", color: "#a166ff", injectable: true },
  sqs: { label: "SQS Queue", short: "SQS", color: "#e7157b", injectable: true },
  sns: { label: "SNS Topic", short: "SNS", color: "#e7157b", injectable: true },
  lambda: { label: "Lambda", short: "λ", color: "#ed7100", injectable: true },
  s3: { label: "S3 Bucket", short: "S3", color: "#7aa116", injectable: true },
  dynamodb: { label: "DynamoDB", short: "DDB", color: "#4d72f3", injectable: false },
  eventbridge: { label: "EventBridge", short: "EB", color: "#d6246e", injectable: true },
};

export const DEFAULT_SQS: SqsConfig = { batchSize: 1, visibilityTimeoutSec: 30, maxReceiveCount: 3 };
export const DEFAULT_DYNAMO: DynamoConfig = { partitionKey: "id" };
export const DEFAULT_LAMBDA_CODE = `export async function handler(event, ctx) {
  console.log("received", JSON.stringify(event));
  return { ok: true };
}
`;
export const DEFAULT_LAMBDA: LambdaConfig = { code: DEFAULT_LAMBDA_CODE, timeoutSec: 3, concurrency: 10, durationMs: 120, memoryMb: 128 };

export function defaultConfig(type: ServiceType): ServiceConfig {
  if (type === "sqs") return { sqs: { ...DEFAULT_SQS } };
  if (type === "lambda") return { lambda: { ...DEFAULT_LAMBDA } };
  if (type === "dynamodb") return { dynamodb: { ...DEFAULT_DYNAMO } };
  if (type === "eventbridge") return { eventbridge: { rules: {} } };
  return {};
}

// ---------------------------------------------------------------------------
// What a connection means depends on what it connects.
// ---------------------------------------------------------------------------

export type ConnectionKind =
  | "api-sync" // API Gateway -> Lambda (proxy integration)
  | "api-async" // API Gateway -> SQS / SNS (service integration)
  | "poll" // SQS -> Lambda (event source mapping)
  | "dlq" // SQS -> SQS (redrive policy)
  | "subscribe" // SNS -> SQS / Lambda
  | "notify" // S3 -> Lambda (event notification)
  | "rule" // EventBridge -> Lambda / SQS / SNS (a rule with an event pattern)
  | "access"; // Lambda -> S3 / DynamoDB / SQS / SNS / EventBridge (SDK calls allowed)

const RULES: Partial<Record<ServiceType, Partial<Record<ServiceType, ConnectionKind>>>> = {
  apigw: { lambda: "api-sync", sqs: "api-async", sns: "api-async", eventbridge: "api-async" },
  sqs: { lambda: "poll", sqs: "dlq" },
  sns: { sqs: "subscribe", lambda: "subscribe" },
  s3: { lambda: "notify" },
  lambda: { s3: "access", dynamodb: "access", sqs: "access", sns: "access", eventbridge: "access" },
  eventbridge: { lambda: "rule", sqs: "rule", sns: "rule" },
};

export function connectionKind(from: ServiceType, to: ServiceType): ConnectionKind | undefined {
  return RULES[from]?.[to];
}

export const KIND_LABEL: Record<ConnectionKind, string> = {
  "api-sync": "invoke",
  "api-async": "send",
  poll: "trigger",
  dlq: "DLQ",
  subscribe: "subscribe",
  notify: "on upload",
  rule: "rule",
  access: "write",
};

export function validate(arch: Architecture): string[] {
  const problems: string[] = [];
  const byId = new Map(arch.nodes.map((n) => [n.id, n]));
  const names = new Set<string>();
  for (const n of arch.nodes) {
    if (names.has(n.name)) problems.push(`Two services are named "${n.name}". Names must be unique.`);
    names.add(n.name);
  }
  for (const e of arch.edges) {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) {
      problems.push(`Connection ${e.id} points at a missing service.`);
      continue;
    }
    if (!connectionKind(s.type, t.type)) problems.push(`${SERVICE_META[s.type].label} "${s.name}" can't connect to ${SERVICE_META[t.type].label} "${t.name}".`);
  }
  for (const n of arch.nodes) {
    if (n.type !== "sqs") continue;
    const dlqs = arch.edges.filter((e) => e.source === n.id && byId.get(e.target)?.type === "sqs");
    if (dlqs.length > 1) problems.push(`Queue "${n.name}" can only have one DLQ.`);
    const pollers = arch.edges.filter((e) => e.source === n.id && byId.get(e.target)?.type === "lambda");
    if (pollers.length > 1) problems.push(`Queue "${n.name}" has ${pollers.length} Lambda triggers; use one (or an SNS topic to fan out).`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Run inputs
// ---------------------------------------------------------------------------

export interface Injection {
  nodeId: string;
  /** JSON or plain text. For S3, the object body (key comes from `key`). */
  payload: string;
  key?: string;
  count: number;
  intervalMs: number;
  /** Delay before the first message (used by the test suite). */
  offsetMs?: number;
  /** Overrides the "#n" label in the event log. */
  label?: string;
}

export interface Chaos {
  duplicatePct: number; // SQS/SNS/S3 deliver an extra copy
  errorPct: number; // Lambda throws before running
  timeoutPct: number; // Lambda runs past its timeout
  concurrencyCap: number; // 0 = off; otherwise caps every Lambda
  seed: number;
}

export const NO_CHAOS: Chaos = { duplicatePct: 0, errorPct: 0, timeoutPct: 0, concurrencyCap: 0, seed: 42 };

// ---------------------------------------------------------------------------
// Custom tests (declarative, so an AI or a person can write them and they can
// travel in a share link without running anyone's code)
// ---------------------------------------------------------------------------

export const FAULT_KINDS = ["error", "timeout", "slow", "unavailable"] as const;
export interface FaultRule {
  /** Service name. Lambda: error / timeout / slow. S3, DynamoDB, SQS, SNS, EventBridge: unavailable. */
  service: string;
  kind: (typeof FAULT_KINDS)[number];
  /** Simulated-time window in ms; open-ended when omitted. */
  fromMs?: number;
  toMs?: number;
  /** Chance per call, 0-100 (default 100). */
  pct?: number;
  /** Only when the event / request JSON contains this text. */
  match?: string;
  /** For "slow": run-time multiplier (default 5). */
  factor?: number;
}

export const CHECK_METRICS = [
  "objects", // S3 objects (distinct keys) at the end
  "items", // DynamoDB items at the end
  "messages_left", // SQS messages still waiting or in flight at the end
  "dlq", // messages moved to a dead-letter queue
  "invocations",
  "failures", // failed or timed-out invocations
  "api_responses", // API responses (filter with status: "2xx", "4xx", "5xx" or "429")
  "lost", // async events silently discarded
  "published", // SNS / EventBridge messages published
  "rejected_writes", // DynamoDB conditional writes rejected
] as const;
export type CheckMetric = (typeof CHECK_METRICS)[number];
export const CHECK_OPS = ["==", "!=", ">=", "<=", ">", "<"] as const;

export interface Check {
  metric: CheckMetric;
  /** Limit to one service (by name). */
  service?: string;
  /** For objects / items: only keys starting with this. */
  keyPrefix?: string;
  /** For api_responses. */
  status?: string;
  op: (typeof CHECK_OPS)[number];
  /** A number, or "inputs" for the number of test inputs sent. */
  value: number | "inputs";
}

export interface CustomTest {
  id: string;
  title: string;
  description?: string;
  /** Overrides of the diagram's test input for this test. */
  input?: { target?: string; payload?: string; count?: number; intervalMs?: number; key?: string };
  chaos?: Partial<Omit<Chaos, "seed">>;
  faults?: FaultRule[];
  checks: Check[];
  /** The run must finish (no endless retries or loops). Default true. */
  mustSettle?: boolean;
  createdBy?: "ai" | "user";
}

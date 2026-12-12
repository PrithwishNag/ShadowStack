// ---------------------------------------------------------------------------
// Architecture model: services (nodes) and connections (edges).
// ---------------------------------------------------------------------------

export const SERVICE_TYPES = [
  "apigw",
  "sqs",
  "sns",
  "lambda",
  "s3",
  "dynamodb",
  "eventbridge",
  "alb",
  "ec2",
  "ecs",
  "stepfunctions",
  "kinesis",
  "firehose",
  "ses",
  "rds",
  "elasticache",
  "secrets",
  "cloudwatch",
  "cognito",
] as const;
/** Shown in the main palette; the rest are under "More". */
export const CORE_TYPES = ["apigw", "sqs", "sns", "lambda", "s3", "dynamodb"] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];
/** Services that run your handler code. */
export const COMPUTE_TYPES = ["lambda", "ec2", "ecs"] as const;
export const isCompute = (t: ServiceType) => (COMPUTE_TYPES as readonly string[]).includes(t);
/** Always-on compute: fixed capacity (instances × workers), billed per hour. */
export const isServer = (t: ServiceType) => t === "ec2" || t === "ecs";

export interface SqsConfig {
  batchSize: number;
  visibilityTimeoutSec: number;
  maxReceiveCount: number;
  /** FIFO queue: ordered per message group, duplicates removed (exactly-once processing). */
  fifo?: boolean;
}
export interface LambdaConfig {
  code: string;
  timeoutSec: number;
  concurrency: number;
  /** Simulated run time per invocation, in ms of virtual time. */
  durationMs: number;
  /** Memory in MB. Only affects the cost estimate. */
  memoryMb?: number;
  /** EC2 / ECS only: instances (tasks); `concurrency` is then workers per instance. */
  instances?: number;
}
export interface DynamoConfig {
  partitionKey: string;
}
export interface EventBridgeConfig {
  /** Event pattern (JSON text) per target service id. A missing or empty pattern matches every event. */
  rules: Record<string, string>;
}

export interface StepFunctionsConfig {
  /** Step order (Lambda node ids). Connected Lambdas not listed run after these. */
  order: string[];
  /** Retries per step on failure (backoff 1 s, 2 s, 4 s…). */
  retries: number;
}
export interface KinesisConfig {
  shards: number;
  batchSize: number;
  /** Retries of a failed batch before its records are skipped. */
  maxRetries: number;
}
export interface FirehoseConfig {
  /** Flush to S3 when this many records are buffered… */
  bufferRecords: number;
  /** …or this long after the first buffered record. */
  bufferSeconds: number;
  prefix: string;
}
export interface RdsConfig {
  maxConnections: number;
  /** RDS Proxy pools connections, so a burst of invocations doesn't exhaust them. */
  proxy: boolean;
}
export interface SecretsConfig {
  secrets: Record<string, string>;
}
export const ALARM_METRICS = ["errors", "throttles", "5xx", "messages", "failed_executions", "lost"] as const;
export type AlarmMetric = (typeof ALARM_METRICS)[number];
/** Which services each alarm metric can watch. */
export const ALARM_FOR: Record<AlarmMetric, ServiceType[]> = {
  errors: ["lambda", "ec2", "ecs"],
  throttles: ["lambda"],
  "5xx": ["apigw", "alb"],
  messages: ["sqs"],
  failed_executions: ["stepfunctions"],
  lost: ["lambda", "kinesis", "dynamodb"],
};
export const ALARM_LABEL: Record<AlarmMetric, string> = {
  errors: "Errors (failed runs)",
  throttles: "Throttles",
  "5xx": "5xx responses",
  messages: "Messages received (e.g. on a DLQ)",
  failed_executions: "Failed executions",
  lost: "Events or records lost",
};
export interface AlarmConfig {
  metric: AlarmMetric;
  /** Goes into ALARM when the metric reaches this count. */
  threshold: number;
}
export interface CognitoConfig {
  users: { username: string; token: string }[];
}

export interface ServiceConfig {
  sqs?: SqsConfig;
  lambda?: LambdaConfig;
  dynamodb?: DynamoConfig;
  eventbridge?: EventBridgeConfig;
  stepfunctions?: StepFunctionsConfig;
  kinesis?: KinesisConfig;
  firehose?: FirehoseConfig;
  rds?: RdsConfig;
  secrets?: SecretsConfig;
  alarm?: AlarmConfig;
  cognito?: CognitoConfig;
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
  alb: { label: "Load Balancer", short: "ALB", color: "#8c4fff", injectable: true },
  ec2: { label: "EC2", short: "EC2", color: "#ed7100", injectable: false },
  ecs: { label: "ECS Fargate", short: "ECS", color: "#ed7100", injectable: false },
  stepfunctions: { label: "Step Functions", short: "SFN", color: "#e7157b", injectable: true },
  kinesis: { label: "Kinesis Stream", short: "KDS", color: "#8c4fff", injectable: true },
  firehose: { label: "Firehose", short: "KDF", color: "#8c4fff", injectable: true },
  ses: { label: "SES", short: "SES", color: "#dd344c", injectable: false },
  rds: { label: "RDS", short: "RDS", color: "#4d72f3", injectable: false },
  elasticache: { label: "ElastiCache", short: "EC", color: "#4d72f3", injectable: false },
  secrets: { label: "Secrets Manager", short: "SM", color: "#dd344c", injectable: false },
  cloudwatch: { label: "CloudWatch Alarm", short: "CW", color: "#e7157b", injectable: false },
  cognito: { label: "Cognito", short: "COG", color: "#dd344c", injectable: false },
};

/** Groups for the palette's "More" menu. */
export const MORE_GROUPS: { title: string; types: ServiceType[] }[] = [
  { title: "Compute", types: ["ec2", "ecs"] },
  { title: "Networking and security", types: ["alb", "cognito", "secrets"] },
  { title: "Integration", types: ["eventbridge", "stepfunctions"] },
  { title: "Streaming", types: ["kinesis", "firehose"] },
  { title: "Data", types: ["rds", "elasticache"] },
  { title: "Messaging and monitoring", types: ["ses", "cloudwatch"] },
];
export const SERVICE_BLURB: Partial<Record<ServiceType, string>> = {
  eventbridge: "Event bus with rules and event patterns",
  alb: "Spreads HTTP requests across targets",
  ec2: "Your code on always-on instances",
  ecs: "Your code as containers (tasks)",
  stepfunctions: "Runs Lambdas as steps, with retries",
  kinesis: "Ordered stream of records in shards",
  firehose: "Batches records into S3 files",
  ses: "Sends email",
  rds: "Relational database with a connection limit",
  elasticache: "In-memory cache (Redis)",
  secrets: "Stores passwords and API keys",
  cloudwatch: "Alarm on errors, 5xx or DLQ messages",
  cognito: "Sign-in: rejects requests without a valid token",
};

export const DEFAULT_SQS: SqsConfig = { batchSize: 1, visibilityTimeoutSec: 30, maxReceiveCount: 3 };
export const DEFAULT_DYNAMO: DynamoConfig = { partitionKey: "id" };
export const DEFAULT_LAMBDA_CODE = `export async function handler(event, ctx) {
  console.log("received", JSON.stringify(event));
  return { ok: true };
}
`;
export const DEFAULT_LAMBDA: LambdaConfig = { code: DEFAULT_LAMBDA_CODE, timeoutSec: 3, concurrency: 10, durationMs: 120, memoryMb: 128 };
export const DEFAULT_SERVER_CODE = `// Runs on every request (from a load balancer or API) or queue message.
export async function handler(event, ctx) {
  console.log("handling", event.path ?? "message");
  return { statusCode: 200, body: JSON.stringify({ ok: true }) };
}
`;
export const DEFAULT_SERVER: LambdaConfig = { code: DEFAULT_SERVER_CODE, timeoutSec: 30, concurrency: 4, durationMs: 120, instances: 2 };
export const DEFAULT_SFN: StepFunctionsConfig = { order: [], retries: 2 };
export const DEFAULT_KINESIS: KinesisConfig = { shards: 1, batchSize: 10, maxRetries: 3 };
export const DEFAULT_FIREHOSE: FirehoseConfig = { bufferRecords: 5, bufferSeconds: 2, prefix: "raw/" };
export const DEFAULT_RDS: RdsConfig = { maxConnections: 20, proxy: false };
export const DEFAULT_ALARM: AlarmConfig = { metric: "errors", threshold: 1 };
export const DEFAULT_COGNITO: CognitoConfig = { users: [{ username: "alice", token: "token-alice" }] };

export function defaultConfig(type: ServiceType): ServiceConfig {
  if (type === "sqs") return { sqs: { ...DEFAULT_SQS } };
  if (type === "lambda") return { lambda: { ...DEFAULT_LAMBDA } };
  if (type === "ec2" || type === "ecs") return { lambda: { ...DEFAULT_SERVER } };
  if (type === "stepfunctions") return { stepfunctions: { ...DEFAULT_SFN, order: [] } };
  if (type === "kinesis") return { kinesis: { ...DEFAULT_KINESIS } };
  if (type === "firehose") return { firehose: { ...DEFAULT_FIREHOSE } };
  if (type === "rds") return { rds: { ...DEFAULT_RDS } };
  if (type === "secrets") return { secrets: { secrets: { "db-password": "s3cr3t" } } };
  if (type === "cloudwatch") return { alarm: { ...DEFAULT_ALARM } };
  if (type === "cognito") return { cognito: { users: DEFAULT_COGNITO.users.map((u) => ({ ...u })) } };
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
  | "rule" // EventBridge -> Lambda / SQS / SNS / Step Functions / Kinesis / Firehose
  | "route" // Load balancer -> Lambda / EC2 / ECS (target group)
  | "step" // Step Functions -> Lambda (a task state)
  | "stream" // Kinesis / DynamoDB stream -> Lambda (event source mapping)
  | "deliver" // Firehose -> S3
  | "monitor" // a service -> CloudWatch alarm (the alarm watches it)
  | "alarm" // CloudWatch alarm -> SNS (alarm action)
  | "authorize" // Cognito -> API Gateway / Load balancer
  | "access"; // compute -> a service (SDK calls allowed)

const ACCESS: Partial<Record<ServiceType, ConnectionKind>> = {
  s3: "access",
  dynamodb: "access",
  sqs: "access",
  sns: "access",
  eventbridge: "access",
  stepfunctions: "access",
  kinesis: "access",
  firehose: "access",
  ses: "access",
  rds: "access",
  elasticache: "access",
  secrets: "access",
  cloudwatch: "monitor",
};

const RULES: Partial<Record<ServiceType, Partial<Record<ServiceType, ConnectionKind>>>> = {
  apigw: { lambda: "api-sync", ec2: "api-sync", ecs: "api-sync", sqs: "api-async", sns: "api-async", eventbridge: "api-async", stepfunctions: "api-async", kinesis: "api-async", cloudwatch: "monitor" },
  alb: { lambda: "route", ec2: "route", ecs: "route", cloudwatch: "monitor" },
  sqs: { lambda: "poll", ec2: "poll", ecs: "poll", sqs: "dlq", cloudwatch: "monitor" },
  sns: { sqs: "subscribe", lambda: "subscribe" },
  s3: { lambda: "notify" },
  lambda: ACCESS,
  ec2: ACCESS,
  ecs: ACCESS,
  eventbridge: { lambda: "rule", sqs: "rule", sns: "rule", stepfunctions: "rule", kinesis: "rule", firehose: "rule" },
  stepfunctions: { lambda: "step", cloudwatch: "monitor" },
  kinesis: { lambda: "stream", cloudwatch: "monitor" },
  dynamodb: { lambda: "stream", cloudwatch: "monitor" },
  firehose: { s3: "deliver" },
  cloudwatch: { sns: "alarm" },
  cognito: { apigw: "authorize", alb: "authorize" },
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
  route: "route",
  step: "step",
  stream: "stream",
  deliver: "deliver",
  monitor: "watch",
  alarm: "notify",
  authorize: "auth",
  access: "write",
};

const ACCESS_LABEL: Partial<Record<ServiceType, string>> = { secrets: "read", ses: "send", stepfunctions: "start", kinesis: "put", firehose: "put", elasticache: "cache", rds: "query", sqs: "send", sns: "publish", eventbridge: "put" };

/** The label drawn on a connection. */
export function connectionLabel(from: ServiceType, to: ServiceType): string {
  const kind = connectionKind(from, to);
  if (!kind) return "invalid";
  return kind === "access" ? (ACCESS_LABEL[to] ?? KIND_LABEL.access) : KIND_LABEL[kind];
}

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
    const pollers = arch.edges.filter((e) => e.source === n.id && isCompute(byId.get(e.target)?.type ?? "s3"));
    if (pollers.length > 1) problems.push(`Queue "${n.name}" has ${pollers.length} consumers; use one (or an SNS topic to fan out).`);
  }
  for (const n of arch.nodes) {
    if (n.type === "cloudwatch") {
      const watched = arch.edges.filter((e) => e.target === n.id);
      if (watched.length !== 1) problems.push(`Alarm "${n.name}" must watch exactly one service (connect the service to the alarm).`);
      const w = watched.length === 1 ? byId.get(watched[0].source) : undefined;
      const m = (n.config.alarm ?? DEFAULT_ALARM).metric;
      if (w && !ALARM_FOR[m]?.includes(w.type)) problems.push(`Alarm "${n.name}" watches ${SERVICE_META[w.type].label} "${w.name}", which has no "${ALARM_LABEL[m] ?? m}" metric.`);
    }
    if (n.type === "stepfunctions" && !arch.edges.some((e) => e.source === n.id)) problems.push(`State machine "${n.name}" has no steps. Connect it to one or more Lambdas.`);
    if (n.type === "firehose" && !arch.edges.some((e) => e.source === n.id)) problems.push(`Firehose "${n.name}" needs an S3 bucket to deliver to.`);
    if (n.type === "alb" && !arch.edges.some((e) => e.source === n.id && byId.get(e.target)?.type !== "cloudwatch")) problems.push(`Load balancer "${n.name}" has no targets.`);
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
  /** Service name. Lambda / EC2 / ECS: error, timeout or slow. Other services (not API Gateway, load balancers, Cognito or alarms): unavailable. */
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
  "emails", // SES emails sent
  "rows", // RDS rows at the end
  "failed_executions", // Step Functions executions that failed
  "alarms", // CloudWatch alarms that went into ALARM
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

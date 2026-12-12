/**
 * ShadowStack MCP server (stdio). Lets an AI assistant build, edit and run a ShadowStack
 * architecture. It never executes Lambda code itself: edits go to a local
 * workspace folder, the ShadowStack app (connected to the same folder) redraws them
 * live, runs the simulation in its browser sandbox and writes the report back.
 *
 * No network listener: the transport is stdin/stdout.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ALARM_METRICS,
  DEFAULT_ALARM,
  DEFAULT_FIREHOSE,
  DEFAULT_KINESIS,
  DEFAULT_LAMBDA,
  DEFAULT_RDS,
  DEFAULT_SERVER,
  DEFAULT_SFN,
  isCompute,
  DEFAULT_SQS,
  connectionLabel,
  NO_CHAOS,
  SERVICE_META,
  SERVICE_TYPES,
  CHECK_METRICS,
  CHECK_OPS,
  FAULT_KINDS,
  connectionKind,
  defaultConfig,
  validate,
  type Architecture,
  type CustomTest,
  type ServiceNode,
} from "../src/model";
import { SUITE } from "../src/suite";
import { describeCheck, describeFault, testProblems } from "../src/customTests";
import { patternError } from "../src/sim/eventPattern";
import { TEMPLATES, templateChaos } from "../src/templates";
import { DRILLS } from "../src/drills";
import { ARCH_FILE, HEARTBEAT_FILE, HEARTBEAT_MS, REQUEST_FILE, RESULT_FILE, type RunResult, type WorkspaceState } from "../src/workspace";
import { isShared } from "../src/share";

const DIR = resolve(process.env.SHADOWSTACK_WORKSPACE || join(homedir(), "ShadowStack"));
mkdirSync(DIR, { recursive: true });

// ---- workspace file ----------------------------------------------------------------

const blank = (name = "Untitled architecture"): WorkspaceState => ({
  v: 1,
  arch: { name, nodes: [], edges: [] },
  injection: { nodeId: "", payload: '{ "id": "{{i}}" }', count: 3, intervalMs: 300 },
  chaos: { ...NO_CHAOS },
  tests: [],
  updatedBy: "mcp",
  updatedAt: new Date().toISOString(),
});

function readState(): WorkspaceState {
  const p = join(DIR, ARCH_FILE);
  if (!existsSync(p)) return blank();
  try {
    const d = JSON.parse(readFileSync(p, "utf8"));
    if (isShared(d)) return { ...blank(), ...d, chaos: { ...NO_CHAOS, ...d.chaos } };
  } catch {
    /* fall through */
  }
  throw new Error(`${p} is not a valid ShadowStack file. Fix or delete it.`);
}

function writeJson(file: string, data: unknown) {
  const p = join(DIR, file);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, p); // atomic: the app never sees a half-written file
}

function writeState(s: WorkspaceState) {
  writeJson(ARCH_FILE, { ...s, updatedBy: "mcp", updatedAt: new Date().toISOString() });
}

// ---- helpers -----------------------------------------------------------------------

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "svc";

function find(arch: Architecture, name: string): ServiceNode {
  const n = arch.nodes.find((x) => x.name === name) ?? arch.nodes.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!n) throw new Error(`No service named "${name}". Services: ${arch.nodes.map((x) => x.name).join(", ") || "(none)"}.`);
  return n;
}

function describe(s: WorkspaceState) {
  const byId = new Map(s.arch.nodes.map((n) => [n.id, n]));
  return {
    name: s.arch.name,
    description: s.arch.description ?? "",
    services: s.arch.nodes.map((n) => ({
      name: n.name,
      type: n.type,
      ...(n.config.sqs ? { sqs: n.config.sqs } : {}),
      ...(n.config.dynamodb ? { dynamodb: n.config.dynamodb } : {}),
      ...(n.config.lambda ? { lambda: n.config.lambda } : {}),
      ...(n.config.eventbridge ? { rules: Object.fromEntries(Object.entries(n.config.eventbridge.rules).map(([id, p]) => [byId.get(id)?.name ?? id, p || "{} (all events)"])) } : {}),
      ...(n.config.stepfunctions ? { stepfunctions: { ...n.config.stepfunctions, order: n.config.stepfunctions.order.map((id) => byId.get(id)?.name ?? id) } } : {}),
      ...(n.config.kinesis ? { kinesis: n.config.kinesis } : {}),
      ...(n.config.firehose ? { firehose: n.config.firehose } : {}),
      ...(n.config.rds ? { rds: n.config.rds } : {}),
      ...(n.config.secrets ? { secrets: Object.keys(n.config.secrets.secrets) } : {}),
      ...(n.config.alarm ? { alarm: n.config.alarm } : {}),
      ...(n.config.cognito ? { cognito: n.config.cognito } : {}),
    })),
    connections: s.arch.edges.map((e) => {
      const a = byId.get(e.source);
      const b = byId.get(e.target);
      const kind = a && b ? connectionKind(a.type, b.type) : undefined;
      return `${a?.name ?? e.source} → ${b?.name ?? e.target} (${kind && a && b ? connectionLabel(a.type, b.type) : "invalid"})`;
    }),
    testInput: { ...s.injection, target: byId.get(s.injection.nodeId)?.name ?? "(not set)" },
    chaos: s.chaos,
    customTests: (s.tests ?? []).map((t) => t.id),
    problems: validate(s.arch),
  };
}

const text = (data: unknown) => ({ content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

/** Read-modify-write the workspace, then report the change and any problems. */
function mutate(change: string, fn: (s: WorkspaceState) => void) {
  try {
    const s = readState();
    fn(s);
    writeState(s);
    const problems = validate(s.arch);
    return text({ ok: true, change, problems, services: s.arch.nodes.map((n) => `${n.name} (${n.type})`) });
  } catch (err) {
    return fail((err as Error).message);
  }
}

// ---- server ------------------------------------------------------------------------

const GUIDE = `ShadowStack simulates a small AWS architecture in the user's browser and animates data flowing through it.

Services: ${SERVICE_TYPES.map((t) => `${t} (${SERVICE_META[t].label})`).join(", ")}.

Compute that runs your code: lambda (scales per request up to "concurrency"), ec2 and ecs (fixed capacity: instances × concurrency workers; when all are busy, requests wait in a backlog of up to 5× capacity, then get 503; billed per hour). All three take the same "lambda" config (code, timeoutSec, concurrency, durationMs; plus instances for ec2/ecs).

Connections (from → to: meaning):
- apigw → lambda / ec2 / ecs: synchronous proxy integration; the handler returns { statusCode, body }. 429 when a Lambda is at its concurrency limit.
- apigw → sqs / sns / eventbridge / stepfunctions / kinesis: the API hands the request body over and returns 200 with an id.
- alb → lambda / ec2 / ecs: a load balancer target; requests go round-robin across targets. 502 if the handler throws, 504 on timeout, 503 when overloaded.
- cognito → apigw / alb: requires sign-in. The request body must contain "token" matching a user in the pool (cognito: { users: [{ username, token }] }); otherwise 401 and the backend never runs. Handlers see event.requestContext.authorizer.claims.username.
- sqs → lambda / ec2 / ecs: queue consumer (batchSize, visibilityTimeoutSec, maxReceiveCount, fifo). Only one consumer per queue. FIFO queues (sqs.fifo: true): ordered per message group ("groupId" field in the body, or ctx.sqs.send(body, { groupId })), no duplicate deliveries, and the same body (or dedupId) within 5 minutes is dropped; a failing message blocks the rest of its group.
- sqs → sqs: dead-letter queue (redrive after maxReceiveCount receives). At most one DLQ per queue.
- sns → sqs / lambda: subscription (fan-out; each subscriber gets a copy).
- s3 → lambda: event notification on every object write.
- eventbridge → lambda / sqs / sns / stepfunctions / kinesis / firehose: a rule. Its event pattern is set per target with update_service { eventbridge: { rules: { "<target name>": "<pattern JSON>" } } }; an empty pattern matches every event. Supported pattern features: exact values in arrays, nested objects, prefix, suffix, anything-but, numeric, exists, equals-ignore-case.
- stepfunctions → lambda: a step. Steps run one after another (stepfunctions: { steps: [names in order], retries }); each step's return value is the next step's input. A failing step retries with backoff 1 s, 2 s, 4 s…; then the execution fails.
- kinesis → lambda: stream consumer (kinesis: { shards, batchSize, maxRetries }). Records go to a shard by partition key and are processed in order, one batch per shard at a time. A failing batch is retried and blocks its shard; after maxRetries it is skipped (lost).
- dynamodb → lambda: DynamoDB stream. The Lambda gets INSERT / MODIFY records for every write (same blocking and retry behaviour as Kinesis, 3 retries).
- firehose → s3: delivery. Records buffer until firehose.bufferRecords or bufferSeconds, then land as one newline-separated file under firehose.prefix.
- <service> → cloudwatch: the alarm watches that service (exactly one). alarm: { metric, threshold } with metric errors (lambda/ec2/ecs), throttles (lambda), 5xx (apigw/alb), messages (sqs, e.g. a DLQ), failed_executions (stepfunctions), lost (lambda/kinesis/dynamodb).
- cloudwatch → sns: alarm action; the topic gets { AlarmName, NewStateValue: "ALARM", NewStateReason } when the alarm fires.
- lambda / ec2 / ecs → s3 / dynamodb / sqs / sns / eventbridge / stepfunctions / kinesis / firehose / ses / rds / elasticache / secrets: grants access. A handler can only call services it's connected to (AccessDenied otherwise).

Handlers are JavaScript ES modules: export async function handler(event, ctx) { ... }
ctx API (await every call):
- ctx.s3.put(key, body, { bucket? }) / ctx.s3.get(key, { bucket? }) → string body, throws NoSuchKey
- ctx.dynamo.put(item, { table?, ifNotExists? }) (item must include the table's partition key; ifNotExists throws ConditionalCheckFailedException if the key exists) / ctx.dynamo.get(key, { table? }) → item or null
- ctx.sqs.send(body, { queue?, groupId?, dedupId? }) / ctx.sns.publish(message, { topic? }) / ctx.events.put({ source, "detail-type", detail }, { bus? })
- ctx.sfn.start(input, { stateMachine? }) → { executionArn }
- ctx.kinesis.put(data, { partitionKey, stream? }) → { SequenceNumber, ShardId } / ctx.firehose.put(record, { stream? })
- ctx.ses.send({ to, subject, body }, { identity? })
- ctx.rds.insert(table, row, { db? }) (row.id is the primary key; a duplicate id throws) / ctx.rds.update(table, id, patch) → { rowCount } / ctx.rds.select(table, where?) → rows. Without rds.proxy, each concurrent invocation holds a connection until it ends; more than rds.maxConnections throws "too many clients".
- ctx.cache.get(key, { cluster? }) → value or null / ctx.cache.set(key, value, { ttlSec?, cluster? }) / ctx.cache.del(key)
- ctx.secrets.get(name, { store? }) → string, throws ResourceNotFoundException (secrets: { secrets: { name: value } }; use made-up values)
- ctx.awsRequestId, ctx.functionName. console.log is captured. No network, no require/import of packages.
Pass the bucket / table / queue / topic / bus / stateMachine / stream / db / cluster / store name only when the handler is connected to more than one of that type.
Event shapes match AWS: SQS { Records: [{ messageId, body, attributes }] } (return { batchItemFailures: [{ itemIdentifier: messageId }] } for partial failures); SNS { Records: [{ Sns: { Message } }] }; S3 { Records: [{ s3: { bucket: { name }, object: { key } } }] }; API and load balancer { body, httpMethod, path, headers, requestContext }; Kinesis { Records: [{ kinesis: { partitionKey, sequenceNumber, data (base64: use atob) } }] }; DynamoDB stream { Records: [{ eventName, dynamodb: { Keys, NewImage, OldImage } }] } (plain JSON images); Step Functions steps get the previous step's output as the event.
SNS → SQS delivery is raw: the queue message body is the published message. EventBridge targets get the full event envelope { id, source, "detail-type", time, detail } (an SQS target gets it as the message body). Test input sent to a bus can be an envelope ({ source, "detail-type", detail }) or any JSON (used as detail).

Testing:
- run_tests runs the built-in resilience suite (${SUITE.map((t) => t.title.toLowerCase()).join(", ")}) plus every custom test saved with the diagram.
- add_test saves a custom test: optional input overrides, chaos, faults and checks. The user sees it at the top of the Test it tab.
  Faults: { service, kind: ${FAULT_KINDS.join(" | ")}, fromMs?, toMs?, pct?, match?, factor? }. Lambda / EC2 / ECS: error, timeout or slow. Services your code calls (S3, DynamoDB, SQS, SNS, EventBridge, Step Functions, Kinesis, Firehose, SES, RDS, ElastiCache, Secrets Manager): unavailable (calls to it throw ServiceUnavailable). No faults on apigw, alb, cognito or cloudwatch. match = only when the event or request JSON contains that text.
  Checks: { metric: ${CHECK_METRICS.join(" | ")}, service?, keyPrefix?, status? ("2xx", "4xx", "5xx", "429"), op: ${CHECK_OPS.join(" ")}, value: number | "inputs" }. By default the run must also settle (mustSettle: false to allow endless retries).

Test input: set_test_input picks the entry service (${SERVICE_TYPES.filter((t) => SERVICE_META[t].injectable).join(", ")}) and a payload template where {{i}} is the message number and {{uuid}} a random id. key is the S3 object key or the Kinesis partition key.
Chaos: duplicatePct (at-least-once duplicates), errorPct / timeoutPct (Lambda failures), concurrencyCap, seed (same seed = same run).

Workflow: build or edit the architecture, give it a short description with set_description, set the test input, then call run. Call run_tests to check resilience (duplicates, poison message, flaky and slow dependencies, traffic spike) and fix what fails. The run happens in the user's open ShadowStack tab (connected to the workspace folder) and returns a report: per-service summaries, failures with logs, API responses, lost events, S3 objects, DynamoDB items and a cost estimate. Use it to find and fix bugs, then run again.`;

const server = new McpServer(
  { name: "shadowstack", version: "0.1.0" },
  {
    instructions: `Build and test AWS serverless architectures in ShadowStack, a browser simulator. Call get_guide first for the connection rules, the Lambda ctx API and event shapes. Workspace folder: ${DIR}`,
  },
);

server.registerTool("get_guide", { title: "How ShadowStack works", description: "Connection rules, the Lambda handler ctx API, event shapes and the build → run → fix workflow. Read this before building.", annotations: { readOnlyHint: true } }, async () => text(GUIDE));

server.registerTool(
  "get_architecture",
  { title: "Get the architecture", description: "The current services (with config and Lambda code), connections, test input, chaos settings and validation problems.", annotations: { readOnlyHint: true } },
  async () => {
    try {
      return text(describe(readState()));
    } catch (err) {
      return fail((err as Error).message);
    }
  },
);

server.registerTool(
  "list_examples",
  { title: "List templates and drills", description: "Ready-made templates, and drills (architectures with a classic production bug and a known fix).", annotations: { readOnlyHint: true } },
  async () =>
    text({
      templates: TEMPLATES.map((t) => ({ id: t.id, title: t.title, about: t.blurb })),
      drills: DRILLS.map((d) => ({ id: d.id, title: d.title, symptom: d.symptom, watch: d.watch })),
    }),
);

server.registerTool(
  "load_example",
  { title: "Load a template or drill", description: "Replace the current architecture with a template or drill from list_examples.", inputSchema: { id: z.string() } },
  async ({ id }) => {
    const t = TEMPLATES.find((x) => x.id === id);
    const d = DRILLS.find((x) => x.id === id);
    if (!t && !d) return fail(`Unknown id "${id}". Call list_examples.`);
    return mutate(`loaded ${t ? "template" : "drill"} ${id}`, (s) => {
      if (t) Object.assign(s, { arch: { ...structuredClone(t.arch), description: t.blurb }, injection: { ...t.injection }, chaos: templateChaos(t), tests: [] });
      else if (d) Object.assign(s, { arch: structuredClone(d.arch), injection: { ...d.injection }, chaos: { ...NO_CHAOS, ...d.chaos }, tests: [] });
    });
  },
);

server.registerTool(
  "new_architecture",
  {
    title: "Start a new architecture",
    description: "Clear everything and start an empty architecture with this name and, optionally, a short description.",
    inputSchema: { name: z.string().min(1), description: z.string().max(600).optional() },
    annotations: { destructiveHint: true },
  },
  async ({ name, description }) =>
    mutate(`new architecture "${name}"`, (s) => {
      Object.assign(s, blank(name));
      if (description) s.arch.description = description;
    }),
);

server.registerTool(
  "set_description",
  {
    title: "Set the description",
    description: "Set the short description shown at the top of the user's Run tab: what the architecture does and what to watch for when it runs (1-3 sentences). An empty string removes it.",
    inputSchema: { description: z.string().max(600) },
  },
  async ({ description }) =>
    mutate("updated the description", (s) => {
      s.arch.description = description.trim() || undefined;
    }),
);

const lambdaShape = z
  .object({
    code: z.string().optional().describe("ES module source exporting async function handler(event, ctx)"),
    timeoutSec: z.number().min(1).max(900).optional(),
    concurrency: z.number().int().min(1).max(1000).optional().describe("Reserved concurrency"),
    durationMs: z.number().min(1).max(60000).optional().describe("Simulated run time per invocation"),
    memoryMb: z.number().min(128).max(10240).optional().describe("Lambda only; affects the cost estimate"),
    instances: z.number().int().min(1).max(50).optional().describe("EC2 / ECS only: instances or tasks; concurrency is then workers per instance"),
  })
  .optional()
  .describe("Code and settings for a lambda, ec2 or ecs service");
const sqsShape = z
  .object({
    batchSize: z.number().int().min(1).max(10000).optional(),
    visibilityTimeoutSec: z.number().min(0).max(43200).optional(),
    maxReceiveCount: z.number().int().min(1).max(1000).optional(),
    fifo: z.boolean().optional(),
  })
  .optional();
const moreShapes = {
  stepfunctions: z.object({ steps: z.array(z.string()).optional().describe("Lambda names in run order (they must be connected)"), retries: z.number().int().min(0).max(6).optional() }).optional(),
  kinesis: z.object({ shards: z.number().int().min(1).max(16).optional(), batchSize: z.number().int().min(1).max(100).optional(), maxRetries: z.number().int().min(0).max(10).optional() }).optional(),
  firehose: z.object({ bufferRecords: z.number().int().min(1).max(500).optional(), bufferSeconds: z.number().min(1).max(900).optional(), prefix: z.string().optional() }).optional(),
  rds: z.object({ maxConnections: z.number().int().min(1).max(5000).optional(), proxy: z.boolean().optional() }).optional(),
  secrets: z.object({ secrets: z.record(z.string(), z.string()).describe("name → value; use made-up values") }).optional(),
  alarm: z.object({ metric: z.enum(ALARM_METRICS).optional(), threshold: z.number().int().min(1).max(10000).optional() }).optional(),
  cognito: z.object({ users: z.array(z.object({ username: z.string().min(1), token: z.string().min(1) })) }).optional(),
};
type MoreCfg = { [K in keyof typeof moreShapes]?: z.infer<(typeof moreShapes)[K]> };
const dynamoShape = z.object({ partitionKey: z.string().min(1) }).optional();
const busShape = z
  .object({ rules: z.record(z.string(), z.string()).describe('Event pattern JSON per target service name, e.g. { "billing": "{ \\"detail-type\\": [\\"OrderPlaced\\"] }" }. Use "{}" for all events.') })
  .optional();

function applyConfig(n: ServiceNode, cfg: { lambda?: z.infer<typeof lambdaShape>; sqs?: z.infer<typeof sqsShape>; dynamodb?: z.infer<typeof dynamoShape>; eventbridge?: z.infer<typeof busShape> } & MoreCfg, arch?: Architecture) {
  if (cfg.lambda && !isCompute(n.type)) throw new Error(`${n.name} doesn't run code (only lambda, ec2 and ecs do).`);
  const need = (key: keyof MoreCfg, type: ServiceNode["type"]) => {
    if (cfg[key] && n.type !== type) throw new Error(`${n.name} is not ${SERVICE_META[type].label}; "${key}" settings don't apply.`);
  };
  need("stepfunctions", "stepfunctions");
  need("kinesis", "kinesis");
  need("firehose", "firehose");
  need("rds", "rds");
  need("secrets", "secrets");
  need("alarm", "cloudwatch");
  need("cognito", "cognito");
  if (cfg.sqs && n.type !== "sqs") throw new Error(`${n.name} is not an SQS queue.`);
  if (cfg.dynamodb && n.type !== "dynamodb") throw new Error(`${n.name} is not a DynamoDB table.`);
  const strip = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
  if (cfg.lambda) n.config.lambda = { ...(n.type === "lambda" ? DEFAULT_LAMBDA : DEFAULT_SERVER), ...n.config.lambda, ...strip(cfg.lambda) };
  if (cfg.stepfunctions) {
    const prev = n.config.stepfunctions ?? DEFAULT_SFN;
    const order = cfg.stepfunctions.steps?.map((name) => {
      const step = arch?.nodes.find((x) => x.name === name);
      if (!step || step.type !== "lambda") throw new Error(`Step "${name}" must be the name of a Lambda.`);
      return step.id;
    });
    n.config.stepfunctions = { ...prev, ...(order ? { order } : {}), ...(cfg.stepfunctions.retries !== undefined ? { retries: cfg.stepfunctions.retries } : {}) };
  }
  if (cfg.kinesis) n.config.kinesis = { ...DEFAULT_KINESIS, ...n.config.kinesis, ...strip(cfg.kinesis) };
  if (cfg.firehose) n.config.firehose = { ...DEFAULT_FIREHOSE, ...n.config.firehose, ...strip(cfg.firehose) };
  if (cfg.rds) n.config.rds = { ...DEFAULT_RDS, ...n.config.rds, ...strip(cfg.rds) };
  if (cfg.secrets) n.config.secrets = { secrets: { ...cfg.secrets.secrets } };
  if (cfg.alarm) n.config.alarm = { ...DEFAULT_ALARM, ...n.config.alarm, ...strip(cfg.alarm) };
  if (cfg.cognito) n.config.cognito = { users: cfg.cognito.users.map((u) => ({ ...u })) };
  if (cfg.sqs) n.config.sqs = { ...DEFAULT_SQS, ...n.config.sqs, ...strip(cfg.sqs) };
  if (cfg.dynamodb) n.config.dynamodb = { ...cfg.dynamodb };
  if (cfg.eventbridge) {
    if (n.type !== "eventbridge") throw new Error(`${n.name} is not an EventBridge bus.`);
    const rules = { ...(n.config.eventbridge?.rules ?? {}) };
    for (const [targetName, pattern] of Object.entries(cfg.eventbridge.rules)) {
      const target = arch?.nodes.find((x) => x.name === targetName);
      if (!target) throw new Error(`No service named "${targetName}" for a rule on ${n.name}.`);
      const err = patternError(pattern);
      if (err) throw new Error(`Rule for ${targetName}: ${err}`);
      rules[target.id] = pattern;
    }
    n.config.eventbridge = { rules };
  }
}

server.registerTool(
  "add_service",
  {
    title: "Add a service",
    description: "Add a service. Names must be unique. For a Lambda, EC2 or ECS service pass lambda.code; for a table pass dynamodb.partitionKey. Other settings use the key named after the service type (alarm for cloudwatch).",
    inputSchema: { type: z.enum(SERVICE_TYPES), name: z.string().min(1), lambda: lambdaShape, sqs: sqsShape, dynamodb: dynamoShape, eventbridge: busShape, ...moreShapes },
  },
  async ({ type, name, lambda, sqs, dynamodb, eventbridge, ...more }) =>
    mutate(`added ${type} ${name}`, (s) => {
      if (s.arch.nodes.some((n) => n.name === name)) throw new Error(`A service named "${name}" already exists.`);
      let id = slug(name);
      while (s.arch.nodes.some((n) => n.id === id)) id += "-x";
      const n: ServiceNode = { id, type, name, config: defaultConfig(type) };
      s.arch.nodes.push(n);
      applyConfig(n, { lambda, sqs, dynamodb, eventbridge, ...more }, s.arch);
      if (!s.injection.nodeId && SERVICE_META[type].injectable) s.injection.nodeId = id;
    }),
);

server.registerTool(
  "update_service",
  {
    title: "Update a service",
    description: "Change a service's settings or code, or rename it. Only the fields you pass change.",
    inputSchema: { name: z.string(), rename: z.string().min(1).optional(), lambda: lambdaShape, sqs: sqsShape, dynamodb: dynamoShape, eventbridge: busShape, ...moreShapes },
  },
  async ({ name, rename, lambda, sqs, dynamodb, eventbridge, ...more }) =>
    mutate(`updated ${name}`, (s) => {
      const n = find(s.arch, name);
      if (rename && rename !== n.name) {
        if (s.arch.nodes.some((x) => x.name === rename)) throw new Error(`A service named "${rename}" already exists.`);
        n.name = rename;
      }
      applyConfig(n, { lambda, sqs, dynamodb, eventbridge, ...more }, s.arch);
    }),
);

server.registerTool(
  "remove_service",
  { title: "Remove a service", description: "Delete a service and its connections.", inputSchema: { name: z.string() }, annotations: { destructiveHint: true } },
  async ({ name }) =>
    mutate(`removed ${name}`, (s) => {
      const n = find(s.arch, name);
      s.arch.nodes = s.arch.nodes.filter((x) => x.id !== n.id);
      s.arch.edges = s.arch.edges.filter((e) => e.source !== n.id && e.target !== n.id);
      for (const b of s.arch.nodes) if (b.config.eventbridge) delete b.config.eventbridge.rules[n.id];
      if (s.injection.nodeId === n.id) s.injection.nodeId = "";
    }),
);

server.registerTool(
  "connect",
  { title: "Connect two services", description: "Draw a connection from → to. See get_guide for which connections are allowed and what they mean.", inputSchema: { from: z.string(), to: z.string() } },
  async ({ from, to }) =>
    mutate(`connected ${from} → ${to}`, (s) => {
      const a = find(s.arch, from);
      const b = find(s.arch, to);
      const kind = connectionKind(a.type, b.type);
      if (!kind || a.id === b.id) {
        const allowed = SERVICE_TYPES.filter((t) => connectionKind(a.type, t));
        throw new Error(`${SERVICE_META[a.type].label} can't connect to ${SERVICE_META[b.type].label}. ${a.type} can connect to: ${allowed.join(", ") || "nothing"}.`);
      }
      if (!s.arch.edges.some((e) => e.source === a.id && e.target === b.id)) s.arch.edges.push({ id: `${a.id}->${b.id}`, source: a.id, target: b.id });
    }),
);

server.registerTool(
  "disconnect",
  { title: "Remove a connection", description: "Remove the connection from → to.", inputSchema: { from: z.string(), to: z.string() } },
  async ({ from, to }) =>
    mutate(`disconnected ${from} → ${to}`, (s) => {
      const a = find(s.arch, from);
      const b = find(s.arch, to);
      const before = s.arch.edges.length;
      s.arch.edges = s.arch.edges.filter((e) => !(e.source === a.id && e.target === b.id));
      if (s.arch.edges.length === before) throw new Error(`There is no connection ${from} → ${to}.`);
    }),
);

server.registerTool(
  "set_test_input",
  {
    title: "Set the test input",
    description: "Where test data enters and what it looks like. {{i}} in the payload is the message number (1, 2, …), {{uuid}} a random id.",
    inputSchema: {
      target: z.string().describe(`Name of a ${SERVICE_TYPES.filter((t) => SERVICE_META[t].injectable).join(", ")} service`),
      payload: z.string().describe("Message / request body / object body template, usually JSON"),
      count: z.number().int().min(1).max(200).optional(),
      intervalMs: z.number().min(0).max(60000).optional(),
      key: z.string().optional().describe("S3 object key template (s3 target) or partition key template (kinesis target)"),
    },
  },
  async ({ target, payload, count, intervalMs, key }) =>
    mutate(`test input → ${target}`, (s) => {
      const n = find(s.arch, target);
      if (!SERVICE_META[n.type].injectable) throw new Error(`Test data can't be sent to ${SERVICE_META[n.type].label}.`);
      s.injection = { ...s.injection, nodeId: n.id, payload, ...(count !== undefined ? { count } : {}), ...(intervalMs !== undefined ? { intervalMs } : {}), ...(key !== undefined ? { key } : {}) };
    }),
);

server.registerTool(
  "set_chaos",
  {
    title: "Set chaos",
    description: "Inject production failure modes. Percentages are 0-100.",
    inputSchema: {
      duplicatePct: z.number().min(0).max(100).optional(),
      errorPct: z.number().min(0).max(100).optional(),
      timeoutPct: z.number().min(0).max(100).optional(),
      concurrencyCap: z.number().int().min(0).max(1000).optional().describe("0 = off"),
      seed: z.number().int().optional(),
    },
  },
  async (args) =>
    mutate("chaos updated", (s) => {
      for (const [k, v] of Object.entries(args)) if (v !== undefined) (s.chaos as unknown as Record<string, number>)[k] = v;
    }),
);

server.registerTool(
  "run",
  {
    title: "Run the simulation",
    description:
      "Send the test input through the architecture in the user's ShadowStack tab and return a report (per-service summaries, failures with logs, API responses, lost events, S3 objects, DynamoDB items, cost). The user watches it animate. Requires the ShadowStack app to be open and connected to the workspace folder.",
    inputSchema: { timeoutSec: z.number().min(5).max(180).optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ timeoutSec = 60 }) => request("run", timeoutSec, (r) => r.report),
);

/** Ask the connected app to run, and wait for its answer. */
async function request(kind: "run" | "tests", timeoutSec: number, pick: (r: RunResult) => unknown, only?: string) {
  try {
    const s = readState();
    const problems = validate(s.arch);
    if (problems.length) return fail(`Fix these first: ${problems.join(" ")}`);
    if (!s.arch.nodes.some((n) => n.id === s.injection.nodeId)) return fail("Set the test input first (set_test_input).");
  } catch (err) {
    return fail((err as Error).message);
  }
  const hb = join(DIR, HEARTBEAT_FILE);
  if (!existsSync(hb) || Date.now() - statSync(hb).mtimeMs > HEARTBEAT_MS * 4)
    return fail(`The ShadowStack app isn't connected. Ask the user to open ShadowStack, click "Connect AI folder" and choose ${DIR}.`);

  const id = randomUUID();
  writeJson(REQUEST_FILE, { id, at: new Date().toISOString(), kind, ...(only ? { only } : {}) });
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const r = JSON.parse(readFileSync(join(DIR, RESULT_FILE), "utf8")) as RunResult;
      if (r.id !== id) continue;
      if (r.error) return fail(`The run failed: ${r.error}`);
      return text(pick(r) ?? "No result.");
    } catch {
      /* not written yet */
    }
  }
  return fail(`No result after ${timeoutSec}s. Is the ShadowStack tab still open and connected to ${DIR}?`);
}

server.registerTool(
  "run_tests",
  {
    title: "Run the resilience test suite",
    description:
      "Run the custom tests saved with the diagram plus 6 generic failure scenarios against the architecture in the user's ShadowStack tab: happy path, duplicate deliveries, a poison message, a flaky dependency, a slow dependency and a traffic spike. Returns a score and, for each failing test, findings and fix hints. Use it to harden the design: fix, then run again.",
    inputSchema: {
      only: z.string().optional().describe('Run just one test: a built-in id (baseline, duplicates, poison, flaky, slow, spike) or a custom test id'),
      timeoutSec: z.number().min(10).max(300).optional(),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ only, timeoutSec = 180 }) => request("tests", timeoutSec, (r) => r.tests, only),
);

const faultShape = z.object({
  service: z.string(),
  kind: z.enum(FAULT_KINDS),
  fromMs: z.number().min(0).optional(),
  toMs: z.number().min(0).optional(),
  pct: z.number().min(0).max(100).optional(),
  match: z.string().optional(),
  factor: z.number().min(1).max(100).optional(),
});
const checkShape = z.object({
  metric: z.enum(CHECK_METRICS),
  service: z.string().optional(),
  keyPrefix: z.string().optional(),
  status: z.string().optional(),
  op: z.enum(CHECK_OPS),
  value: z.union([z.number(), z.literal("inputs")]),
});

server.registerTool(
  "add_test",
  {
    title: "Add a custom test",
    description:
      "Save a custom test with the diagram (replaces a test with the same id). It appears at the top of the user's Test it tab and runs with run_tests. Describe the scenario with input overrides, chaos and faults, and say what must be true afterwards with checks. See get_guide for faults and checks.",
    inputSchema: {
      id: z.string().regex(/^[a-z0-9-]+$/).describe("kebab-case id"),
      title: z.string().min(1),
      description: z.string().optional(),
      input: z.object({ target: z.string().optional(), payload: z.string().optional(), count: z.number().int().min(1).max(200).optional(), intervalMs: z.number().min(0).optional(), key: z.string().optional() }).optional(),
      chaos: z.object({ duplicatePct: z.number().min(0).max(100).optional(), errorPct: z.number().min(0).max(100).optional(), timeoutPct: z.number().min(0).max(100).optional(), concurrencyCap: z.number().int().min(0).optional() }).optional(),
      faults: z.array(faultShape).optional(),
      checks: z.array(checkShape).min(1),
      mustSettle: z.boolean().optional(),
    },
  },
  async (args) =>
    mutate(`saved test ${args.id}`, (s) => {
      const t: CustomTest = { ...args, createdBy: "ai" };
      const problems = testProblems(s.arch, t);
      if (problems.length) throw new Error(`The test doesn't fit this diagram: ${problems.join(" ")}`);
      s.tests = [...(s.tests ?? []).filter((x) => x.id !== t.id), t];
    }),
);

server.registerTool(
  "list_tests",
  { title: "List tests", description: "The built-in resilience tests and the custom tests saved with the diagram.", annotations: { readOnlyHint: true } },
  async () => {
    try {
      const s = readState();
      return text({
        builtIn: SUITE.map((t) => ({ id: t.id, title: t.title, what: t.what })),
        custom: (s.tests ?? []).map((t) => ({
          id: t.id,
          title: t.title,
          description: t.description,
          faults: (t.faults ?? []).map(describeFault),
          checks: t.checks.map(describeCheck),
          problems: testProblems(s.arch, t),
        })),
      });
    } catch (err) {
      return fail((err as Error).message);
    }
  },
);

server.registerTool(
  "remove_test",
  { title: "Remove a custom test", description: "Delete a custom test by id.", inputSchema: { id: z.string() }, annotations: { destructiveHint: true } },
  async ({ id }) =>
    mutate(`removed test ${id}`, (s) => {
      if (!(s.tests ?? []).some((t) => t.id === id)) throw new Error(`No custom test "${id}".`);
      s.tests = (s.tests ?? []).filter((t) => t.id !== id);
    }),
);

await server.connect(new StdioServerTransport());
console.error(`shadowstack MCP server ready; workspace ${DIR}`);

import type { Architecture, Chaos, Injection, ServiceNode } from "./model";
import type { SimLimits } from "./sim/engine";
import type { SimEvent } from "./sim/events";
import { TEMPLATES, bucket, edge, fn, queue, svc, table } from "./templates";

/**
 * Drills: a small architecture with a classic production bug, a check
 * that says whether the run shows the bug, and a one-click fix to compare.
 */
export interface Drill {
  id: string;
  title: string;
  /** One-line symptom shown on the drill card. */
  symptom: string;
  /** What to watch during the first run. */
  watch: string;
  why: string;
  arch: Architecture;
  injection: Injection;
  chaos?: Partial<Chaos>;
  limits?: Partial<SimLimits>;
  check(events: SimEvent[], arch: Architecture): Verdict;
  fix: { label: string; explain: string; apply(arch: Architecture): Architecture };
}

export interface Verdict {
  ok: boolean;
  headline: string;
}

// ---- helpers -------------------------------------------------------------------

type Of<T extends SimEvent["type"]> = Extract<SimEvent, { type: T }>;
const all = <T extends SimEvent["type"]>(events: SimEvent[], type: T, nodeId?: string) =>
  events.filter((e): e is Of<T> => e.type === type && (nodeId === undefined || ("nodeId" in e && e.nodeId === nodeId)));
const runEnd = (events: SimEvent[]) => all(events, "run_end")[0];
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

const setCode = (arch: Architecture, id: string, code: string): Architecture => ({
  ...arch,
  nodes: arch.nodes.map((n) => (n.id === id && n.config.lambda ? { ...n, config: { ...n.config, lambda: { ...n.config.lambda, code } } } : n)),
});
const addNode = (arch: Architecture, node: ServiceNode): Architecture => ({ ...arch, nodes: [...arch.nodes.filter((n) => n.id !== node.id), node] });
const addEdge = (arch: Architecture, source: string, target: string): Architecture =>
  arch.edges.some((e) => e.source === source && e.target === target) ? arch : { ...arch, edges: [...arch.edges, edge(source, target)] };
const removeEdge = (arch: Architecture, source: string, target: string): Architecture => ({ ...arch, edges: arch.edges.filter((e) => !(e.source === source && e.target === target)) });

// ---- 1. visibility timeout -------------------------------------------------------

const visibility: Drill = {
  id: "visibility-timeout",
  title: "Visibility timeout shorter than the Lambda",
  symptom: "Every order ships twice, and nothing ever fails.",
  watch: "Booking a courier takes about 3.5 s, but the queue's visibility timeout is 2 s. Run it and count the courier bookings in the labels bucket.",
  why: "While a message is being processed it's only hidden for the visibility timeout. When the timeout runs out before the Lambda finishes, SQS hands the same message to a second invocation, so the work is done twice and there's no error to alert on.",
  arch: {
    name: "Drill: visibility timeout",
    nodes: [
      queue("q", "shipments-queue", { visibilityTimeoutSec: 2, maxReceiveCount: 5 }),
      fn(
        "ship",
        "book-courier",
        `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    // Calling the courier's API is slow: about 3.5 seconds.
    await ctx.s3.put(\`labels/\${order.orderId}-\${ctx.awsRequestId}.json\`, { orderId: order.orderId, courier: "FastShip" });
    console.log("courier booked for", order.orderId);
  }
}
`,
        { timeoutSec: 5, durationMs: 3500 },
      ),
      bucket("labels", "shipping-labels"),
    ],
    edges: [edge("q", "ship"), edge("ship", "labels")],
  },
  injection: { nodeId: "q", payload: '{ "orderId": "ord-{{i}}" }', count: 5, intervalMs: 300 },
  check(events) {
    const puts = all(events, "s3_put", "labels");
    const orders = new Set(puts.map((p) => p.key.replace(/-inv-\d+\.json$/, ""))).size;
    if (puts.length > orders) return { ok: false, headline: `${orders} orders, ${puts.length} couriers booked. ${puts.length - orders} orders shipped twice, with no errors.` };
    return { ok: true, headline: `${orders} orders, ${puts.length} couriers booked. Each message was processed once.` };
  },
  fix: {
    label: "Set the visibility timeout to 30 s",
    explain: "AWS recommends a visibility timeout of at least 6× the function timeout (5 s → 30 s), so a message stays hidden for the whole time it's being processed, including retries inside the batch.",
    apply: (a) => ({ ...a, nodes: a.nodes.map((n) => (n.id === "q" ? { ...n, config: { sqs: { ...n.config.sqs!, visibilityTimeoutSec: 30 } } } : n)) }),
  },
};

// ---- 2. poison message, no DLQ ------------------------------------------------------

const noDlq: Drill = {
  id: "no-dlq",
  title: "Poison message, no DLQ",
  symptom: "One bad message fails forever and burns invocations.",
  watch: "Order 3 uses a coupon that doesn't exist, so it always fails. The queue has no dead-letter queue. Watch how often it comes back.",
  why: "Without a redrive policy, SQS keeps redelivering a failing message after every visibility timeout until its retention period ends (4 days by default). It wastes invocations, hides real failures in the noise and, with a FIFO queue, blocks everything behind it.",
  arch: {
    name: "Drill: poison message",
    nodes: [
      queue("q", "orders", { visibilityTimeoutSec: 3, maxReceiveCount: 3 }),
      fn(
        "process",
        "apply-coupon",
        `const COUPONS = { SAVE1: 5, SAVE2: 10, SAVE4: 5, SAVE5: 15 };

export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    const discount = COUPONS[order.coupon];
    if (discount === undefined) throw new Error(\`Unknown coupon \${order.coupon}\`);
    await ctx.s3.put(\`invoices/\${order.orderId}.json\`, { ...order, discount });
  }
}
`,
      ),
      bucket("invoices", "invoices"),
    ],
    edges: [edge("q", "process"), edge("process", "invoices")],
  },
  injection: { nodeId: "q", payload: '{ "orderId": "ord-{{i}}", "coupon": "SAVE{{i}}" }', count: 5, intervalMs: 200 },
  limits: { maxVirtualMs: 45_000 },
  check(events) {
    const failures = all(events, "invoke_end", "process").filter((e) => e.status !== "ok").length;
    const dlq = all(events, "to_dlq", "q").length;
    const end = runEnd(events);
    if (!dlq) return { ok: false, headline: `The bad message failed ${failures} times in ${seconds(end?.t ?? 0)} and is still retrying. It never stops.` };
    return { ok: true, headline: `The bad message moved to the DLQ after ${failures} attempts, ready to inspect and replay. The other 4 orders went through.` };
  },
  fix: {
    label: "Add a dead-letter queue",
    explain: "A DLQ with maxReceiveCount = 3 takes the message off the main queue after 3 failed attempts. Alarm on the DLQ's depth so a person looks at it.",
    apply: (a) => addEdge(addNode(a, queue("dlq", "orders-dlq")), "q", "dlq"),
  },
};

// ---- 3. partial batch failure -------------------------------------------------------

const BATCH_BROKEN = `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const p = JSON.parse(record.body);
    if (p.card.endsWith("-7")) throw new Error(\`Card declined for \${p.paymentId}\`);
    await ctx.s3.put(\`charges/\${p.paymentId}-\${ctx.awsRequestId}.json\`, p);
    console.log("charged", p.paymentId);
  }
}
`;
const BATCH_FIXED = `export async function handler(event, ctx) {
  const batchItemFailures = [];
  for (const record of event.Records) {
    try {
      const p = JSON.parse(record.body);
      if (p.card.endsWith("-7")) throw new Error(\`Card declined for \${p.paymentId}\`);
      await ctx.s3.put(\`charges/\${p.paymentId}-\${ctx.awsRequestId}.json\`, p);
      console.log("charged", p.paymentId);
    } catch (err) {
      console.log("failed", record.messageId, err.message);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  // Only the failed messages go back on the queue.
  return { batchItemFailures };
}
`;

const partialBatch: Drill = {
  id: "partial-batch",
  title: "One bad record fails the whole batch",
  symptom: "Customers get charged three times, and good payments land in the DLQ.",
  watch: "10 payments arrive in one batch of 10. The card ending in -7 is declined. Watch what happens to the other 9.",
  why: "When a batch handler throws, SQS treats the whole batch as failed. All 10 messages come back, including the 6 that were already charged, and after 3 attempts all of them go to the DLQ.",
  arch: {
    name: "Drill: partial batch failure",
    nodes: [
      queue("q", "payments", { batchSize: 10, visibilityTimeoutSec: 3, maxReceiveCount: 3 }),
      queue("dlq", "payments-dlq"),
      fn("charge", "charge-batch", BATCH_BROKEN, { durationMs: 200 }),
      bucket("ledger", "charges-ledger"),
    ],
    edges: [edge("q", "charge"), edge("q", "dlq"), edge("charge", "ledger")],
  },
  injection: { nodeId: "q", payload: '{ "paymentId": "pay-{{i}}", "card": "4242-{{i}}" }', count: 10, intervalMs: 0 },
  check(events) {
    const puts = all(events, "s3_put", "ledger");
    const paid = new Set(puts.map((p) => p.key.replace(/-inv-\d+\.json$/, ""))).size;
    const dlq = all(events, "to_dlq", "q").length;
    if (puts.length > paid || dlq > 1) return { ok: false, headline: `1 declined card → ${puts.length} charges for ${paid} customers, and ${dlq} messages in the DLQ (${Math.max(0, dlq - 1)} of them were fine).` };
    return { ok: true, headline: `${paid} customers charged exactly once. Only the declined payment went to the DLQ.` };
  },
  fix: {
    label: "Report partial batch failures",
    explain: "The handler now catches each record's error and returns { batchItemFailures }, so only the failed message is retried. In AWS, also turn on ReportBatchItemFailures on the event source mapping.",
    apply: (a) => setCode(a, "charge", BATCH_FIXED),
  },
};

// ---- 4. traffic spike ------------------------------------------------------------------

const spike: Drill = {
  id: "traffic-spike",
  title: "Traffic spike throttles a synchronous API",
  symptom: "Sign-ups fail with 429 during a launch.",
  watch: "20 sign-ups arrive in one second. The Lambda can only run 2 at a time (reserved concurrency) and each takes 0.8 s. Watch the API responses.",
  why: "API Gateway → Lambda is synchronous. When every allowed concurrent invocation is busy, the request is throttled and the caller gets a 429. Unless the client retries, that sign-up is lost.",
  arch: {
    name: "Drill: traffic spike",
    nodes: [
      { id: "api", type: "apigw", name: "signup-api", config: {} },
      fn(
        "create",
        "create-account",
        `export async function handler(event, ctx) {
  // Works for both the API (event.body) and an SQS queue (event.Records).
  const bodies = event.Records ? event.Records.map((r) => r.body) : [event.body];
  for (const body of bodies) {
    const user = JSON.parse(body);
    await ctx.dynamo.put({ email: user.email, plan: "free" });
    console.log("account created", user.email);
  }
  return { statusCode: 201, body: { ok: true } };
}
`,
        { concurrency: 2, durationMs: 800 },
      ),
      table("accounts", "accounts", "email"),
    ],
    edges: [edge("api", "create"), edge("create", "accounts")],
  },
  injection: { nodeId: "api", payload: '{ "email": "user{{i}}@example.com" }', count: 20, intervalMs: 50 },
  check(events) {
    const responses = all(events, "api_response", "api");
    const throttled = responses.filter((r) => r.status === 429).length;
    const saved = all(events, "ddb_put", "accounts").length;
    if (throttled) return { ok: false, headline: `${throttled} of ${responses.length} sign-ups got 429 Too Many Requests. Only ${saved} accounts were created.` };
    const last = all(events, "ddb_put", "accounts").at(-1)?.t ?? 0;
    return { ok: true, headline: `All ${responses.length} sign-ups accepted instantly and all ${saved} accounts created within ${seconds(last)}. The queue absorbed the spike.` };
  },
  fix: {
    label: "Put a queue in front of the Lambda",
    explain: "The API now drops each request on a queue and returns 200 straight away. The Lambda drains the queue at the pace its concurrency allows. The trade-off: the caller no longer gets the result in the response.",
    apply: (a) => addEdge(addEdge(removeEdge(addNode(a, queue("buffer", "signups-queue", { batchSize: 5 })), "api", "create"), "api", "buffer"), "buffer", "create"),
  },
};

// ---- 5. recursive S3 trigger -------------------------------------------------------------

const loop: Drill = {
  id: "recursive-loop",
  title: "S3 trigger writes back to its own bucket",
  symptom: "2 uploads, thousands of invocations, a surprise bill.",
  watch: "The thumbnail Lambda is triggered by uploads to photos, and writes its thumbnail to the same bucket. Upload 2 photos and watch the invocation count.",
  why: "Every object written to the bucket fires the trigger again, including the Lambda's own output, so it invokes itself forever. AWS can detect and stop some recursive loops, but don't rely on it: you pay until it does.",
  arch: {
    name: "Drill: recursive loop",
    nodes: [
      bucket("photos", "photos"),
      fn(
        "thumb",
        "make-thumbnail",
        `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const key = record.s3.object.key;
    const thumbKey = "thumbnails/" + key.split("/").pop();
    await ctx.s3.put(thumbKey, { source: key, width: 128 });
    console.log("thumbnail written", thumbKey);
  }
}
`,
        { durationMs: 150 },
      ),
    ],
    edges: [edge("photos", "thumb"), edge("thumb", "photos")],
  },
  injection: { nodeId: "photos", key: "uploads/photo-{{i}}.jpg", payload: '{ "pixels": "…" }', count: 2, intervalMs: 300 },
  limits: { maxEvents: 450 },
  check(events) {
    const uploads = all(events, "inject").length;
    const invocations = all(events, "invoke_start", "thumb").length;
    if (runEnd(events)?.reason === "event_limit") return { ok: false, headline: `${uploads} uploads → ${invocations} invocations and counting. The simulator stopped it; AWS would keep going.` };
    return { ok: true, headline: `${uploads} uploads → ${invocations} invocations. The loop is gone.` };
  },
  fix: {
    label: "Write thumbnails to a separate bucket",
    explain: "Thumbnails now go to their own bucket, which has no trigger. (A prefix filter on the trigger, such as uploads/ only, works too.)",
    apply: (a) => addEdge(removeEdge(addNode(a, bucket("thumbs", "thumbnails")), "thumb", "photos"), "thumb", "thumbs"),
  },
};

// ---- 6. lost async events ------------------------------------------------------------------

const lost: Drill = {
  id: "lost-events",
  title: "Async failures silently drop events",
  symptom: "Some webhooks are never delivered, and nothing alerts.",
  watch: "SNS invokes the Lambda directly. The partner's API is flaky (the chaos panel fails 60% of calls). Watch the Lost counter.",
  why: "An asynchronous invoke (from SNS, S3 or EventBridge) is retried twice. After that the event is discarded unless the function has an on-failure destination or a DLQ. Nobody gets an error.",
  arch: {
    name: "Drill: lost events",
    nodes: [
      { id: "topic", type: "sns", name: "payment-events", config: {} },
      fn(
        "notify",
        "notify-partner",
        `export async function handler(event, ctx) {
  for (const record of event.Records) {
    // From SNS directly (record.Sns.Message) or through a queue (record.body).
    const msg = JSON.parse(record.Sns ? record.Sns.Message : record.body);
    await ctx.s3.put(\`webhooks/\${msg.paymentId}.json\`, { delivered: true, ...msg });
    console.log("webhook delivered for", msg.paymentId);
  }
}
`,
      ),
      bucket("log", "webhook-log"),
    ],
    edges: [edge("topic", "notify"), edge("notify", "log")],
  },
  injection: { nodeId: "topic", payload: '{ "paymentId": "pay-{{i}}", "status": "SETTLED" }', count: 10, intervalMs: 150 },
  chaos: { errorPct: 60 },
  check(events) {
    const sent = all(events, "inject").length;
    const dropped = all(events, "dropped", "notify").length;
    const delivered = new Set(all(events, "s3_put", "log").map((p) => p.key)).size;
    const dlq = all(events, "to_dlq").length;
    if (dropped) return { ok: false, headline: `${dropped} of ${sent} webhooks ${dropped === 1 ? "was" : "were"} silently discarded after 3 attempts. Only ${delivered} delivered.` };
    return { ok: true, headline: `0 lost: ${delivered} of ${sent} delivered${dlq ? `, ${dlq} parked in the DLQ to replay later` : ""}.` };
  },
  fix: {
    label: "Subscribe a queue (with a DLQ) instead",
    explain: "SNS now delivers to a queue, and the Lambda polls it. Failures retry up to 5 times; anything still failing waits in the DLQ for a replay instead of disappearing.",
    apply: (a) => {
      let x = addNode(a, queue("q", "partner-queue", { visibilityTimeoutSec: 2, maxReceiveCount: 5 }));
      x = addNode(x, queue("dlq", "partner-dlq"));
      x = removeEdge(x, "topic", "notify");
      return addEdge(addEdge(addEdge(x, "topic", "q"), "q", "notify"), "q", "dlq");
    },
  },
};

// ---- 7. duplicate deliveries ----------------------------------------------------------------

const idem = TEMPLATES.find((t) => t.id === "idempotency")!;
const duplicates: Drill = {
  id: "duplicates",
  title: "At-least-once delivery charges twice",
  symptom: "5 payments, 7 charges.",
  watch: "SQS standard queues deliver at least once; the chaos panel makes half the messages arrive twice. Count the charges in the ledger.",
  why: "A duplicate delivery runs the handler again with the same payment. Any side effect that isn't idempotent (charging a card, sending an email) happens twice.",
  arch: { ...structuredClone(idem.arch), name: "Drill: duplicate deliveries" },
  injection: { ...idem.injection },
  chaos: { ...idem.chaos },
  check(events) {
    const puts = all(events, "s3_put", "ledger");
    const payments = new Set(puts.map((p) => p.key.replace(/-inv-\d+\.json$/, ""))).size;
    if (puts.length > payments) return { ok: false, headline: `${payments} payments, ${puts.length} charges. ${puts.length - payments} customers were charged twice.` };
    return { ok: true, headline: `${payments} payments, ${puts.length} charges. Duplicates were skipped by the conditional write.` };
  },
  fix: {
    label: "Make the handler idempotent",
    explain: "Before charging, the handler does a conditional write of the paymentId (ifNotExists). A duplicate fails the condition and is skipped.",
    apply: (a) => ({
      ...a,
      nodes: a.nodes.map((n) => (n.config.lambda ? { ...n, config: { ...n.config, lambda: { ...n.config.lambda, code: n.config.lambda.code.replace("const IDEMPOTENT = false", "const IDEMPOTENT = true") } } } : n)),
    }),
  },
};

// ---- 8. database connections ------------------------------------------------------------

const connections: Drill = {
  id: "rds-connections",
  title: "Lambda burst exhausts database connections",
  symptom: "A traffic spike, and the database refuses most orders.",
  watch: "40 orders arrive at once. The Lambda scales out to 40 copies, each opening its own connection to a database that allows 10. Count the refused inserts.",
  why: "Lambda scales by running more copies, and without pooling each copy holds its own database connection. Relational databases have a hard connection limit, so a burst that Lambda handles easily takes the database down. RDS Proxy keeps a shared pool and multiplexes the copies over it.",
  arch: {
    name: "Drill: database connections",
    nodes: [
      queue("q", "orders-queue", { batchSize: 1, visibilityTimeoutSec: 30, maxReceiveCount: 2 }),
      fn(
        "save",
        "save-order",
        `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    await ctx.rds.insert("orders", { id: order.orderId, amount: order.amount });
  }
}
`,
        { concurrency: 100, durationMs: 800 },
      ),
      svc("db", "rds", "orders-db", { rds: { maxConnections: 10, proxy: false } }),
      queue("dlq", "orders-dlq"),
    ],
    edges: [edge("q", "save"), edge("save", "db"), edge("q", "dlq")],
  },
  injection: { nodeId: "q", payload: '{ "orderId": "ord-{{i}}", "amount": 30 }', count: 40, intervalMs: 0 },
  check(events) {
    const refused = all(events, "rds", "db").filter((r) => r.error === "too many connections").length;
    const saved = all(events, "rds", "db").filter((r) => r.op === "insert" && !r.error).length;
    if (refused) return { ok: false, headline: `${refused} inserts refused with "too many clients"; ${saved} of 40 orders saved, the rest retried or went to the DLQ.` };
    return { ok: true, headline: `All ${saved} orders saved; no connection errors.` };
  },
  fix: {
    label: "Put RDS Proxy in front of the database",
    explain: "The proxy pools connections, so 40 Lambda copies share a few database connections instead of each opening its own. Capping the Lambda's concurrency at the connection limit also works, at the cost of throughput.",
    apply: (a) => ({ ...a, nodes: a.nodes.map((n) => (n.id === "db" ? { ...n, config: { rds: { ...n.config.rds!, proxy: true } } } : n)) }),
  },
};

// ---- 9. poison record in a stream ---------------------------------------------------------

const poisonRecord: Drill = {
  id: "kinesis-poison",
  title: "Poison record blocks a Kinesis shard",
  symptom: "One bad event stalls everything behind it, then a whole batch vanishes.",
  watch: "Event 4 is for a deleted account, and the handler throws on it. Lambda retries the whole batch, and nothing else on that shard moves until the retries run out. Then the batch, good events included, is skipped.",
  why: "Stream consumers keep records in order, so a failing batch is retried and blocks its shard instead of being set aside like an SQS message. When the retries run out the whole batch is skipped: the good records in it are lost along with the bad one.",
  arch: {
    name: "Drill: poison record",
    nodes: [
      svc("events", "kinesis", "user-events", { kinesis: { shards: 1, batchSize: 3, maxRetries: 3 } }),
      fn(
        "profile",
        "update-profile",
        `const DELETED = new Set(["u-4"]); // accounts the profile store no longer has

export async function handler(event, ctx) {
  for (const record of event.Records) {
    const e = JSON.parse(atob(record.kinesis.data));
    if (DELETED.has(e.user)) throw new Error(\`No profile for \${e.user}\`);
    await ctx.dynamo.put({ userId: e.user, lastSeen: e.n });
  }
}
`,
      ),
      table("profiles", "profiles", "userId"),
    ],
    edges: [edge("events", "profile"), edge("profile", "profiles")],
  },
  injection: { nodeId: "events", payload: '{ "n": {{i}}, "user": "u-{{i}}" }', key: "all", count: 9, intervalMs: 150 },
  check(events) {
    const lost = all(events, "dropped", "events").length;
    const saved = all(events, "ddb_put", "profiles").length;
    if (lost) return { ok: false, headline: `${saved} of 9 events saved. The batch with event 4 was retried, blocked the shard, then skipped with the good events in it.` };
    return { ok: true, headline: `${saved} of 9 events saved; event 4 was logged and skipped on its own.` };
  },
  fix: {
    label: "Skip bad records instead of throwing",
    explain: "The handler checks each record and logs the ones it can't use instead of failing the batch. (Reporting batchItemFailures or adding an on-failure destination are the other ways out.)",
    apply: (a) =>
      setCode(
        a,
        "profile",
        `const DELETED = new Set(["u-4"]); // accounts the profile store no longer has

export async function handler(event, ctx) {
  for (const record of event.Records) {
    const e = JSON.parse(atob(record.kinesis.data));
    if (DELETED.has(e.user)) {
      console.warn("skipping event for deleted account", e.user, record.kinesis.sequenceNumber);
      continue;
    }
    await ctx.dynamo.put({ userId: e.user, lastSeen: e.n });
  }
}
`,
      ),
  },
};

// ---- 10. server capacity ------------------------------------------------------------------

const capacity: Drill = {
  id: "server-capacity",
  title: "Fixed servers behind a load balancer",
  symptom: "A flash sale, and a third of shoppers get 503.",
  watch: "60 requests arrive within a second. 2 EC2 instances × 2 workers can run 4 at a time and queue 20 more. Count the 503s.",
  why: "Unlike Lambda, servers have a fixed capacity. When every worker is busy, requests wait; when the wait queue is full, the load balancer turns them away. Auto Scaling adds instances, but it takes minutes, so you need headroom or a queue in front for spikes.",
  arch: {
    name: "Drill: server capacity",
    nodes: [
      svc("lb", "alb", "shop-lb"),
      {
        id: "web",
        type: "ec2",
        name: "shop-servers",
        config: {
          lambda: {
            ...svc("x", "ec2", "x").config.lambda!,
            instances: 2,
            concurrency: 2,
            durationMs: 300,
            code: `export async function handler(event) {
  const order = JSON.parse(event.body);
  return { statusCode: 200, body: JSON.stringify({ ok: true, item: order.item }) };
}
`,
          },
        },
      },
    ],
    edges: [edge("lb", "web")],
  },
  injection: { nodeId: "lb", payload: '{ "item": "sneakers-{{i}}" }', count: 60, intervalMs: 15 },
  check(events) {
    const r = all(events, "api_response", "lb");
    const bad = r.filter((x) => x.status === 503).length;
    if (bad) return { ok: false, headline: `${bad} of ${r.length} requests got 503: the servers and their wait queues were full.` };
    return { ok: true, headline: `All ${r.length} requests served.` };
  },
  fix: {
    label: "Run 6 instances",
    explain: "Three times the capacity absorbs the spike. In production, scale on request count with enough headroom, since new instances take minutes to start.",
    apply: (a) => ({ ...a, nodes: a.nodes.map((n) => (n.id === "web" ? { ...n, config: { lambda: { ...n.config.lambda!, instances: 6 } } } : n)) }),
  },
};

export const DRILLS: Drill[] = [duplicates, visibility, partialBatch, noDlq, spike, lost, loop, connections, poisonRecord, capacity];

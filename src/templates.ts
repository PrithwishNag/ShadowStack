import type { Architecture, Chaos, Injection, ServiceNode } from "./model";
import { DEFAULT_LAMBDA, DEFAULT_SQS, NO_CHAOS } from "./model";

export interface Template {
  id: string;
  title: string;
  blurb: string;
  arch: Architecture;
  injection: Injection;
  chaos?: Partial<Chaos>;
}

export const fn = (id: string, name: string, code: string, extra: Partial<typeof DEFAULT_LAMBDA> = {}): ServiceNode => ({
  id,
  type: "lambda",
  name,
  config: { lambda: { ...DEFAULT_LAMBDA, ...extra, code } },
});
export const queue = (id: string, name: string, extra: Partial<typeof DEFAULT_SQS> = {}): ServiceNode => ({ id, type: "sqs", name, config: { sqs: { ...DEFAULT_SQS, ...extra } } });
export const bucket = (id: string, name: string): ServiceNode => ({ id, type: "s3", name, config: {} });
export const table = (id: string, name: string, partitionKey: string): ServiceNode => ({ id, type: "dynamodb", name, config: { dynamodb: { partitionKey } } });
export const edge = (source: string, target: string) => ({ id: `${source}->${target}`, source, target });

export const TEMPLATES: Template[] = [
  {
    id: "order-pipeline",
    title: "Queue → Lambda → S3 (with DLQ)",
    blurb: "Orders arrive on a queue, a Lambda turns each into an invoice in S3. Bad orders retry, then land in the DLQ. Try an order with \"amount\": 0.",
    arch: {
      name: "Order pipeline",
      nodes: [
        queue("orders", "orders", { visibilityTimeoutSec: 10, maxReceiveCount: 3 }),
        fn(
          "process",
          "process-order",
          `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    if (!(order.amount > 0)) {
      throw new Error(\`Invalid amount for \${order.orderId}\`);
    }
    const invoice = {
      ...order,
      tax: +(order.amount * 0.18).toFixed(2),
      total: +(order.amount * 1.18).toFixed(2),
    };
    await ctx.s3.put(\`invoices/\${order.orderId}.json\`, invoice);
    console.log("invoice stored for", order.orderId);
  }
}
`,
        ),
        queue("dlq", "orders-dlq"),
        bucket("invoices", "invoices"),
      ],
      edges: [edge("orders", "process"), edge("orders", "dlq"), edge("process", "invoices")],
    },
    injection: { nodeId: "orders", payload: '{ "orderId": "ord-{{i}}", "amount": 250 }', count: 5, intervalMs: 400 },
  },
  {
    id: "api-crud",
    title: "API → Lambda → DynamoDB",
    blurb: "A REST endpoint validates the request and saves it. Watch the HTTP responses, including the 400 when customer is missing.",
    arch: {
      name: "Create order API",
      nodes: [
        { id: "api", type: "apigw", name: "orders-api", config: {} },
        fn(
          "create",
          "create-order",
          `export async function handler(event, ctx) {
  const body = JSON.parse(event.body || "{}");
  if (!body.customer) {
    return { statusCode: 400, body: { error: "customer is required" } };
  }
  const order = {
    orderId: ctx.awsRequestId,
    customer: body.customer,
    items: body.items ?? [],
    status: "NEW",
  };
  await ctx.dynamo.put(order);
  return { statusCode: 201, body: order };
}
`,
        ),
        table("orders-table", "orders-table", "orderId"),
      ],
      edges: [edge("api", "create"), edge("create", "orders-table")],
    },
    injection: { nodeId: "api", payload: '{ "customer": "cust-{{i}}", "items": ["book"] }', count: 3, intervalMs: 500 },
  },
  {
    id: "upload-processing",
    title: "S3 upload → Lambda → S3",
    blurb: "Uploading a file triggers a Lambda that reads it and writes a summary to a second bucket.",
    arch: {
      name: "Document processing",
      nodes: [
        bucket("uploads", "uploads"),
        fn(
          "summarise",
          "summarise-doc",
          `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const key = record.s3.object.key;
    const doc = JSON.parse(await ctx.s3.get(key, { bucket: "uploads" }));
    const words = String(doc.text ?? "").split(/\\s+/).filter(Boolean);
    await ctx.s3.put(
      key.replace("uploads/", "summaries/"),
      { source: key, title: doc.title, wordCount: words.length },
      { bucket: "summaries" },
    );
  }
}
`,
        ),
        bucket("summaries", "summaries"),
      ],
      edges: [edge("uploads", "summarise"), edge("summarise", "uploads"), edge("summarise", "summaries")],
    },
    injection: {
      nodeId: "uploads",
      key: "uploads/doc-{{i}}.json",
      payload: '{ "title": "Doc {{i}}", "text": "hello world from document number {{i}}" }',
      count: 3,
      intervalMs: 600,
    },
  },
  {
    id: "fanout",
    title: "SNS fan-out to two queues",
    blurb: "One event, two independent consumers: email and analytics each get their own copy through their own queue.",
    arch: {
      name: "Order events fan-out",
      nodes: [
        { id: "topic", type: "sns", name: "order-events", config: {} },
        queue("email-q", "email-queue"),
        queue("analytics-q", "analytics-queue", { batchSize: 5 }),
        fn(
          "email",
          "send-email",
          `export async function handler(event) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    console.log(\`emailing \${order.customer} about \${order.orderId}\`);
  }
}
`,
        ),
        fn(
          "analytics",
          "record-analytics",
          `export async function handler(event, ctx) {
  console.log("batch of", event.Records.length);
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    await ctx.dynamo.put({ orderId: order.orderId, total: order.total, day: "2026-12-11" });
  }
}
`,
        ),
        table("stats", "order-stats", "orderId"),
      ],
      edges: [edge("topic", "email-q"), edge("topic", "analytics-q"), edge("email-q", "email"), edge("analytics-q", "analytics"), edge("analytics", "stats")],
    },
    injection: { nodeId: "topic", payload: '{ "orderId": "ord-{{i}}", "customer": "cust-{{i}}", "total": 99 }', count: 6, intervalMs: 150 },
  },
  {
    id: "idempotency",
    title: "Duplicate deliveries vs. idempotency",
    blurb: "SQS delivers at least once. With duplicates switched on, 5 payments become more than 5 charges. Set IDEMPOTENT = true in the Lambda and run again.",
    arch: {
      name: "Payments",
      nodes: [
        queue("payments", "payments"),
        fn(
          "charge",
          "charge-card",
          `const IDEMPOTENT = false; // flip to true and run again

export async function handler(event, ctx) {
  for (const record of event.Records) {
    const payment = JSON.parse(record.body);

    if (IDEMPOTENT) {
      try {
        // Conditional write: succeeds only the first time we see this payment.
        await ctx.dynamo.put({ paymentId: payment.paymentId }, { ifNotExists: true });
      } catch (err) {
        if (err.name === "ConditionalCheckFailedException") {
          console.log("duplicate delivery, skipping", payment.paymentId);
          continue;
        }
        throw err;
      }
    }

    // Charging the card is the side effect we must not repeat.
    await ctx.s3.put(\`charges/\${payment.paymentId}-\${ctx.awsRequestId}.json\`, payment);
    console.log("charged", payment.paymentId, payment.amount);
  }
}
`,
        ),
        table("processed", "processed-payments", "paymentId"),
        bucket("ledger", "charges-ledger"),
      ],
      edges: [edge("payments", "charge"), edge("charge", "processed"), edge("charge", "ledger")],
    },
    injection: { nodeId: "payments", payload: '{ "paymentId": "pay-{{i}}", "amount": 49.99 }', count: 5, intervalMs: 300 },
    chaos: { duplicatePct: 50 },
  },
  {
    id: "checkout",
    title: "E-commerce checkout (16 services)",
    blurb: "A full checkout: the API saves the order and publishes an event. SNS fans it out to payments, inventory and analytics. A paid order writes a receipt to S3, which triggers the receipt email. The card ending in -4 is declined: watch it retry, then land in the payment DLQ while the other orders finish.",
    arch: {
      name: "E-commerce checkout",
      nodes: [
        { id: "api", type: "apigw", name: "checkout-api", config: {} },
        fn(
          "place",
          "place-order",
          `export async function handler(event, ctx) {
  const body = JSON.parse(event.body || "{}");
  if (!body.customer || !Array.isArray(body.items) || body.items.length === 0) {
    return { statusCode: 400, body: { error: "customer and items are required" } };
  }
  const total = body.items.reduce((sum, i) => sum + i.qty * i.price, 0);
  const order = {
    orderId: "ord-" + ctx.awsRequestId.slice(0, 8),
    customer: body.customer,
    card: body.card,
    items: body.items,
    total,
    status: "PENDING_PAYMENT",
  };
  await ctx.dynamo.put(order);
  await ctx.sns.publish({ type: "OrderPlaced", ...order });
  console.log("order placed", order.orderId, "total", total);
  return { statusCode: 201, body: { orderId: order.orderId, status: order.status } };
}
`,
        ),
        table("orders", "orders-table", "orderId"),
        { id: "events", type: "sns", name: "order-events", config: {} },

        queue("pay-q", "payment-queue", { visibilityTimeoutSec: 5, maxReceiveCount: 3 }),
        queue("pay-dlq", "payment-dlq"),
        fn(
          "charge",
          "charge-payment",
          `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    if (String(order.card).endsWith("-4")) {
      throw new Error(\`Card declined for \${order.orderId}\`);
    }
    const receipt = {
      orderId: order.orderId,
      customer: order.customer,
      amount: order.total,
      chargedAt: new Date().toISOString(),
    };
    await ctx.s3.put(\`receipts/\${order.orderId}.json\`, receipt);
    const saved = await ctx.dynamo.get(order.orderId);
    await ctx.dynamo.put({ ...saved, status: "PAID" });
    console.log("charged", order.orderId, order.total);
  }
}
`,
          { durationMs: 250 },
        ),
        bucket("receipts", "receipts"),
        fn(
          "email",
          "send-receipt",
          `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const key = record.s3.object.key;
    const receipt = JSON.parse(await ctx.s3.get(key, { bucket: "receipts" }));
    const email = {
      to: \`\${receipt.customer}@example.com\`,
      subject: \`Your receipt for \${receipt.orderId}\`,
      text: \`We charged \${receipt.amount}. Thanks for shopping!\`,
    };
    await ctx.s3.put(\`outbox/\${receipt.orderId}.eml.json\`, email, { bucket: "email-outbox" });
    console.log("queued email to", email.to);
  }
}
`,
        ),
        bucket("outbox", "email-outbox"),

        queue("inv-q", "inventory-queue", { batchSize: 5 }),
        fn(
          "reserve",
          "reserve-stock",
          `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    for (const item of order.items) {
      try {
        // One reservation per order + SKU, so a redelivered message can't reserve twice.
        await ctx.dynamo.put(
          { reservationId: \`\${order.orderId}#\${item.sku}\`, sku: item.sku, qty: item.qty },
          { ifNotExists: true },
        );
        console.log("reserved", item.qty, "x", item.sku, "for", order.orderId);
      } catch (err) {
        if (err.name !== "ConditionalCheckFailedException") throw err;
        console.log("already reserved", order.orderId, item.sku);
      }
    }
  }
}
`,
        ),
        table("inventory", "stock-reservations", "reservationId"),

        queue("an-q", "analytics-queue", { batchSize: 10 }),
        fn(
          "analytics",
          "record-analytics",
          `export async function handler(event, ctx) {
  console.log("analytics batch of", event.Records.length);
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    await ctx.dynamo.put({ orderId: order.orderId, total: order.total, itemCount: order.items.length });
  }
}
`,
        ),
        table("stats", "order-stats", "orderId"),
      ],
      edges: [
        edge("api", "place"),
        edge("place", "orders"),
        edge("place", "events"),
        edge("events", "pay-q"),
        edge("events", "inv-q"),
        edge("events", "an-q"),
        edge("pay-q", "charge"),
        edge("pay-q", "pay-dlq"),
        edge("charge", "receipts"),
        edge("charge", "orders"),
        edge("receipts", "email"),
        edge("email", "receipts"),
        edge("email", "outbox"),
        edge("inv-q", "reserve"),
        edge("reserve", "inventory"),
        edge("an-q", "analytics"),
        edge("analytics", "stats"),
      ],
    },
    injection: {
      nodeId: "api",
      payload: '{ "customer": "cust-{{i}}", "card": "4242-{{i}}", "items": [{ "sku": "SKU-10{{i}}", "qty": 2, "price": 499 }] }',
      count: 6,
      intervalMs: 350,
    },
  },
  {
    id: "eventbridge",
    title: "EventBridge rules (event-driven orders)",
    blurb: "Order events go to an EventBridge bus. Rules route them by pattern: billing gets every OrderPlaced, fraud-check only orders over 300, and an audit queue gets everything. The test orders go from 100 to 600, so fraud-check sees 3 of the 6.",
    arch: {
      name: "Event-driven orders",
      nodes: [
        {
          id: "bus",
          type: "eventbridge",
          name: "orders-bus",
          config: {
            eventbridge: {
              rules: {
                billing: '{ "detail-type": ["OrderPlaced"] }',
                fraud: '{ "detail-type": ["OrderPlaced"], "detail": { "amount": [{ "numeric": [">", 300] }] } }',
                "audit-q": "{}",
              },
            },
          },
        },
        fn(
          "billing",
          "billing",
          `export async function handler(event, ctx) {
  const order = event.detail;
  await ctx.dynamo.put({ orderId: order.orderId, amount: order.amount, status: "INVOICED" });
  console.log("invoiced", order.orderId, order.amount);
}
`,
        ),
        table("invoices", "invoices", "orderId"),
        fn(
          "fraud",
          "fraud-check",
          `export async function handler(event, ctx) {
  const order = event.detail;
  console.log("reviewing large order", order.orderId, order.amount);
  await ctx.s3.put(\`reviews/\${order.orderId}.json\`, { orderId: order.orderId, amount: order.amount, risk: "manual-review" });
}
`,
        ),
        bucket("reviews", "fraud-reviews"),
        queue("audit-q", "audit-queue", { batchSize: 10 }),
        fn(
          "audit",
          "write-audit-log",
          `export async function handler(event, ctx) {
  for (const record of event.Records) {
    const e = JSON.parse(record.body);
    await ctx.s3.put(\`audit/\${e.id}.json\`, { type: e["detail-type"], source: e.source, at: e.time });
  }
}
`,
        ),
        bucket("audit-log", "audit-log"),
      ],
      edges: [
        edge("bus", "billing"),
        edge("billing", "invoices"),
        edge("bus", "fraud"),
        edge("fraud", "reviews"),
        edge("bus", "audit-q"),
        edge("audit-q", "audit"),
        edge("audit", "audit-log"),
      ],
    },
    injection: {
      nodeId: "bus",
      payload: '{ "source": "shop.orders", "detail-type": "OrderPlaced", "detail": { "orderId": "ord-{{i}}", "amount": {{i}}00 } }',
      count: 6,
      intervalMs: 300,
    },
  },
];

export const templateChaos = (t: Template): Chaos => ({ ...NO_CHAOS, ...t.chaos });

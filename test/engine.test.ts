import { describe, expect, it } from "vitest";
import { simulate, type LambdaRunner } from "../src/sim/engine";
import { formatLog, makeCtx } from "../src/sim/ctx";
import type { SimEvent } from "../src/sim/events";
import { NO_CHAOS, validate, type Architecture, type Chaos, type Injection } from "../src/model";
import { TEMPLATES, templateChaos } from "../src/templates";

/** Runs handler code in-process (the browser uses a sandboxed worker instead). */
function inProcessRunner(): LambdaRunner {
  return {
    async invoke(fn, event, invId, call) {
      const logs: string[] = [];
      const fakeConsole = { log: (...a: unknown[]) => logs.push(formatLog(a)), error: (...a: unknown[]) => logs.push(formatLog(a)), warn: (...a: unknown[]) => logs.push(formatLog(a)) };
      try {
        const handler = new Function("console", fn.config.lambda!.code.replace(/\bexport\s+/g, "") + "\nreturn handler;")(fakeConsole);
        const out = await handler(event, makeCtx(call, { functionName: fn.name, awsRequestId: invId }));
        return { status: "ok", output: out === undefined ? null : JSON.parse(JSON.stringify(out)), logs };
      } catch (err) {
        const e = err as Error;
        return { status: "error", error: `${e.name}: ${e.message}`, logs };
      }
    },
    dispose() {},
  };
}

const tpl = (id: string) => structuredClone(TEMPLATES.find((t) => t.id === id)!);
const run = (arch: Architecture, inj: Injection, chaos: Chaos = NO_CHAOS) => simulate(arch, [inj], chaos, inProcessRunner());
const of = <T extends SimEvent["type"]>(evs: SimEvent[], type: T) => evs.filter((e) => e.type === type) as Extract<SimEvent, { type: T }>[];
const end = (evs: SimEvent[]) => evs[evs.length - 1] as Extract<SimEvent, { type: "run_end" }>;

describe("templates", () => {
  it("are all valid", () => {
    for (const t of TEMPLATES) expect(validate(t.arch), t.id).toEqual([]);
  });
});

describe("SQS -> Lambda -> S3", () => {
  it("processes every message once and stores the results", async () => {
    const t = tpl("order-pipeline");
    const evs = await run(t.arch, t.injection);
    expect(of(evs, "invoke_end").every((e) => e.status === "ok")).toBe(true);
    expect(of(evs, "s3_put").map((e) => e.key).sort()).toEqual([1, 2, 3, 4, 5].map((i) => `invoices/ord-${i}.json`));
    expect(of(evs, "delete")).toHaveLength(5);
    expect(JSON.parse(of(evs, "s3_put")[0].body).total).toBe(295);
    expect(of(evs, "flow").length).toBeGreaterThan(0);
  });

  it("retries a poison message after the visibility timeout, then moves it to the DLQ", async () => {
    const t = tpl("order-pipeline");
    const evs = await run(t.arch, { ...t.injection, payload: '{ "orderId": "bad", "amount": 0 }', count: 1 });
    const fails = of(evs, "invoke_end");
    expect(fails).toHaveLength(3); // maxReceiveCount = 3
    expect(fails.every((e) => e.status === "error")).toBe(true);
    const receives = of(evs, "receive");
    expect(receives[1].t - receives[0].t).toBeGreaterThanOrEqual(10_000); // visibility timeout 10s
    const dlq = of(evs, "to_dlq");
    expect(dlq).toHaveLength(1);
    expect(of(evs, "enqueue").some((e) => e.nodeId === "dlq")).toBe(true);
    expect(end(evs).stats.dlq).toBe(1);
  });
});

describe("API Gateway -> Lambda -> DynamoDB", () => {
  it("returns the handler's status codes", async () => {
    const t = tpl("api-crud");
    const ok = await run(t.arch, t.injection);
    expect(of(ok, "api_response").map((r) => r.status)).toEqual([201, 201, 201]);
    expect(of(ok, "ddb_put")).toHaveLength(3);
    const bad = await run(t.arch, { ...t.injection, payload: "{}", count: 1 });
    expect(of(bad, "api_response")[0].status).toBe(400);
  });

  it("returns 502 when the handler throws", async () => {
    const t = tpl("api-crud");
    const evs = await run(t.arch, { ...t.injection, count: 1 }, { ...NO_CHAOS, errorPct: 100 });
    expect(of(evs, "api_response")[0].status).toBe(502);
  });
});

describe("S3 upload -> Lambda -> S3", () => {
  it("reads the uploaded object and writes a summary, without looping", async () => {
    const t = tpl("upload-processing");
    const evs = await run(t.arch, t.injection);
    const summaries = of(evs, "s3_put").filter((e) => e.nodeId === "summaries");
    expect(summaries).toHaveLength(3);
    expect(JSON.parse(summaries[0].body).wordCount).toBe(6);
    expect(of(evs, "invoke_start")).toHaveLength(3);
  });

  it("retries failed async invocations twice, then drops the event", async () => {
    const t = tpl("upload-processing");
    const evs = await run(t.arch, { ...t.injection, count: 1 }, { ...NO_CHAOS, errorPct: 100 });
    expect(of(evs, "invoke_start").map((e) => e.attempt)).toEqual([1, 2, 3]);
    expect(of(evs, "dropped")).toHaveLength(1);
  });
});

describe("SNS fan-out", () => {
  it("delivers a copy to every subscriber and batches on the analytics queue", async () => {
    const t = tpl("fanout");
    const evs = await run(t.arch, { ...t.injection, intervalMs: 0 });
    expect(of(evs, "invoke_start").filter((e) => e.nodeId === "email")).toHaveLength(6);
    const analytics = of(evs, "invoke_start").filter((e) => e.nodeId === "analytics");
    expect(analytics.length).toBeLessThan(6); // batchSize 5
    expect(of(evs, "ddb_put").filter((e) => e.nodeId === "stats")).toHaveLength(6);
  });
});

describe("idempotency demo", () => {
  it("duplicates cause extra charges without idempotency", async () => {
    const t = tpl("idempotency");
    const evs = await run(t.arch, t.injection, templateChaos(t));
    const charges = of(evs, "s3_put").filter((e) => e.nodeId === "ledger");
    expect(end(evs).stats.duplicates).toBeGreaterThan(0);
    expect(charges.length).toBe(5 + end(evs).stats.duplicates);
  });

  it("conditional writes keep it at exactly one charge per payment", async () => {
    const t = tpl("idempotency");
    t.arch.nodes.find((n) => n.id === "charge")!.config.lambda!.code = t.arch.nodes
      .find((n) => n.id === "charge")!
      .config.lambda!.code.replace("const IDEMPOTENT = false", "const IDEMPOTENT = true");
    const evs = await run(t.arch, t.injection, templateChaos(t));
    expect(end(evs).stats.duplicates).toBeGreaterThan(0);
    expect(of(evs, "s3_put").filter((e) => e.nodeId === "ledger")).toHaveLength(5);
    expect(of(evs, "ddb_put").filter((e) => e.conditionFailed)).toHaveLength(end(evs).stats.duplicates);
  });
});

describe("guards", () => {
  it("denies access to services the Lambda isn't connected to", async () => {
    const t = tpl("order-pipeline");
    t.arch.edges = t.arch.edges.filter((e) => e.target !== "invoices");
    const evs = await run(t.arch, { ...t.injection, count: 1 });
    expect(of(evs, "invoke_end")[0].error).toMatch(/AccessDenied/);
  });

  it("honours partial batch failures", async () => {
    const t = tpl("order-pipeline");
    const q = t.arch.nodes.find((n) => n.id === "orders")!;
    q.config.sqs!.batchSize = 5;
    t.arch.nodes.find((n) => n.id === "process")!.config.lambda!.code = `export async function handler(event) {
  return { batchItemFailures: event.Records.filter((r) => JSON.parse(r.body).orderId === "ord-2").map((r) => ({ itemIdentifier: r.messageId })) };
}`;
    const evs = await run(t.arch, { ...t.injection, intervalMs: 0 });
    // ord-2 is retried until it reaches the DLQ; the rest are deleted after the first batch
    expect(of(evs, "to_dlq")).toHaveLength(1);
    expect(of(evs, "delete")).toHaveLength(4);
  });

  it("throttles at the concurrency cap and still processes everything", async () => {
    const t = tpl("upload-processing");
    const evs = await run(t.arch, { ...t.injection, count: 4, intervalMs: 0 }, { ...NO_CHAOS, concurrencyCap: 1 });
    expect(of(evs, "throttle").length).toBeGreaterThan(0);
    expect(of(evs, "s3_put").filter((e) => e.nodeId === "summaries")).toHaveLength(4);
  });

  it("is deterministic for a given seed", async () => {
    const t = tpl("idempotency");
    const a = await run(t.arch, t.injection, templateChaos(t));
    const b = await run(t.arch, t.injection, templateChaos(t));
    expect(a.map((e) => e.type)).toEqual(b.map((e) => e.type));
  });
});

describe("checkout template", () => {
  it("runs end to end: 5 receipts and emails, declined card to the DLQ", async () => {
    const t = tpl("checkout");
    const events = await run(t.arch, t.injection, templateChaos(t));
    const of = (type: string, nodeId: string) => events.filter((e) => e.type === type && "nodeId" in e && e.nodeId === nodeId);
    expect(of("api_response", "api").map((e) => (e as { status: number }).status)).toEqual([201, 201, 201, 201, 201, 201]);
    expect(of("s3_put", "receipts")).toHaveLength(5);
    expect(of("s3_put", "outbox")).toHaveLength(5);
    expect(of("ddb_put", "inventory")).toHaveLength(6);
    expect(of("ddb_put", "stats")).toHaveLength(6);
    expect(events.filter((e) => e.type === "to_dlq")).toHaveLength(1);
    const errors = events.filter((e) => e.type === "invoke_end" && (e as { status: string }).status !== "ok");
    expect(errors.every((e) => "nodeId" in e && e.nodeId === "charge")).toBe(true);
    expect(events.at(-1)!.type).toBe("run_end");
  });
});

import { DRILLS } from "../src/drills";
import { DEFAULT_LIMITS } from "../src/sim/engine";
import { estimateCost } from "../src/cost";

describe("break-it drills", () => {
  for (const d of DRILLS) {
    it(`${d.id}: broken, then fixed`, async () => {
      const chaos = { ...NO_CHAOS, ...d.chaos };
      const limits = { ...DEFAULT_LIMITS, ...d.limits };
      expect(validate(d.arch)).toEqual([]);
      const broken = await simulate(structuredClone(d.arch), [d.injection], chaos, inProcessRunner(), limits);
      const v1 = d.check(broken, d.arch);
      expect(v1.ok, v1.headline).toBe(false);
      const fixedArch = d.fix.apply(structuredClone(d.arch));
      expect(validate(fixedArch)).toEqual([]);
      const fixed = await simulate(fixedArch, [d.injection], chaos, inProcessRunner(), limits);
      const v2 = d.check(fixed, fixedArch);
      expect(v2.ok, v2.headline).toBe(true);
      console.log(`${d.id}\n  ✗ ${v1.headline}\n  ✓ ${v2.headline}`);
    });
  }
});

describe("cost estimate", () => {
  it("prices the checkout run and scales per day", async () => {
    const t = tpl("checkout");
    const events = await run(t.arch, t.injection, templateChaos(t));
    const c = estimateCost(t.arch, events);
    expect(c.inputs).toBe(6);
    expect(c.unbounded).toBe(false);
    expect(c.lines.length).toBeGreaterThan(8);
    expect(c.monthly(1_000_000)).toBeCloseTo(c.perMillionInputs * 30, 6);
    console.log("checkout per 1M inputs:", c.perMillionInputs.toFixed(2), c.lines.map((l) => `${l.name}=${(l.run / 6 * 1e6).toFixed(2)} (${l.detail})`).join("; "));
  });
  it("flags a runaway loop as unbounded", async () => {
    const d = DRILLS.find((x) => x.id === "recursive-loop")!;
    const events = await simulate(structuredClone(d.arch), [d.injection], NO_CHAOS, inProcessRunner(), { ...DEFAULT_LIMITS, ...d.limits });
    expect(estimateCost(d.arch, events).unbounded).toBe(true);
  });
});

import { runSuite } from "../src/suite";

describe("resilience suite", () => {
  const icon = { pass: "✅", warn: "⚠️", fail: "❌" } as const;
  const cases = [
    ...TEMPLATES.map((t) => ({ id: `template:${t.id}`, arch: t.arch, inj: t.injection })),
    ...DRILLS.map((d) => ({ id: `drill:${d.id}`, arch: d.arch, inj: d.injection })),
    ...DRILLS.map((d) => ({ id: `fixed:${d.id}`, arch: d.fix.apply(structuredClone(d.arch)), inj: d.injection })),
  ];
  const matrix: Record<string, Record<string, string>> = {};
  for (const c of cases) {
    it(`runs on ${c.id}`, async () => {
      const results = await runSuite(c.arch, c.inj, 42, inProcessRunner);
      expect(results.map((r) => r.id)).toEqual(["baseline", "duplicates", "poison", "flaky", "slow", "spike"]);
      matrix[c.id] = Object.fromEntries(results.map((r) => [r.id, `${icon[r.status]} ${r.headline}`]));
    });
  }
  it("prints the matrix", () => {
    for (const [id, row] of Object.entries(matrix)) console.log(`\n${id}\n` + Object.entries(row).map(([k, v]) => `  ${k.padEnd(10)} ${v}`).join("\n"));
    // Spot checks: a known-good pipeline survives, known bugs are caught.
    expect(matrix["template:order-pipeline"].duplicates).toMatch(/^✅/);
    expect(matrix["template:order-pipeline"].poison).toMatch(/^✅/);
    expect(matrix["template:idempotency"].duplicates).toMatch(/^❌/);
    expect(matrix["drill:no-dlq"].poison).toMatch(/^❌/);
    expect(matrix["fixed:no-dlq"].poison).toMatch(/^✅/);
    expect(matrix["drill:partial-batch"].baseline).toMatch(/^⚠️/);
    expect(matrix["drill:recursive-loop"].slow).toMatch(/^❌/);
    expect(matrix["template:checkout"].baseline).toMatch(/^⚠️/);
    expect(matrix["drill:traffic-spike"].spike).toMatch(/^❌/);
    expect(matrix["fixed:traffic-spike"].spike).toMatch(/^✅/);
    expect(matrix["drill:recursive-loop"].baseline).toMatch(/^❌/);
    expect(matrix["drill:lost-events"].flaky).toMatch(/^❌/);
    expect(matrix["fixed:lost-events"].flaky).not.toMatch(/^❌/);
    // A non-JSON event is refused by PutEvents (not stored by a catch-all rule)...
    expect(matrix["template:eventbridge"].poison).toMatch(/^✅.*rejected when it was sent/);
    // ...and async Lambda targets without an on-failure destination lose events.
    expect(matrix["template:eventbridge"].flaky).toMatch(/^❌.*fraud-check/);
  });
});

import { matchesPattern } from "../src/sim/eventPattern";
import { runCustomTest, testProblems } from "../src/customTests";

describe("EventBridge", () => {
  it("matches the pattern subset", () => {
    const ev = { source: "shop", "detail-type": "OrderPlaced", detail: { amount: 450, tags: ["vip", "eu"], note: "Hello" } };
    expect(matchesPattern({}, ev)).toBe(true);
    expect(matchesPattern({ "detail-type": ["OrderPlaced"] }, ev)).toBe(true);
    expect(matchesPattern({ "detail-type": ["OrderCancelled"] }, ev)).toBe(false);
    expect(matchesPattern({ detail: { amount: [{ numeric: [">", 300, "<=", 500] }] } }, ev)).toBe(true);
    expect(matchesPattern({ detail: { amount: [{ numeric: [">", 500] }] } }, ev)).toBe(false);
    expect(matchesPattern({ source: [{ prefix: "sh" }] }, ev)).toBe(true);
    expect(matchesPattern({ detail: { tags: ["vip"] } }, ev)).toBe(true);
    expect(matchesPattern({ detail: { missing: [{ exists: false }] } }, ev)).toBe(true);
    expect(matchesPattern({ detail: { note: [{ "equals-ignore-case": "hello" }] } }, ev)).toBe(true);
    expect(matchesPattern({ source: [{ "anything-but": ["shop"] }] }, ev)).toBe(false);
  });
  it("routes events by rule", async () => {
    const t = tpl("eventbridge");
    const events = await run(t.arch, t.injection, templateChaos(t));
    const count = (type: string, nodeId: string) => events.filter((e) => e.type === type && "nodeId" in e && e.nodeId === nodeId).length;
    expect(count("invoke_start", "billing")).toBe(6);
    expect(count("invoke_start", "fraud")).toBe(3); // 400, 500, 600
    expect(count("s3_put", "audit-log")).toBe(6);
    expect(count("ddb_put", "invoices")).toBe(6);
  });
});

describe("custom tests", () => {
  const t = tpl("order-pipeline");
  it("passes declarative checks on a healthy run", async () => {
    const r = await runCustomTest(t.arch, t.injection, 42, { id: "one-invoice", title: "One invoice per order", checks: [{ metric: "objects", service: "invoices", keyPrefix: "invoices/", op: "==", value: "inputs" }, { metric: "dlq", op: "==", value: 0 }] }, inProcessRunner);
    expect(r.status, r.headline).toBe("pass");
  });
  it("injects a time-window outage on S3 and catches the effect", async () => {
    const r = await runCustomTest(
      t.arch,
      t.injection,
      42,
      { id: "s3-outage", title: "S3 outage", input: { count: 5, intervalMs: 400 }, faults: [{ service: "invoices", kind: "unavailable", fromMs: 0, toMs: 900 }], checks: [{ metric: "objects", service: "invoices", op: "==", value: "inputs" }, { metric: "failures", op: ">", value: 0 }] },
      inProcessRunner,
    );
    // Writes during the outage fail, the messages retry after the visibility timeout and succeed later.
    expect(r.status, r.findings.join("\n")).toBe("pass");
  });
  it("payload-matched Lambda faults hit only matching messages", async () => {
    const r = await runCustomTest(t.arch, t.injection, 42, { id: "vip", title: "x", faults: [{ service: "process-order", kind: "error", match: '"ord-2"' }], checks: [{ metric: "dlq", op: "==", value: 1 }, { metric: "objects", service: "invoices", op: "==", value: 4 }] }, inProcessRunner);
    expect(r.status, r.findings.join("\n")).toBe("pass");
  });
  it("reports tests that no longer match the diagram", () => {
    expect(testProblems(t.arch, { id: "x", title: "x", faults: [{ service: "nope", kind: "error" }], checks: [{ metric: "objects", op: "==", value: 1 }] })[0]).toMatch(/nope/);
  });
});

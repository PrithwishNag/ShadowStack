import { describe, expect, it } from "vitest";
import { simulate, type LambdaRunner } from "../src/sim/engine";
import { formatLog, makeCtx } from "../src/sim/ctx";
import type { SimEvent } from "../src/sim/events";
import { NO_CHAOS, defaultConfig, validate, type Architecture, type Chaos, type Injection, type ServiceConfig, type ServiceType } from "../src/model";

function inProcessRunner(): LambdaRunner {
  return {
    async invoke(fn, event, invId, call) {
      const logs: string[] = [];
      const fakeConsole = { log: (...a: unknown[]) => logs.push(formatLog(a)), error: (...a: unknown[]) => logs.push(formatLog(a)), warn: (...a: unknown[]) => logs.push(formatLog(a)) };
      try {
        const handler = new Function("console", "atob", fn.config.lambda!.code.replace(/\bexport\s+/g, "") + "\nreturn handler;")(fakeConsole, atob);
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

type N = [id: string, type: ServiceType, cfg?: ServiceConfig & { code?: string; fn?: Partial<NonNullable<ServiceConfig["lambda"]>> }];
function arch(nodes: N[], edges: [string, string][]): Architecture {
  return {
    name: "t",
    nodes: nodes.map(([id, type, cfg = {}]) => {
      const base = defaultConfig(type);
      const { code, fn, ...rest } = cfg;
      if (base.lambda) base.lambda = { ...base.lambda, ...(code ? { code } : {}), ...fn };
      return { id, type, name: id, config: { ...base, ...rest } };
    }),
    edges: edges.map(([s, t], i) => ({ id: `e${i}`, source: s, target: t })),
  };
}
const inj = (nodeId: string, payload: string, count = 1, intervalMs = 100, key?: string): Injection => ({ nodeId, payload, count, intervalMs, key });
const run = (a: Architecture, i: Injection, chaos: Chaos = NO_CHAOS) => {
  expect(validate(a)).toEqual([]);
  return simulate(a, [i], chaos, inProcessRunner());
};
const of = <T extends SimEvent["type"]>(evs: SimEvent[], type: T) => evs.filter((e) => e.type === type) as Extract<SimEvent, { type: T }>[];
const end = (evs: SimEvent[]) => evs[evs.length - 1] as Extract<SimEvent, { type: "run_end" }>;

describe("load balancer + ECS", () => {
  const web = (n: number) =>
    run(
      arch(
        [
          ["lb", "alb"],
          ["svc", "ecs", { fn: { instances: 1, concurrency: 2, durationMs: 500 } }],
        ],
        [["lb", "svc"]],
      ),
      inj("lb", "{}", n, 0),
    );

  it("queues requests when every worker is busy, then serves them", async () => {
    const evs = await web(8);
    expect(of(evs, "api_response").map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(Math.max(...of(evs, "backlog").map((b) => b.size))).toBe(6);
  });

  it("returns 503 once the backlog is full", async () => {
    const evs = await web(20);
    const codes = of(evs, "api_response").map((r) => r.status);
    expect(codes.filter((c) => c === 503)).toHaveLength(8); // 2 running + 10 waiting
    expect(codes.filter((c) => c === 200)).toHaveLength(12);
  });

  it("round-robins across targets", async () => {
    const a = arch(
      [
        ["lb", "alb"],
        ["a", "ec2"],
        ["b", "lambda"],
      ],
      [
        ["lb", "a"],
        ["lb", "b"],
      ],
    );
    const evs = await run(a, inj("lb", "{}", 4));
    expect(of(evs, "invoke_start").map((e) => e.nodeId)).toEqual(["a", "b", "a", "b"]);
  });
});

describe("Cognito", () => {
  const a = arch(
    [
      ["users", "cognito"],
      ["api", "apigw"],
      ["fn", "lambda", { code: "export async function handler(e) { return { statusCode: 200, body: e.requestContext.authorizer.claims.username }; }" }],
    ],
    [
      ["users", "api"],
      ["api", "fn"],
    ],
  );
  it("lets a valid token through and passes the user on", async () => {
    const evs = await run(a, inj("api", '{"token":"token-alice"}'));
    expect(of(evs, "api_response")[0]).toMatchObject({ status: 200, body: "alice" });
  });
  it("rejects a missing token with 401 without invoking the backend", async () => {
    const evs = await run(a, inj("api", "{}"));
    expect(of(evs, "api_response")[0].status).toBe(401);
    expect(of(evs, "invoke_start")).toHaveLength(0);
  });
});

describe("Step Functions", () => {
  const steps = (failB: boolean) =>
    arch(
      [
        ["sm", "stepfunctions", { stepfunctions: { order: ["a", "b", "c"], retries: 2 } }],
        ["c", "lambda", { code: "export async function handler(e) { return { ...e, c: true }; }" }],
        ["a", "lambda", { code: "export async function handler(e) { return { ...e, a: true }; }" }],
        ["b", "lambda", { code: `export async function handler(e) { if (${failB}) throw new Error("card declined"); return { ...e, b: true }; }` }],
      ],
      [
        ["sm", "c"],
        ["sm", "a"],
        ["sm", "b"],
      ],
    );
  it("runs steps in order and passes each output on", async () => {
    const evs = await run(steps(false), inj("sm", '{"id":1}'));
    expect(of(evs, "invoke_start").map((e) => e.nodeId)).toEqual(["a", "b", "c"]);
    expect(of(evs, "sfn_end")[0]).toMatchObject({ status: "succeeded", output: { id: 1, a: true, b: true, c: true } });
  });
  it("retries a failing step with backoff, then fails the execution", async () => {
    const evs = await run(steps(true), inj("sm", '{"id":1}'));
    const b = of(evs, "invoke_start").filter((e) => e.nodeId === "b");
    expect(b).toHaveLength(3);
    expect(b[2].t - b[1].t).toBeGreaterThanOrEqual(2000);
    expect(of(evs, "sfn_end")[0].status).toBe("failed");
    expect(of(evs, "invoke_start").some((e) => e.nodeId === "c")).toBe(false);
  });
});

describe("Kinesis", () => {
  const code = `export async function handler(e, ctx) {
    for (const r of e.Records) {
      const v = JSON.parse(atob(r.kinesis.data));
      if (v.bad) throw new Error("bad record " + v.n);
      await ctx.dynamo.put({ id: String(v.n) });
    }
  }`;
  const a = (shards: number) =>
    arch(
      [
        ["ks", "kinesis", { kinesis: { shards, batchSize: 1, maxRetries: 2 } }],
        ["fn", "lambda", { code }],
        ["t", "dynamodb"],
      ],
      [
        ["ks", "fn"],
        ["fn", "t"],
      ],
    );
  it("a poison record blocks its shard until it's skipped", async () => {
    const evs = await run(a(1), inj("ks", '{"n":1}', 1));
    expect(of(evs, "ddb_put")).toHaveLength(1);
    const poison = await simulate(
      a(1),
      [
        { nodeId: "ks", payload: '{"n":1}', count: 1, intervalMs: 0, key: "k" },
        { nodeId: "ks", payload: '{"n":2,"bad":true}', count: 1, intervalMs: 0, offsetMs: 10, key: "k" },
        { nodeId: "ks", payload: '{"n":3}', count: 1, intervalMs: 0, offsetMs: 20, key: "k" },
      ],
      NO_CHAOS,
      inProcessRunner(),
    );
    expect(of(poison, "stream_done").map((d) => d.outcome)).toEqual(["ok", "retry", "retry", "skipped", "ok"]);
    const put3 = of(poison, "ddb_put").find((p) => p.key === "3")!;
    const skip = of(poison, "stream_done").find((d) => d.outcome === "skipped")!;
    expect(put3.t).toBeGreaterThan(skip.t); // record 3 waited behind the poison record
    expect(of(poison, "dropped")).toHaveLength(1);
  });
  it("spreads partition keys across shards", async () => {
    const evs = await run(a(4), inj("ks", '{"n":{{i}}}', 20, 10));
    expect(new Set(of(evs, "stream_put").map((p) => p.shard)).size).toBeGreaterThan(1);
    expect(of(evs, "ddb_put")).toHaveLength(20);
  });
});

describe("DynamoDB stream -> Lambda -> SES", () => {
  it("emails once per new item", async () => {
    const a = arch(
      [
        ["q", "sqs"],
        ["writer", "lambda", { code: "export async function handler(e, ctx) { for (const r of e.Records) await ctx.dynamo.put(JSON.parse(r.body)); }" }],
        ["orders", "dynamodb"],
        ["mailer", "lambda", { code: `export async function handler(e, ctx) { for (const r of e.Records) if (r.eventName === "INSERT") await ctx.ses.send({ to: "a@example.com", subject: "Order " + r.dynamodb.NewImage.id }); }` }],
        ["mail", "ses"],
      ],
      [
        ["q", "writer"],
        ["writer", "orders"],
        ["orders", "mailer"],
        ["mailer", "mail"],
      ],
    );
    const evs = await run(a, inj("q", '{"id":"o-{{i}}"}', 3));
    expect(of(evs, "email").map((m) => m.subject)).toEqual(["Order o-1", "Order o-2", "Order o-3"]);
  });
});

describe("Firehose", () => {
  it("flushes by record count, then by time", async () => {
    const a = arch(
      [
        ["fh", "firehose", { firehose: { bufferRecords: 5, bufferSeconds: 2, prefix: "raw/" } }],
        ["lake", "s3"],
      ],
      [["fh", "lake"]],
    );
    const evs = await run(a, inj("fh", '{"n":{{i}}}', 7, 10));
    const files = of(evs, "s3_put");
    expect(files.map((f) => f.body.split("\n").length)).toEqual([5, 2]);
    expect(files[0].key.startsWith("raw/2026/01/01/00/fh-1")).toBe(true);
    expect(files[1].t - files[0].t).toBeGreaterThanOrEqual(1900);
  });
});

describe("RDS", () => {
  const code = `export async function handler(e, ctx) { await ctx.rds.insert("orders", { id: e.n, total: 10 }); }`;
  const a = (proxy: boolean) =>
    arch(
      [
        ["fn", "lambda", { code, fn: { durationMs: 500, concurrency: 10 } }],
        ["db", "rds", { rds: { maxConnections: 3, proxy } }],
      ],
      [["fn", "db"]],
    );
  it("runs out of connections when many invocations hit it at once", async () => {
    const evs = await run(a(false), inj("fn", '{"n":{{i}}}', 8, 0));
    expect(of(evs, "rds").filter((r) => r.error === "too many connections").length).toBeGreaterThan(0);
    expect(Math.max(...of(evs, "rds_conn").map((c) => c.open))).toBe(3);
  });
  it("a proxy pools connections", async () => {
    const evs = await run(a(true), inj("fn", '{"n":{{i}}}', 8, 0));
    expect(of(evs, "rds").filter((r) => r.error)).toHaveLength(0);
    expect(of(evs, "rds").filter((r) => r.op === "insert")).toHaveLength(8);
  });
  it("rejects a duplicate primary key", async () => {
    const evs = await run(a(true), inj("fn", '{"n":1}', 2, 1000));
    expect(of(evs, "rds").map((r) => r.error ?? "ok")).toEqual(["ok", "duplicate key", "duplicate key", "duplicate key"]); // the async invoke retries twice
  });
});

describe("ElastiCache and Secrets Manager", () => {
  it("cache-aside: miss, then hit; secrets resolve by name", async () => {
    const code = `export async function handler(e, ctx) {
      const pw = await ctx.secrets.get("db-password");
      let v = await ctx.cache.get("k");
      if (v === null) { v = { pw }; await ctx.cache.set("k", v, { ttlSec: 60 }); }
      return v;
    }`;
    const a = arch(
      [
        ["fn", "lambda", { code }],
        ["c", "elasticache"],
        ["s", "secrets"],
      ],
      [
        ["fn", "c"],
        ["fn", "s"],
      ],
    );
    const evs = await run(a, inj("fn", "{}", 3, 500));
    expect(of(evs, "cache").filter((c) => c.op === "get").map((c) => c.hit)).toEqual([false, true, true]);
    expect(of(evs, "invoke_end").every((e) => e.status === "ok" && (e.output as { pw: string }).pw === "s3cr3t")).toBe(true);
  });
});

describe("CloudWatch alarm", () => {
  it("fires on errors and notifies the topic", async () => {
    const a = arch(
      [
        ["fn", "lambda", { code: "export async function handler() { throw new Error('boom'); }" }],
        ["alarm", "cloudwatch", { alarm: { metric: "errors", threshold: 2 } }],
        ["oncall", "sns"],
        ["pager", "lambda"],
      ],
      [
        ["fn", "alarm"],
        ["alarm", "oncall"],
        ["oncall", "pager"],
      ],
    );
    const evs = await run(a, inj("fn", "{}", 1));
    expect(of(evs, "alarm")).toHaveLength(1);
    expect(of(evs, "invoke_start").filter((e) => e.nodeId === "pager")).toHaveLength(1);
  });
  it("is rejected when the metric doesn't fit the service", () => {
    const a = arch(
      [
        ["q", "sqs"],
        ["alarm", "cloudwatch", { alarm: { metric: "5xx", threshold: 1 } }],
      ],
      [["q", "alarm"]],
    );
    expect(validate(a).join()).toMatch(/no "5xx responses" metric/);
  });
});

describe("SQS FIFO", () => {
  const a = (fifo: boolean, code = "export async function handler() {}") =>
    arch(
      [
        ["q", "sqs", { sqs: { batchSize: 1, visibilityTimeoutSec: 2, maxReceiveCount: 5, fifo } }],
        ["fn", "lambda", { code }],
      ],
      [["q", "fn"]],
    );
  it("never delivers chaos duplicates, and dedupes identical bodies", async () => {
    const chaos = { ...NO_CHAOS, duplicatePct: 100 };
    const std = await run(a(false), inj("q", '{"n":{{i}}}', 3), chaos);
    expect(of(std, "invoke_start").length).toBeGreaterThan(3);
    const fifo = await run(a(true), inj("q", '{"n":{{i}}}', 3), chaos);
    expect(of(fifo, "invoke_start")).toHaveLength(3);
    const same = await run(a(true), inj("q", '{"n":1}', 3));
    expect(of(same, "deduped")).toHaveLength(2);
  });
  it("keeps order within a group even when a message fails", async () => {
    const code = `export async function handler(e) { const r = e.Records[0]; const n = JSON.parse(r.body).n; if (n === 1 && r.attributes.ApproximateReceiveCount === "1") throw new Error("once"); console.log("done " + n); }`;
    const evs = await run(a(true, code), inj("q", '{"n":{{i}}}', 3, 10));
    const done = of(evs, "invoke_end")
      .filter((e) => e.status === "ok")
      .map((e) => e.logs.join());
    expect(done).toEqual(["done 1", "done 2", "done 3"]);
    expect(end(evs).reason).toBe("done");
  });
});

describe("new templates", () => {
  const tpl = async (id: string) => {
    const { TEMPLATES } = await import("../src/templates");
    return structuredClone(TEMPLATES.find((t) => t.id === id)!);
  };
  it("web app: signed-in orders succeed, cache fills once, unsigned get 401", async () => {
    const t = await tpl("web-app");
    const evs = await run(t.arch, t.injection);
    expect(of(evs, "api_response").map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(of(evs, "cache").filter((c) => c.op === "get" && c.hit)).toHaveLength(7);
    expect(of(evs, "rds").filter((r) => r.op === "insert" && !r.error)).toHaveLength(8);
    const anon = await run(t.arch, { ...t.injection, payload: '{ "orderId": "x" }', count: 1 });
    expect(of(anon, "api_response")[0].status).toBe(401);
    const burst = await run(t.arch, { ...t.injection, count: 100, intervalMs: 0 });
    expect(of(burst, "api_response").some((r) => r.status === 503)).toBe(true);
    expect(of(burst, "alarm")).toHaveLength(1);
  });
  it("order workflow: 4 shipped and emailed, 2 declined, alarm fires", async () => {
    const t = await tpl("order-workflow");
    const evs = await run(t.arch, t.injection);
    const ends = of(evs, "sfn_end");
    expect(ends.filter((e) => e.status === "succeeded")).toHaveLength(4);
    expect(ends.filter((e) => e.status === "failed")).toHaveLength(2);
    expect(of(evs, "email")).toHaveLength(4);
    expect(of(evs, "alarm")).toHaveLength(1);
  });
  it("clickstream: every click counted and archived", async () => {
    const t = await tpl("clickstream");
    const evs = await run(t.arch, t.injection);
    expect(of(evs, "ddb_put")).toHaveLength(12);
    const lines = of(evs, "s3_put").reduce((n, p) => n + p.body.split("\n").length, 0);
    expect(lines).toBe(12);
    expect(end(evs).reason).toBe("done");
  });
});

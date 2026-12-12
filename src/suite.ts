import { NO_CHAOS, isCompute, type Architecture, type Chaos, type Injection } from "./model";
import { DEFAULT_LIMITS, simulate, type LambdaRunner, type SimLimits } from "./sim/engine";
import type { SimEvent } from "./sim/events";
import { reduce } from "./view";

/**
 * Resilience suite: generic failure scenarios run against *any* architecture.
 * Each scenario perturbs the run (duplicates, a corrupt message, a flaky or slow
 * dependency, a traffic spike) and judges it against invariants that hold for
 * any healthy system: nothing silently lost, nothing stuck retrying forever, no
 * runaway loops, no side effect happening more often than in a clean run.
 */

export type Status = "pass" | "warn" | "fail";

export interface TestResult {
  id: string;
  status: Status;
  headline: string;
  findings: string[];
  hints: string[];
  events: SimEvent[];
}

export interface SuiteTest {
  id: string;
  title: string;
  what: string;
}

interface Scenario extends SuiteTest {
  prepare(arch: Architecture, inj: Injection, seed: number): { arch: Architecture; injections: Injection[]; chaos: Chaos };
  judge(run: Analysis, baseline: Analysis, arch: Architecture, inj: Injection): Omit<TestResult, "id" | "events">;
}

const SUITE_LIMITS: SimLimits = { ...DEFAULT_LIMITS, maxVirtualMs: 180_000, maxEvents: 8000 };
const POISON = "{corrupt message!!";

// ---- analysis of one run -------------------------------------------------------------

export interface Analysis {
  events: SimEvent[];
  reason: "done" | "time_limit" | "event_limit";
  /** Silent loss, endless retries, runaway loops. */
  problems: string[];
  hints: string[];
  /** Side effects: distinct S3 keys / DynamoDB keys written by Lambdas, and messages sent by Lambdas. */
  effects: Map<string, number>;
  failures: number;
  dlq: number;
  /** Requests a service refused outright (the sender saw the error). */
  rejected: number;
  api: { total: number; s429: number; s5xx: number; s4xx: number };
  lastT: number;
}

export function analyze(arch: Architecture, events: SimEvent[]): Analysis {
  const byId = new Map(arch.nodes.map((n) => [n.id, n]));
  const name = (id: string) => byId.get(id)?.name ?? id;
  const names = Object.fromEntries(arch.nodes.map((n) => [n.id, n.name]));
  const view = reduce(events, events.length, names);
  const end = events.find((e) => e.type === "run_end");
  const reason = end?.type === "run_end" ? end.reason : "done";
  const problems: string[] = [];
  const hints: string[] = [];

  // Silently discarded async events
  const dropped = new Map<string, number>();
  for (const e of events) if (e.type === "dropped" && e.nodeId) dropped.set(e.nodeId, (dropped.get(e.nodeId) ?? 0) + 1);
  for (const [id, n] of dropped) {
    const t = byId.get(id)?.type;
    if (t === "kinesis" || t === "dynamodb") {
      problems.push(`${n} batch${n > 1 ? "es" : ""} of records from ${name(id)} skipped and lost after the retries (the shard was blocked meanwhile).`);
      hints.push(`Handle bad records in ${name(id)}'s consumer (catch, log, and move on) so one record can't block the shard and then take its whole batch down with it.`);
    } else {
      problems.push(`${n} event${n > 1 ? "s" : ""} to ${name(id)} silently discarded after the async retries.`);
      hints.push(`Don't let ${name(id)} lose async events: put an SQS queue (with a DLQ) between its trigger and the function.`);
    }
  }

  // Messages still retrying when the run was cut off
  for (const n of arch.nodes) {
    if (n.type !== "sqs") continue;
    const stuck = [...(view.nodes[n.id]?.messages.values() ?? [])].filter((m) => m.state === "visible" || m.state === "inflight").length;
    if (!stuck || reason === "done") continue;
    const hasDlq = arch.edges.some((e) => e.source === n.id && byId.get(e.target)?.type === "sqs");
    const consumer = arch.edges.some((e) => e.source === n.id && isCompute(byId.get(e.target)?.type ?? "s3"));
    if (!consumer) continue; // a queue nobody reads (e.g. a DLQ) is supposed to hold messages
    problems.push(`${stuck} message${stuck > 1 ? "s" : ""} in ${n.name} still retrying ${hasDlq ? "" : "with no DLQ "}when the run was stopped.`);
    hints.push(hasDlq ? `Lower maxReceiveCount on ${n.name}, or fix the failing handler.` : `Add a dead-letter queue to ${n.name} (connect it to another queue) so failing messages stop retrying.`);
  }
  if (reason !== "done" && !problems.length) {
    const counts = new Map<string, number>();
    for (const e of events) if (e.type === "invoke_start") counts.set(e.nodeId, (counts.get(e.nodeId) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    problems.push(`Runaway: the run never settled${top ? ` (${name(top[0])} invoked ${top[1]} times)` : ""}. Probably a loop, such as a Lambda writing to the bucket or queue that triggers it, or endless retries.`);
    hints.push("Break the loop: write output to a different bucket/queue than the one that triggers the function.");
  }

  // Side effects
  const effects = new Map<string, number>();
  const s3Keys = new Map<string, Set<string>>();
  const ddbKeys = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.type === "s3_put" && e.invId) (s3Keys.get(e.nodeId) ?? s3Keys.set(e.nodeId, new Set()).get(e.nodeId)!).add(e.key);
    if (e.type === "ddb_put" && e.invId && !e.conditionFailed) (ddbKeys.get(e.nodeId) ?? ddbKeys.set(e.nodeId, new Set()).get(e.nodeId)!).add(e.key);
    if (e.type === "flow") {
      const edge = arch.edges.find((x) => x.id === e.edgeId);
      const s = edge && byId.get(edge.source);
      const t = edge && byId.get(edge.target);
      if (s && t && isCompute(s.type) && ["sqs", "sns", "eventbridge", "stepfunctions", "kinesis", "firehose"].includes(t.type)) {
        const k = `messages ${s.name} → ${t.name}`;
        effects.set(k, (effects.get(k) ?? 0) + 1);
      }
    }
  }
  const rows = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.type === "email") effects.set(`emails sent by ${name(e.nodeId)}`, (effects.get(`emails sent by ${name(e.nodeId)}`) ?? 0) + 1);
    if (e.type === "rds" && e.op === "insert" && !e.error && e.id !== undefined) (rows.get(e.nodeId) ?? rows.set(e.nodeId, new Set()).get(e.nodeId)!).add(`${e.table}/${e.id}`);
  }
  for (const [id, keys] of rows) effects.set(`rows in ${name(id)}`, keys.size);
  for (const [id, keys] of s3Keys) effects.set(`objects in ${name(id)}`, keys.size);
  for (const [id, keys] of ddbKeys) effects.set(`items in ${name(id)}`, keys.size);

  const responses = events.filter((e): e is Extract<SimEvent, { type: "api_response" }> => e.type === "api_response");
  return {
    events,
    reason,
    problems,
    hints,
    effects,
    failures: events.filter((e) => e.type === "invoke_end" && e.status !== "ok").length,
    dlq: events.filter((e) => e.type === "to_dlq").length,
    rejected: events.filter((e) => e.type === "rejected").length,
    api: {
      total: responses.length,
      s429: responses.filter((r) => r.status === 429).length,
      s5xx: responses.filter((r) => r.status >= 500).length,
      s4xx: responses.filter((r) => r.status >= 400 && r.status < 500 && r.status !== 429).length,
    },
    lastT: end?.t ?? 0,
  };
}

/** Side effects that happened more (or less) often than in the clean run. */
/** `slack`: extra side effects allowed per target (the poison message itself may legitimately produce one, e.g. an audit record). */
function diffEffects(run: Analysis, base: Analysis, slack = 0) {
  const more: string[] = [];
  const less: string[] = [];
  for (const k of new Set([...run.effects.keys(), ...base.effects.keys()])) {
    const a = run.effects.get(k) ?? 0;
    const b = base.effects.get(k) ?? 0;
    if (a > b + slack) more.push(`${k}: ${a} (clean run: ${b})`);
    if (a < b) less.push(`${k}: ${a} (clean run: ${b})`);
  }
  return { more, less };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const withLambdas = (arch: Architecture, f: (l: NonNullable<Architecture["nodes"][number]["config"]["lambda"]>) => object): Architecture => ({
  ...arch,
  nodes: arch.nodes.map((n) => (n.config.lambda ? { ...n, config: { ...n.config, lambda: { ...n.config.lambda, ...f(n.config.lambda) } } } : n)),
});

// ---- scenarios ---------------------------------------------------------------------

const clean = (seed: number): Chaos => ({ ...NO_CHAOS, seed });

const SCENARIOS: Scenario[] = [
  {
    id: "baseline",
    title: "Happy path",
    what: "Your test input, no faults. Everything should be processed and the run should settle.",
    prepare: (arch, inj, seed) => ({ arch, injections: [inj], chaos: clean(seed) }),
    judge(run) {
      if (run.problems.length) return { status: "fail", headline: run.problems[0], findings: run.problems, hints: run.hints };
      if (run.failures || run.api.s5xx) {
        return {
          status: "warn",
          headline: `Your test input causes ${plural(run.failures, "failed invocation")} even without faults${run.dlq ? `; ${plural(run.dlq, "message")} ended in a DLQ` : ""}${run.api.s5xx ? `; ${plural(run.api.s5xx, "API 5xx response")}` : ""}. Expected if it includes bad data on purpose.`,
          findings: [],
          hints: ["Open the failing Lambda's invocations to see the error and logs."],
        };
      }
      return { status: "pass", headline: `Settled in ${seconds(run.lastT)} with no failures.`, findings: [], hints: [] };
    },
  },
  {
    id: "duplicates",
    title: "Duplicate deliveries",
    what: "SQS, SNS and S3 deliver at least once. Half of all deliveries arrive twice. Side effects must not double.",
    prepare: (arch, inj, seed) => ({ arch, injections: [inj], chaos: { ...clean(seed), duplicatePct: 50 } }),
    judge(run, base) {
      if (run.problems.length) return { status: "fail", headline: run.problems[0], findings: run.problems, hints: run.hints };
      const { more } = diffEffects(run, base);
      if (more.length)
        return {
          status: "fail",
          headline: `Not idempotent: duplicates caused extra side effects (${more[0]}).`,
          findings: more,
          hints: ["Before a side effect, do a conditional write of a unique id (ctx.dynamo.put(item, { ifNotExists: true })) and skip on ConditionalCheckFailedException.", "Or derive keys from the message (orderId), not from awsRequestId or a timestamp, so a repeat overwrites instead of adding."],
        };
      return { status: "pass", headline: "Duplicates were absorbed: side effects match the clean run.", findings: [], hints: [] };
    },
  },
  {
    id: "poison",
    title: "Poison message",
    what: `One corrupt message (${POISON}) arrives among your normal ones. It must not retry forever or take good messages down with it.`,
    prepare: (arch, inj, seed) => ({
      arch,
      injections: [inj, { ...inj, payload: POISON, count: 1, offsetMs: Math.floor((inj.count * inj.intervalMs) / 2), label: "poison" }],
      chaos: clean(seed),
    }),
    judge(run, base) {
      if (run.problems.length) return { status: "fail", headline: run.problems[0], findings: run.problems, hints: run.hints };
      const { more, less } = diffEffects(run, base, 1);
      if (less.length)
        return {
          status: "fail",
          headline: `Good messages were lost along with the poison one (${less[0]}).`,
          findings: less,
          hints: ["If a Lambda processes batches, catch errors per record and return { batchItemFailures } so only the bad message is retried."],
        };
      if (more.length)
        return { status: "fail", headline: `Retrying the poison message repeated other work (${more[0]}).`, findings: more, hints: ["Report partial batch failures, and make the handler idempotent."] };
      const where = run.dlq ? "parked in a DLQ" : run.api.s4xx + run.api.s5xx ? "rejected with an error response" : run.rejected ? "rejected when it was sent" : run.failures ? "failed and was dropped visibly" : "handled";
      return { status: run.failures && !run.dlq && !(run.api.s4xx + run.api.s5xx) && !run.rejected ? "warn" : "pass", headline: `The corrupt message was ${where}; good messages were unaffected.`, findings: [], hints: [] };
    },
  },
  {
    id: "flaky",
    title: "Flaky dependency",
    what: "Every Lambda call fails 20% of the time and times out another 10%, like a struggling downstream API.",
    prepare: (arch, inj, seed) => ({ arch, injections: [inj], chaos: { ...clean(seed), errorPct: 20, timeoutPct: 10 } }),
    judge(run, base) {
      if (run.problems.length) return { status: "fail", headline: run.problems[0], findings: run.problems, hints: run.hints };
      const { more } = diffEffects(run, base);
      if (more.length) return { status: "fail", headline: `Retries repeated side effects (${more[0]}).`, findings: more, hints: ["Make handlers idempotent so a retry after a partial failure is harmless."] };
      const notes: string[] = [];
      if (run.dlq) notes.push(`${plural(run.dlq, "message")} parked in a DLQ for replay`);
      if (run.api.s5xx) notes.push(`${plural(run.api.s5xx, "API caller")} got a 5xx and must retry`);
      return {
        status: notes.length ? "warn" : "pass",
        headline: `Nothing lost silently: ${plural(run.failures, "failed attempt")} handled${notes.length ? `; ${notes.join(", ")}` : ""}.`,
        findings: [],
        hints: run.api.s5xx ? ["Synchronous APIs pass failures straight to the caller. For work that can be done later, put a queue behind the API."] : [],
      };
    },
  },
  {
    id: "slow",
    title: "Slow dependency",
    what: "Every Lambda takes 8× longer (a slow database or partner API). Watch for timeouts and visibility-timeout redeliveries.",
    prepare: (arch, inj, seed) => ({ arch: withLambdas(arch, (l) => ({ durationMs: l.durationMs * 8 })), injections: [inj], chaos: clean(seed) }),
    judge(run, base, arch) {
      if (run.problems.length) return { status: "fail", headline: run.problems[0], findings: run.problems, hints: run.hints };
      const { more } = diffEffects(run, base);
      if (more.length) {
        const slowQueues = arch.nodes
          .filter((q) => q.type === "sqs")
          .flatMap((q) => arch.edges.filter((e) => e.source === q.id).map((e) => ({ q, fn: arch.nodes.find((n) => n.id === e.target) })))
          .filter(({ q, fn }) => fn?.config.lambda && q.config.sqs && q.config.sqs.visibilityTimeoutSec * 1000 < fn.config.lambda.durationMs * 8);
        return {
          status: "fail",
          headline: `Slow processing caused double processing (${more[0]}).`,
          findings: more,
          hints: slowQueues.length
            ? slowQueues.map(({ q, fn }) => `Raise ${q.name}'s visibility timeout to at least 6× ${fn!.name}'s timeout (${fn!.config.lambda!.timeoutSec * 6} s).`)
            : ["Make the handler idempotent so redeliveries are harmless."],
        };
      }
      const timeouts = run.events.filter((e) => e.type === "invoke_end" && e.status === "timeout").length;
      if (timeouts) return { status: "warn", headline: `${plural(timeouts, "invocation")} timed out but were retried without loss.`, findings: [], hints: ["Raise the Lambda timeout, or set a client-side timeout on the slow call and fail fast."] };
      return { status: "pass", headline: `Absorbed the slowdown: finished in ${seconds(run.lastT)} (clean run ${seconds(base.lastT)}).`, findings: [], hints: [] };
    },
  },
  {
    id: "spike",
    title: "Traffic spike",
    what: "10× your test input arrives all at once, and only 3 concurrent Lambda executions are available.",
    prepare: (arch, inj, seed) => ({ arch, injections: [{ ...inj, count: Math.min(200, Math.max(30, inj.count * 10)), intervalMs: 0 }], chaos: { ...clean(seed), concurrencyCap: 3 } }),
    judge(run) {
      if (run.problems.length) return { status: "fail", headline: run.problems[0], findings: run.problems, hints: run.hints };
      if (run.api.s429)
        return {
          status: "fail",
          headline: `${run.api.s429} of ${run.api.total} API requests were rejected with 429 Too Many Requests.`,
          findings: [],
          hints: ["Put an SQS queue between the API and the Lambda so requests are accepted and processed at the pace concurrency allows.", "Or raise reserved concurrency and add client retries with backoff."],
        };
      const inputs = run.events.filter((e) => e.type === "inject").length;
      return { status: "pass", headline: `All ${inputs} inputs absorbed; the backlog drained in ${seconds(run.lastT)}.`, findings: [], hints: [] };
    },
  },
];

export const SUITE: SuiteTest[] = SCENARIOS.map(({ id, title, what }) => ({ id, title, what }));

/**
 * Runs the clean baseline (needed for comparisons) and then the selected tests.
 * `only` runs a single test.
 */
export async function runSuite(
  arch: Architecture,
  inj: Injection,
  seed: number,
  makeRunner: () => LambdaRunner,
  opts: { only?: string; onResult?: (r: TestResult) => void } = {},
): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const run = async (s: Scenario) => {
    const p = s.prepare(structuredClone(arch), inj, seed);
    const events = await simulate(p.arch, p.injections, p.chaos, makeRunner(), SUITE_LIMITS);
    return analyze(p.arch, events);
  };
  const base = await run(SCENARIOS[0]);
  for (const s of SCENARIOS) {
    if (opts.only && s.id !== opts.only) continue;
    const a = s.id === "baseline" ? base : await run(s);
    const r: TestResult = { id: s.id, events: a.events, ...s.judge(a, base, arch, inj) };
    r.hints = [...new Set(r.hints)];
    results.push(r);
    opts.onResult?.(r);
  }
  return results;
}

import { CHECK_METRICS, CHECK_OPS, FAULT_KINDS, NO_CHAOS, SERVICE_META, isCompute, type Architecture, type ServiceType, type Chaos, type Check, type CustomTest, type Injection } from "./model";
import { DEFAULT_LIMITS, simulate, type EngineFault, type LambdaRunner } from "./sim/engine";
import type { SimEvent } from "./sim/events";
import type { TestResult } from "./suite";
import { reduce } from "./view";

/**
 * Custom tests are declarative: a setup (input overrides, chaos, faults) and
 * checks on what the run produced. No code, so they're safe to share and
 * simple for an AI to write.
 */

export const customId = (t: CustomTest) => `custom:${t.id}`;

/** Services a test can break: compute fails, times out or slows; the rest become unavailable. */
export const canFault = (t: ServiceType) => !["apigw", "alb", "cognito", "cloudwatch"].includes(t);

const LIMITS = { ...DEFAULT_LIMITS, maxVirtualMs: 180_000, maxEvents: 8000 };

/** Problems that make a test impossible to run against this diagram (e.g. a renamed service). */
export function testProblems(arch: Architecture, t: CustomTest): string[] {
  const names = new Map(arch.nodes.map((n) => [n.name, n]));
  const out: string[] = [];
  if (!t.title?.trim()) out.push("The test needs a title.");
  if (!Array.isArray(t.checks) || !t.checks.length) out.push("The test needs at least one check.");
  if (t.input?.target) {
    const n = names.get(t.input.target);
    if (!n) out.push(`Input target "${t.input.target}" doesn't exist.`);
    else if (!SERVICE_META[n.type].injectable) out.push(`Test data can't be sent to ${SERVICE_META[n.type].label} "${n.name}".`);
  }
  for (const f of t.faults ?? []) {
    const n = names.get(f.service);
    if (!n) out.push(`Fault service "${f.service}" doesn't exist.`);
    else if (!FAULT_KINDS.includes(f.kind)) out.push(`Unknown fault kind "${f.kind}".`);
    else if (!canFault(n.type)) out.push(`${SERVICE_META[n.type].label} "${n.name}" can't have faults; put the fault on the service behind it.`);
    else if (isCompute(n.type) && f.kind === "unavailable") out.push(`Use "error" for ${SERVICE_META[n.type].label} "${n.name}"; "unavailable" is for services your code calls (S3, DynamoDB, SQS, RDS…).`);
    else if (!isCompute(n.type) && f.kind !== "unavailable") out.push(`"${f.kind}" only applies to Lambda, EC2 and ECS; use "unavailable" for ${SERVICE_META[n.type].label} "${n.name}".`);
  }
  for (const c of t.checks ?? []) {
    if (!CHECK_METRICS.includes(c.metric)) out.push(`Unknown check metric "${c.metric}".`);
    if (!CHECK_OPS.includes(c.op)) out.push(`Unknown check operator "${c.op}".`);
    if (c.service && !names.has(c.service)) out.push(`Check service "${c.service}" doesn't exist.`);
    if (c.value !== "inputs" && typeof c.value !== "number") out.push(`Check value must be a number or "inputs".`);
  }
  return out;
}

export function describeCheck(c: Check): string {
  const what = c.metric.replace(/_/g, " ");
  const scope = [c.service ? `in ${c.service}` : "", c.keyPrefix ? `starting "${c.keyPrefix}"` : "", c.status ? `with status ${c.status}` : ""].filter(Boolean).join(" ");
  return `${what}${scope ? " " + scope : ""} ${c.op} ${c.value === "inputs" ? "number of inputs" : c.value}`;
}

export function describeFault(f: CustomTest["faults"] extends (infer F)[] | undefined ? F : never): string {
  const kind = f.kind === "slow" ? `${f.factor ?? 5}× slower` : f.kind === "unavailable" ? "unavailable" : f.kind === "timeout" ? "times out" : "fails";
  const when = f.fromMs !== undefined || f.toMs !== undefined ? ` from ${((f.fromMs ?? 0) / 1000).toFixed(1)} s${f.toMs !== undefined ? ` to ${(f.toMs / 1000).toFixed(1)} s` : ""}` : "";
  return `${f.service} ${kind}${when}${f.pct !== undefined && f.pct < 100 ? ` (${f.pct}% of calls)` : ""}${f.match ? ` when the payload contains "${f.match}"` : ""}`;
}

function measure(arch: Architecture, events: SimEvent[], c: Check): number {
  const byName = new Map(arch.nodes.map((n) => [n.name, n]));
  const target = c.service ? byName.get(c.service) : undefined;
  const ids = target ? new Set([target.id]) : null;
  const inScope = (id: string) => !ids || ids.has(id);
  const names = Object.fromEntries(arch.nodes.map((n) => [n.id, n.name]));
  const view = reduce(events, events.length, names);
  const prefixOk = (k: string) => !c.keyPrefix || k.startsWith(c.keyPrefix);
  const statusOk = (s: number) => {
    if (!c.status) return true;
    const m = /^([1-5])xx$/i.exec(c.status);
    return m ? Math.floor(s / 100) === Number(m[1]) : s === Number(c.status);
  };
  const isDlq = (id: string) => arch.edges.some((e) => e.target === id && arch.nodes.find((n) => n.id === e.source)?.type === "sqs" && arch.nodes.find((n) => n.id === id)?.type === "sqs");
  let n = 0;
  switch (c.metric) {
    case "objects":
      for (const node of arch.nodes) if (node.type === "s3" && inScope(node.id)) n += [...(view.nodes[node.id]?.objects.keys() ?? [])].filter(prefixOk).length;
      return n;
    case "items":
      for (const node of arch.nodes) if (node.type === "dynamodb" && inScope(node.id)) n += [...(view.nodes[node.id]?.items.keys() ?? [])].filter(prefixOk).length;
      return n;
    case "messages_left":
      for (const node of arch.nodes) {
        if (node.type !== "sqs" || !inScope(node.id) || (!ids && isDlq(node.id))) continue;
        n += [...(view.nodes[node.id]?.messages.values() ?? [])].filter((m) => m.state === "visible" || m.state === "inflight").length;
      }
      return n;
    case "dlq":
      return events.filter((e) => e.type === "to_dlq" && (!ids || ids.has(e.nodeId) || ids.has(e.dlqId))).length;
    case "invocations":
      return events.filter((e) => e.type === "invoke_start" && inScope(e.nodeId)).length;
    case "failures":
      return events.filter((e) => e.type === "invoke_end" && e.status !== "ok" && inScope(e.nodeId)).length;
    case "api_responses":
      return events.filter((e) => e.type === "api_response" && inScope(e.nodeId) && statusOk(e.status)).length;
    case "lost":
      return events.filter((e) => e.type === "dropped" && !!e.nodeId && inScope(e.nodeId)).length;
    case "published":
      return events.filter((e) => e.type === "publish" && inScope(e.nodeId)).length;
    case "rejected_writes":
      return events.filter((e) => e.type === "ddb_put" && e.conditionFailed && inScope(e.nodeId)).length;
    case "emails":
      return events.filter((e) => e.type === "email" && inScope(e.nodeId)).length;
    case "rows":
      for (const node of arch.nodes) if (node.type === "rds" && inScope(node.id)) n += [...(view.nodes[node.id]?.rows.keys() ?? [])].filter(prefixOk).length;
      return n;
    case "failed_executions":
      return events.filter((e) => e.type === "sfn_end" && e.status === "failed" && inScope(e.nodeId)).length;
    case "alarms":
      return events.filter((e) => e.type === "alarm" && inScope(e.nodeId)).length;
  }
  return 0;
}

const compare = (a: number, op: Check["op"], b: number) => (op === "==" ? a === b : op === "!=" ? a !== b : op === ">=" ? a >= b : op === "<=" ? a <= b : op === ">" ? a > b : a < b);

export async function runCustomTest(arch: Architecture, baseInj: Injection, seed: number, t: CustomTest, makeRunner: () => LambdaRunner): Promise<TestResult> {
  const id = customId(t);
  const problems = testProblems(arch, t);
  if (problems.length) return { id, status: "fail", headline: `Can't run: ${problems[0]}`, findings: problems, hints: ["Update or remove this test so it matches the diagram."], events: [] };

  const byName = new Map(arch.nodes.map((n) => [n.name, n]));
  const inj: Injection = {
    ...baseInj,
    ...(t.input?.payload !== undefined ? { payload: t.input.payload } : {}),
    ...(t.input?.count !== undefined ? { count: Math.max(1, Math.min(200, t.input.count)) } : {}),
    ...(t.input?.intervalMs !== undefined ? { intervalMs: Math.max(0, t.input.intervalMs) } : {}),
    ...(t.input?.key !== undefined ? { key: t.input.key } : {}),
    ...(t.input?.target ? { nodeId: byName.get(t.input.target)!.id } : {}),
  };
  const chaos: Chaos = { ...NO_CHAOS, ...t.chaos, seed };
  const faults: EngineFault[] = (t.faults ?? []).map((f) => {
    const { service, ...rest } = f;
    return { ...rest, nodeId: byName.get(service)!.id, label: describeFault(f) };
  });
  const events = await simulate(structuredClone(arch), [inj], chaos, makeRunner(), LIMITS, faults);

  const inputs = events.filter((e) => e.type === "inject").length;
  const lines: { ok: boolean; text: string }[] = [];
  const end = events.find((e) => e.type === "run_end");
  if (t.mustSettle !== false) {
    const ok = end?.type === "run_end" && end.reason === "done";
    lines.push({ ok, text: ok ? "the run settled" : "the run never settled (endless retries or a loop)" });
  }
  for (const c of t.checks) {
    const actual = measure(arch, events, c);
    const expected = c.value === "inputs" ? inputs : c.value;
    lines.push({ ok: compare(actual, c.op, expected), text: `${describeCheck(c)}: got ${actual}${c.value === "inputs" ? ` (inputs = ${inputs})` : ""}` });
  }
  const failed = lines.filter((l) => !l.ok);
  return {
    id,
    status: failed.length ? "fail" : "pass",
    headline: failed.length ? `${failed.length} of ${lines.length} checks failed: ${failed[0].text}.` : `All ${lines.length} checks passed.`,
    findings: lines.map((l) => `${l.ok ? "PASS" : "FAIL"}  ${l.text}`),
    hints: [],
    events,
  };
}

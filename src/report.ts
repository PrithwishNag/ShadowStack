import type { Architecture } from "./model";
import type { SimEvent } from "./sim/events";
import { estimateCost } from "./cost";
import { nodeSummary, reduce } from "./view";

/**
 * A compact, text-friendly summary of a run: what an AI agent (via MCP) needs to
 * judge whether the architecture behaved, without the full event stream.
 */
export interface RunReport {
  outcome: string;
  simulatedSeconds: number;
  stats: Record<string, number>;
  services: { name: string; type: string; summary: string }[];
  failures: { lambda: string; trigger: string; status: string; error?: string; logs: string[] }[];
  apiResponses: { status: number; body: string }[];
  lost: string[];
  s3Objects: Record<string, { key: string; body: string; writes: number }[]>;
  dynamoItems: Record<string, unknown[]>;
  /** RDS rows, SES emails, Step Functions executions, alarms (only for services in the diagram). */
  rdsRows?: Record<string, unknown[]>;
  emails?: Record<string, { to: string; subject: string }[]>;
  executions?: Record<string, { id: string; status: string; error?: string }[]>;
  alarms?: string[];
  log: string[];
  cost: { perMillionInputs: number | null; alwaysOnMonthly: number; monthlyAt100kPerDay: number | null; topCosts: string[]; note: string };
  /** Set when a "break it" drill is loaded: did this run show the bug? */
  drill?: { title: string; ok: boolean; headline: string };
}

const clip = (s: string, n = 300) => (s.length > n ? s.slice(0, n) + "…" : s);

export function summarizeRun(arch: Architecture, events: SimEvent[]): RunReport {
  const names = Object.fromEntries(arch.nodes.map((n) => [n.id, n.name]));
  const view = reduce(events, events.length, names);
  const end = events.find((e) => e.type === "run_end");
  const reason = end?.type === "run_end" ? end.reason : "done";
  const cost = estimateCost(arch, events);

  const failures: RunReport["failures"] = [];
  const s3Objects: RunReport["s3Objects"] = {};
  const dynamoItems: RunReport["dynamoItems"] = {};
  const apiResponses: RunReport["apiResponses"] = [];
  const extra: Pick<RunReport, "rdsRows" | "emails" | "executions" | "alarms"> = {};
  for (const n of arch.nodes) {
    const nv = view.nodes[n.id];
    if (!nv) continue;
    for (const inv of nv.invocations.values()) {
      if (inv.status === "error" || inv.status === "timeout")
        failures.push({ lambda: n.name, trigger: inv.trigger, status: inv.status, error: inv.error, logs: inv.logs.slice(-5) });
    }
    if (n.type === "s3") s3Objects[n.name] = [...nv.objects.values()].slice(0, 10).map((o) => ({ key: o.key, body: clip(o.body), writes: o.writes }));
    if (n.type === "dynamodb") dynamoItems[n.name] = [...nv.items.values()].slice(0, 10).map((i) => i.item);
    if (n.type === "apigw" || n.type === "alb") for (const r of nv.requests.values()) if (r.status) apiResponses.push({ status: r.status, body: clip(r.response ?? "", 200) });
    if (n.type === "rds") (extra.rdsRows ??= {})[n.name] = [...nv.rows.entries()].slice(0, 10).map(([k, r]) => ({ key: k, ...r.row }));
    if (n.type === "ses") (extra.emails ??= {})[n.name] = nv.emails.slice(0, 10).map((m) => ({ to: m.to, subject: m.subject }));
    if (n.type === "stepfunctions") (extra.executions ??= {})[n.name] = [...nv.executions.values()].slice(0, 10).map((x) => ({ id: x.execId, status: x.status, ...(x.error ? { error: clip(x.error, 200) } : {}) }));
    if (n.type === "cloudwatch" && nv.alarm) (extra.alarms ??= []).push(`${n.name}: ${nv.alarm.reason}`);
  }

  return {
    outcome:
      reason === "done"
        ? "Finished: everything settled."
        : reason === "time_limit"
          ? "Stopped at the simulated time limit: something is still retrying (for example a poison message with no DLQ)."
          : "Stopped at the event limit: probably a runaway loop (for example a Lambda writing to the bucket that triggers it).",
    simulatedSeconds: +((end?.t ?? 0) / 1000).toFixed(2),
    stats: { ...(view.stats ?? {}) },
    services: arch.nodes.map((n) => ({ name: n.name, type: n.type, summary: nodeSummary(n.type, view.nodes[n.id])?.text ?? "not used" })),
    failures: failures.slice(0, 15),
    apiResponses: apiResponses.slice(0, 15),
    lost: events.filter((e) => e.type === "dropped" && e.nodeId).map((e) => (e.type === "dropped" ? e.detail : "")).slice(0, 10),
    s3Objects,
    dynamoItems,
    ...extra,
    log: view.log.slice(-40).map((l) => `${(l.t / 1000).toFixed(2)}s ${l.text}`),
    cost: {
      perMillionInputs: cost.unbounded ? null : +cost.perMillionInputs.toFixed(2),
      alwaysOnMonthly: +cost.fixedMonthly.toFixed(2),
      monthlyAt100kPerDay: cost.unbounded ? null : +cost.monthly(100_000).toFixed(2),
      topCosts: cost.lines.slice(0, 5).map((l) => `${l.name}: ${l.detail}`),
      note: cost.unbounded ? "Unbounded: the run was cut off while still going." : "USD, approximate us-east-1 on-demand list prices, no free tier.",
    },
  };
}

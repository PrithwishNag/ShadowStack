import { DEFAULT_KINESIS, DEFAULT_LAMBDA, DEFAULT_RDS, DEFAULT_SERVER, isServer, type Architecture, type ServiceNode, type ServiceType } from "./model";
import type { SimEvent } from "./sim/events";

/**
 * Approximate public on-demand list prices (USD, us-east-1), without the free
 * tier. They change over time; the AWS pricing pages are the source of truth.
 */
export const PRICES = {
  lambdaRequest: 0.2 / 1e6,
  lambdaGbSecond: 0.0000166667,
  sqsRequest: 0.4 / 1e6,
  snsPublish: 0.5 / 1e6,
  eventBridgeEvent: 1.0 / 1e6, // custom events
  apiRequest: 3.5 / 1e6, // REST API
  s3Put: 0.005 / 1000,
  s3Get: 0.0004 / 1000,
  ddbWriteUnit: 0.625 / 1e6, // on-demand, per WRU (1 KB)
  ddbReadUnit: 0.125 / 1e6, // on-demand, per RRU (4 KB strongly / 8 KB eventually consistent)
  sfnTransition: 0.025 / 1000, // Standard workflows
  kinesisPut: 0.014 / 1e6, // per 25 KB PUT payload unit
  firehoseRecord: (0.029 * 5) / (1024 * 1024), // $0.029 per GB, each record rounded up to 5 KB
  sesEmail: 0.1 / 1000,
  secretCall: 0.05 / 10_000,
  // Always-on, per hour
  ec2Hour: 0.0208, // t3.small
  fargateHour: 0.5 * 0.04048 + 1 * 0.004445, // 0.5 vCPU, 1 GB task
  albHour: 0.0225, // plus LCUs, not counted
  kinesisShardHour: 0.015,
  rdsHour: 0.017, // db.t3.micro, single-AZ
  rdsProxyHour: 2 * 0.015, // minimum 2 vCPU
  cacheHour: 0.017, // cache.t3.micro
  // Per month
  secretMonth: 0.4,
  alarmMonth: 0.1,
};
const HOURS = 730;

export interface CostLine {
  nodeId: string;
  name: string;
  type: ServiceType;
  detail: string;
  /** Cost of this run (the injected inputs only). */
  run: number;
  /** Always-on charges per month (instances, shards, alarms…), whatever the volume. */
  fixedMonthly: number;
}

export interface CostEstimate {
  lines: CostLine[];
  run: number;
  /** Inputs this run handled (what the per-day volume scales from). */
  inputs: number;
  monthly: (inputsPerDay: number) => number;
  /** One line's share of the monthly total. */
  lineMonthly: (line: CostLine, inputsPerDay: number) => number;
  fixedMonthly: number;
  perMillionInputs: number;
  /** The run hit a simulator limit, so real cost has no upper bound. */
  unbounded: boolean;
}

const kb = (s: string) => Math.max(1, Math.ceil(new Blob([s]).size / 1024));

export function estimateCost(arch: Architecture, events: SimEvent[]): CostEstimate {
  const byId = new Map(arch.nodes.map((n) => [n.id, n]));
  const acc = new Map<string, { run: number; counts: Record<string, number> }>();
  const add = (nodeId: string, what: string, n: number, price: number) => {
    const a = acc.get(nodeId) ?? { run: 0, counts: {} };
    a.counts[what] = (a.counts[what] ?? 0) + n;
    a.run += n * price;
    acc.set(nodeId, a);
  };
  let inputs = 0;
  let unbounded = false;

  for (const e of events) {
    switch (e.type) {
      case "inject":
        inputs++;
        break;
      case "enqueue":
        if (!e.duplicate) add(e.nodeId, "sends", 1, PRICES.sqsRequest);
        break;
      case "receive":
        // One ReceiveMessage per batch, plus one DeleteMessageBatch.
        add(e.nodeId, "receives", 1, PRICES.sqsRequest);
        add(e.nodeId, "deletes", 1, PRICES.sqsRequest);
        break;
      case "publish":
        if (byId.get(e.nodeId)?.type === "eventbridge") add(e.nodeId, "events", 1, PRICES.eventBridgeEvent);
        else add(e.nodeId, "publishes", 1, PRICES.snsPublish);
        break;
      case "api_request":
        add(e.nodeId, "requests", 1, PRICES.apiRequest);
        break;
      case "invoke_start":
        if (isServer(byId.get(e.nodeId)?.type ?? "lambda")) break; // servers are billed per hour
        add(e.nodeId, "invocations", 1, PRICES.lambdaRequest);
        break;
      case "invoke_end": {
        if (isServer(byId.get(e.nodeId)?.type ?? "lambda")) break;
        const mem = byId.get(e.nodeId)?.config.lambda?.memoryMb ?? DEFAULT_LAMBDA.memoryMb ?? 128;
        add(e.nodeId, "GB-s", (e.durationMs / 1000) * (mem / 1024), PRICES.lambdaGbSecond);
        break;
      }
      case "s3_put":
        add(e.nodeId, "PUTs", 1, PRICES.s3Put);
        break;
      case "ddb_put":
        // A failed conditional write still consumes write capacity.
        add(e.nodeId, "write units", kb(JSON.stringify(e.item)), PRICES.ddbWriteUnit);
        break;
      case "read":
        if (e.op === "s3_get") add(e.nodeId, "GETs", 1, PRICES.s3Get);
        else if (e.op === "secret_get") add(e.nodeId, "API calls", 1, PRICES.secretCall);
        else add(e.nodeId, "read units", 0.5, PRICES.ddbReadUnit);
        break;
      case "sfn_end":
        add(e.nodeId, "state transitions", e.transitions, PRICES.sfnTransition);
        break;
      case "stream_put":
        if (byId.get(e.nodeId)?.type === "kinesis") add(e.nodeId, "PUT units", Math.ceil(new Blob([e.data]).size / 25_600) || 1, PRICES.kinesisPut);
        break;
      case "buffer":
        if (e.size > 0) add(e.nodeId, "records", 1, PRICES.firehoseRecord);
        break;
      case "email":
        add(e.nodeId, "emails", 1, PRICES.sesEmail);
        break;
      case "run_end":
        unbounded = e.reason !== "done";
        break;
    }
  }

  const ids = new Set([...acc.keys(), ...arch.nodes.filter((n) => fixedCost(n)).map((n) => n.id)]);
  const lines: CostLine[] = [...ids]
    .filter((id) => byId.has(id))
    .map((id) => {
      const n = byId.get(id)!;
      const a = acc.get(id) ?? { run: 0, counts: {} };
      const fixed = fixedCost(n);
      const detail = [
        ...(fixed ? [fixed.detail] : []),
        ...Object.entries(a.counts).map(([k, v]) => `${k === "GB-s" ? v.toFixed(2) : +v.toFixed(1)} ${k}`),
      ].join(" · ");
      return { nodeId: id, name: n.name, type: n.type, detail, run: a.run, fixedMonthly: fixed?.monthly ?? 0 };
    });

  const run = lines.reduce((s, l) => s + l.run, 0);
  const fixedMonthly = lines.reduce((s, l) => s + l.fixedMonthly, 0);
  const perInput = inputs ? run / inputs : 0;
  const usage = (l: CostLine, perDay: number) => (inputs ? (l.run / inputs) * perDay * 30 : 0);
  lines.sort((x, y) => usage(y, 100_000) + y.fixedMonthly - (usage(x, 100_000) + x.fixedMonthly));
  return {
    lines,
    run,
    inputs,
    monthly: (perDay) => perInput * perDay * 30 + fixedMonthly,
    lineMonthly: (l, perDay) => usage(l, perDay) + l.fixedMonthly,
    fixedMonthly,
    perMillionInputs: perInput * 1e6,
    unbounded,
  };
}

/** Charges that run all month regardless of traffic. */
function fixedCost(n: ServiceNode): { monthly: number; detail: string } | null {
  const money = (v: number) => `$${v.toFixed(2)}/mo`;
  if (isServer(n.type)) {
    const c = n.config.lambda ?? DEFAULT_SERVER;
    const count = Math.max(1, c.instances ?? 1);
    const m = count * HOURS * (n.type === "ec2" ? PRICES.ec2Hour : PRICES.fargateHour);
    return { monthly: m, detail: `${count} × ${n.type === "ec2" ? "t3.small" : "0.5 vCPU / 1 GB task"} always on (${money(m)})` };
  }
  if (n.type === "alb") return { monthly: HOURS * PRICES.albHour, detail: `always on (${money(HOURS * PRICES.albHour)}, plus capacity units)` };
  if (n.type === "kinesis") {
    const shards = Math.max(1, (n.config.kinesis ?? DEFAULT_KINESIS).shards);
    const m = shards * HOURS * PRICES.kinesisShardHour;
    return { monthly: m, detail: `${shards} shard${shards > 1 ? "s" : ""} (${money(m)})` };
  }
  if (n.type === "rds") {
    const proxy = (n.config.rds ?? DEFAULT_RDS).proxy;
    const m = HOURS * (PRICES.rdsHour + (proxy ? PRICES.rdsProxyHour : 0));
    return { monthly: m, detail: `db.t3.micro${proxy ? " + proxy" : ""} (${money(m)})` };
  }
  if (n.type === "elasticache") return { monthly: HOURS * PRICES.cacheHour, detail: `cache.t3.micro (${money(HOURS * PRICES.cacheHour)})` };
  if (n.type === "secrets") {
    const count = Math.max(1, Object.keys(n.config.secrets?.secrets ?? {}).length);
    return { monthly: count * PRICES.secretMonth, detail: `${count} secret${count > 1 ? "s" : ""} (${money(count * PRICES.secretMonth)})` };
  }
  if (n.type === "cloudwatch") return { monthly: PRICES.alarmMonth, detail: `1 alarm (${money(PRICES.alarmMonth)})` };
  return null;
}

export function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return "<$0.01";
  if (n < 100) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

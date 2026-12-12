import { DEFAULT_LAMBDA, type Architecture, type ServiceType } from "./model";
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
};

export interface CostLine {
  nodeId: string;
  name: string;
  type: ServiceType;
  detail: string;
  /** Cost of this run (the injected inputs only). */
  run: number;
}

export interface CostEstimate {
  lines: CostLine[];
  run: number;
  /** Inputs this run handled (what the per-day volume scales from). */
  inputs: number;
  monthly: (inputsPerDay: number) => number;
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
        add(e.nodeId, "invocations", 1, PRICES.lambdaRequest);
        break;
      case "invoke_end": {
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
        else add(e.nodeId, "read units", 0.5, PRICES.ddbReadUnit);
        break;
      case "run_end":
        unbounded = e.reason !== "done";
        break;
    }
  }

  const lines: CostLine[] = [...acc.entries()]
    .filter(([id]) => byId.has(id))
    .map(([id, a]) => {
      const n = byId.get(id)!;
      const detail = Object.entries(a.counts)
        .map(([k, v]) => `${k === "GB-s" ? v.toFixed(2) : +v.toFixed(1)} ${k}`)
        .join(" · ");
      return { nodeId: id, name: n.name, type: n.type, detail, run: a.run };
    })
    .sort((x, y) => y.run - x.run);

  const run = lines.reduce((s, l) => s + l.run, 0);
  const perInput = inputs ? run / inputs : 0;
  return {
    lines,
    run,
    inputs,
    monthly: (perDay) => perInput * perDay * 30,
    perMillionInputs: perInput * 1e6,
    unbounded,
  };
}

export function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return "<$0.01";
  if (n < 100) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

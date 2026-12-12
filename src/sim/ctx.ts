/**
 * The `ctx` object handlers receive. This function is serialised into the worker
 * harness with Function.prototype.toString, so it must not reference anything
 * outside its own body.
 */
export function makeCtx(call: (service: string, op: string, args: Record<string, unknown>) => Promise<unknown>, info: { functionName: string; awsRequestId: string }) {
  const str = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  return {
    functionName: info.functionName,
    awsRequestId: info.awsRequestId,
    s3: {
      put: (key: string, body: unknown, opts: { bucket?: string } = {}) => call("s3", "put", { key, body: str(body), ...opts }),
      get: (key: string, opts: { bucket?: string } = {}) => call("s3", "get", { key, ...opts }),
    },
    dynamo: {
      put: (item: Record<string, unknown>, opts: { table?: string; ifNotExists?: boolean } = {}) => call("dynamodb", "put", { item, ...opts }),
      get: (key: string | number, opts: { table?: string } = {}) => call("dynamodb", "get", { key, ...opts }),
    },
    sqs: {
      /** FIFO queues: pass groupId (ordering) and optionally dedupId. */
      send: (body: unknown, opts: { queue?: string; groupId?: string; dedupId?: string } = {}) => call("sqs", "send", { body: str(body), ...opts }),
    },
    sns: {
      publish: (message: unknown, opts: { topic?: string } = {}) => call("sns", "publish", { message: str(message), ...opts }),
    },
    events: {
      /** entry: { source, "detail-type", detail } */
      put: (entry: unknown, opts: { bus?: string } = {}) => call("eventbridge", "put", { entry: JSON.parse(str(entry)), ...opts }),
    },
    sfn: {
      /** Starts a Step Functions execution; resolves to { executionArn }. */
      start: (input: unknown, opts: { stateMachine?: string } = {}) => call("stepfunctions", "start", { input: JSON.parse(str(input ?? {})), ...opts }),
    },
    kinesis: {
      put: (data: unknown, opts: { partitionKey: string; stream?: string }) => call("kinesis", "put", { data: str(data), ...opts }),
    },
    firehose: {
      put: (record: unknown, opts: { stream?: string } = {}) => call("firehose", "put", { record: str(record), ...opts }),
    },
    ses: {
      send: (message: { to: string; subject: string; body?: string }, opts: { identity?: string } = {}) => call("ses", "send", { message, ...opts }),
    },
    /** A relational database. Every row needs an id (the primary key). */
    rds: {
      insert: (table: string, row: Record<string, unknown>, opts: { db?: string } = {}) => call("rds", "insert", { sqlTable: table, row, ...opts }),
      update: (table: string, id: unknown, patch: Record<string, unknown>, opts: { db?: string } = {}) => call("rds", "update", { sqlTable: table, id, patch, ...opts }),
      select: (table: string, where: Record<string, unknown> = {}, opts: { db?: string } = {}) => call("rds", "select", { sqlTable: table, where, ...opts }),
    },
    cache: {
      get: (key: string, opts: { cluster?: string } = {}) => call("elasticache", "get", { key, ...opts }),
      set: (key: string, value: unknown, opts: { ttlSec?: number; cluster?: string } = {}) => call("elasticache", "set", { key, value: value === undefined ? null : JSON.parse(JSON.stringify(value)), ...opts }),
      del: (key: string, opts: { cluster?: string } = {}) => call("elasticache", "del", { key, ...opts }),
    },
    secrets: {
      get: (name: string, opts: { store?: string } = {}) => call("secrets", "get", { name, ...opts }),
    },
  };
}

export function formatLog(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === "string") return a;
      if (a instanceof Error) return `${a.name}: ${a.message}`;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(" ");
}

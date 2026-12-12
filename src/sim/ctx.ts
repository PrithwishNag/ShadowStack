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
      send: (body: unknown, opts: { queue?: string } = {}) => call("sqs", "send", { body: str(body), ...opts }),
    },
    sns: {
      publish: (message: unknown, opts: { topic?: string } = {}) => call("sns", "publish", { message: str(message), ...opts }),
    },
    events: {
      /** entry: { source, "detail-type", detail } */
      put: (entry: unknown, opts: { bus?: string } = {}) => call("eventbridge", "put", { entry: JSON.parse(str(entry)), ...opts }),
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

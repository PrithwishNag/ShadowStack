import type { ServiceNode } from "../model";
import { DEFAULT_LAMBDA } from "../model";
import type { InvokeResult, LambdaRunner, ServiceCall } from "./engine";
import { formatLog, makeCtx } from "./ctx";

/**
 * Runs each Lambda's handler in its own module Web Worker created from a blob.
 * Workers have no DOM, and the page CSP (inherited by blob workers) blocks all
 * network access and eval, so code from a shared link can't phone home.
 */
const HARNESS = `
;const __makeCtx = ${makeCtx.toString()};
const __formatLog = ${formatLog.toString()};
const __pending = new Map();
let __seq = 0;
const __call = (service, op, args) => new Promise((resolve, reject) => {
  const id = ++__seq;
  __pending.set(id, { resolve, reject });
  postMessage({ type: "call", id, service, op, args });
});
for (const level of ["log", "info", "warn", "error", "debug"]) {
  console[level] = (...a) => postMessage({ type: "log", text: (level === "log" || level === "info" ? "" : level.toUpperCase() + " ") + __formatLog(a) });
}
self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === "result") {
    const p = __pending.get(m.id);
    __pending.delete(m.id);
    if (!p) return;
    if (m.error) { const err = new Error(m.error.message); err.name = m.error.name; p.reject(err); } else p.resolve(m.value);
    return;
  }
  if (m.type === "invoke") {
    try {
      if (typeof handler !== "function") throw new Error("Your code must export an async function named handler");
      const out = await handler(m.event, __makeCtx(__call, { functionName: m.functionName, awsRequestId: m.invId }));
      postMessage({ type: "done", value: out === undefined ? null : JSON.parse(JSON.stringify(out)) });
    } catch (err) {
      postMessage({ type: "fail", message: (err && err.name ? err.name + ": " : "") + (err && err.message ? err.message : String(err)) });
    }
  }
};
`;

export function createWorkerRunner(): LambdaRunner {
  const workers = new Map<string, { code: string; worker: Worker; url: string }>();

  const spawn = (fn: ServiceNode) => {
    const code = (fn.config.lambda ?? DEFAULT_LAMBDA).code;
    const existing = workers.get(fn.id);
    if (existing && existing.code === code) return existing;
    if (existing) kill(fn.id);
    const url = URL.createObjectURL(new Blob([code, HARNESS], { type: "text/javascript" }));
    const entry = { code, worker: new Worker(url, { type: "module", name: `lambda:${fn.name}` }), url };
    workers.set(fn.id, entry);
    return entry;
  };

  const kill = (id: string) => {
    const w = workers.get(id);
    if (!w) return;
    w.worker.terminate();
    URL.revokeObjectURL(w.url);
    workers.delete(id);
  };

  return {
    invoke(fn: ServiceNode, event: unknown, invId: string, call: ServiceCall, wallTimeoutMs: number): Promise<InvokeResult> {
      const { worker } = spawn(fn);
      const logs: string[] = [];
      return new Promise<InvokeResult>((resolve) => {
        const finish = (r: InvokeResult) => {
          clearTimeout(timer);
          worker.onmessage = null;
          worker.onerror = null;
          resolve(r);
        };
        const timer = setTimeout(() => {
          kill(fn.id); // a hung handler can't be interrupted, only killed
          finish({ status: "timeout", error: `Task timed out (handler did not finish within ${(wallTimeoutMs / 1000).toFixed(1)}s of real time)`, logs });
        }, wallTimeoutMs);

        worker.onerror = (e) => {
          e.preventDefault();
          kill(fn.id);
          finish({ status: "error", error: `Code failed to load: ${e.message || "syntax error"}`, logs });
        };
        worker.onmessage = async (e: MessageEvent) => {
          const m = e.data as { type: string; [k: string]: unknown };
          if (m.type === "log") logs.push(String(m.text).slice(0, 2000));
          else if (m.type === "done") finish({ status: "ok", output: m.value, logs });
          else if (m.type === "fail") finish({ status: "error", error: String(m.message), logs });
          else if (m.type === "call") {
            try {
              const value = await call(String(m.service), String(m.op), (m.args ?? {}) as Record<string, unknown>);
              worker.postMessage({ type: "result", id: m.id, value });
            } catch (err) {
              const er = err as Error;
              worker.postMessage({ type: "result", id: m.id, error: { name: er.name, message: er.message } });
            }
          }
        };
        worker.postMessage({ type: "invoke", invId, event, functionName: fn.name });
      });
    },
    dispose() {
      for (const id of [...workers.keys()]) kill(id);
    },
  };
}

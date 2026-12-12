/** Everything the simulator does is recorded as a timeline of events (t = virtual ms). */
export type SimEvent =
  | { type: "inject"; t: number; nodeId: string; label: string }
  | { type: "enqueue"; t: number; nodeId: string; uid: string; messageId: string; body: string; duplicate?: boolean }
  | { type: "receive"; t: number; nodeId: string; uids: string[]; lambdaId: string; invId: string }
  | { type: "visible"; t: number; nodeId: string; uid: string; receiveCount: number }
  | { type: "delete"; t: number; nodeId: string; uid: string }
  | { type: "to_dlq"; t: number; nodeId: string; uid: string; dlqId: string; receiveCount: number }
  | { type: "publish"; t: number; nodeId: string; messageId: string; body: string }
  | { type: "invoke_start"; t: number; nodeId: string; invId: string; trigger: string; event: unknown; attempt: number }
  | {
      type: "invoke_end";
      t: number;
      nodeId: string;
      invId: string;
      status: "ok" | "error" | "timeout";
      output?: unknown;
      error?: string;
      logs: string[];
      durationMs: number;
    }
  | { type: "throttle"; t: number; nodeId: string; detail: string }
  | { type: "s3_put"; t: number; nodeId: string; key: string; body: string; invId?: string; overwrite: boolean }
  | { type: "ddb_put"; t: number; nodeId: string; key: string; item: Record<string, unknown>; invId?: string; conditionFailed: boolean }
  | { type: "api_request"; t: number; nodeId: string; reqId: string; body: string }
  | { type: "api_response"; t: number; nodeId: string; reqId: string; status: number; body: string }
  | { type: "flow"; t: number; edgeId: string }
  | { type: "unmatched"; t: number; nodeId: string; messageId: string }
  /** The service refused the request (e.g. EventBridge MalformedDetail). The sender sees the error. */
  | { type: "rejected"; t: number; nodeId: string; detail: string }
  | { type: "read"; t: number; nodeId: string; op: "s3_get" | "ddb_get"; invId: string }
  | { type: "dropped"; t: number; nodeId: string; detail: string }
  | { type: "chaos"; t: number; nodeId: string; detail: string }
  | { type: "run_end"; t: number; reason: "done" | "time_limit" | "event_limit"; stats: RunStats };

export interface RunStats {
  invocations: number;
  failures: number;
  dlq: number;
  dropped: number;
  duplicates: number;
  s3Writes: number;
  ddbWrites: number;
}

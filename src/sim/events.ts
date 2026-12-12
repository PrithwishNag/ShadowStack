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
  | { type: "read"; t: number; nodeId: string; op: "s3_get" | "ddb_get" | "secret_get"; invId: string }
  /** A server (EC2 / ECS) had every worker busy, so the request waits. size = requests waiting. */
  | { type: "backlog"; t: number; nodeId: string; size: number }
  /** Cognito checked a request's token. */
  | { type: "auth"; t: number; nodeId: string; reqId: string; ok: boolean; user?: string }
  | { type: "sfn_start"; t: number; nodeId: string; execId: string; input: unknown; source: string }
  | { type: "sfn_end"; t: number; nodeId: string; execId: string; status: "succeeded" | "failed"; output?: unknown; error?: string; transitions: number }
  | { type: "stream_put"; t: number; nodeId: string; shard: number; seq: string; key: string; data: string }
  | { type: "stream_read"; t: number; nodeId: string; seqs: string[]; invId: string }
  | { type: "stream_done"; t: number; nodeId: string; seqs: string[]; outcome: "ok" | "retry" | "skipped" }
  /** Firehose buffer size after a put or a flush. */
  | { type: "buffer"; t: number; nodeId: string; size: number }
  | { type: "fh_flush"; t: number; nodeId: string; key: string; count: number }
  | { type: "email"; t: number; nodeId: string; to: string; subject: string; body: string; invId: string }
  | { type: "rds"; t: number; nodeId: string; op: "insert" | "update" | "select"; table: string; id?: string; row?: Record<string, unknown>; error?: string; invId: string }
  | { type: "rds_conn"; t: number; nodeId: string; open: number }
  | { type: "cache"; t: number; nodeId: string; op: "get" | "set" | "del"; key: string; hit?: boolean; invId: string }
  | { type: "alarm"; t: number; nodeId: string; value: number; reason: string }
  /** A FIFO queue dropped a message with the same deduplication id as one sent in the last 5 minutes. */
  | { type: "deduped"; t: number; nodeId: string; messageId: string }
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

import type { Shared } from "./share";
import type { RunReport } from "./report";

/**
 * The MCP server and the browser app share a local folder; no network is involved.
 *   architecture.shadowstack.json  both sides read and write it (last writer wins)
 *   run-request.json          the MCP server asks the app to run
 *   run-result.json           the app answers with a RunReport
 * Lambda code only ever runs in the browser sandbox, never in the MCP server.
 */
export const ARCH_FILE = "architecture.shadowstack.json";
export const REQUEST_FILE = "run-request.json";
export const RESULT_FILE = "run-result.json";

export interface WorkspaceState extends Shared {
  updatedBy: "mcp" | "app";
  updatedAt: string;
}

export interface RunRequest {
  id: string;
  at: string;
  /** "run" (default): one run of the test input. "tests": the resilience suite. */
  kind?: "run" | "tests";
  /** Run just this test id (built-in id or custom:<id>). */
  only?: string;
}

export interface RunResult {
  id: string;
  at: string;
  report?: RunReport;
  tests?: { score: string; results: { test: string; status: string; headline: string; findings: string[]; hints: string[] }[] };
  error?: string;
}

/** Comparable form, so a side can tell a real change from its own echo. */
export const fingerprint = (s: Pick<Shared, "arch" | "injection" | "chaos" | "tests">) => JSON.stringify([s.arch, s.injection, s.chaos, s.tests ?? []]);

/** The app touches this every few seconds while a folder is connected. */
export const HEARTBEAT_FILE = "app-heartbeat.json";
export const HEARTBEAT_MS = 3000;

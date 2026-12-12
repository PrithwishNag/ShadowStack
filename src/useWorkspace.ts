import { useEffect, useRef, useState } from "react";
import { isShared, type Shared } from "./share";
import { ARCH_FILE, HEARTBEAT_FILE, HEARTBEAT_MS, REQUEST_FILE, RESULT_FILE, fingerprint, type RunResult } from "./workspace";

type DirHandle = FileSystemDirectoryHandle;
declare global {
  interface Window {
    showDirectoryPicker?: (options?: { id?: string; mode?: "read" | "readwrite" }) => Promise<DirHandle>;
  }
}

export const workspaceSupported = () => typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";

async function readText(dir: DirHandle, name: string): Promise<string | null> {
  try {
    const fh = await dir.getFileHandle(name);
    return await (await fh.getFile()).text();
  } catch {
    return null;
  }
}

async function writeText(dir: DirHandle, name: string, text: string) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
}

const parse = (t: string | null): Shared | null => {
  if (!t) return null;
  try {
    const d = JSON.parse(t);
    return isShared(d) ? d : null;
  } catch {
    return null;
  }
};

/**
 * Two-way sync with a local folder that the ShadowStack MCP server also uses. Uses the
 * File System Access API, so there is no network traffic and the page CSP stays
 * at connect-src 'none'.
 */
export function useWorkspace(opts: { state: Shared; onRemote: (s: Shared) => void; onRunRequest: (id: string, kind: "run" | "tests", only?: string) => void }) {
  const [dir, setDir] = useState<DirHandle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastText = useRef<string | null>(null);
  const lastFp = useRef("");
  const lastReq = useRef<string | null>(null);
  const latest = useRef(opts);
  latest.current = opts;

  async function connect() {
    setError(null);
    try {
      const d = await window.showDirectoryPicker!({ id: "shadowstack-ai", mode: "readwrite" });
      const req = await readText(d, REQUEST_FILE);
      try {
        lastReq.current = req ? JSON.parse(req).id : null; // don't replay an old request
      } catch {
        lastReq.current = null;
      }
      const t = await readText(d, ARCH_FILE);
      const remote = parse(t);
      if (remote) {
        lastText.current = t;
        lastFp.current = fingerprint(remote);
        latest.current.onRemote(remote);
      } else {
        lastFp.current = ""; // the push effect writes the current state
      }
      await writeText(d, HEARTBEAT_FILE, JSON.stringify({ at: new Date().toISOString() }));
      setDir(d);
    } catch (err) {
      if ((err as Error).name !== "AbortError") setError((err as Error).message);
    }
  }

  function disconnect() {
    setDir(null);
  }

  // Poll for changes from the MCP server and for run requests.
  useEffect(() => {
    if (!dir) return;
    let stopped = false;
    let lastBeat = 0;
    const tick = async () => {
      try {
        const t = await readText(dir, ARCH_FILE);
        if (t !== null && t !== lastText.current) {
          lastText.current = t;
          const remote = parse(t);
          if (remote && fingerprint(remote) !== fingerprint(latest.current.state)) {
            lastFp.current = fingerprint(remote);
            latest.current.onRemote(remote);
          }
        }
        const r = await readText(dir, REQUEST_FILE);
        if (r) {
          const req = JSON.parse(r) as { id?: string; kind?: "run" | "tests"; only?: string };
          const id = req.id;
          if (id && id !== lastReq.current) {
            lastReq.current = id;
            latest.current.onRunRequest(id, req.kind === "tests" ? "tests" : "run", req.only);
          }
        }
        if (Date.now() - lastBeat > HEARTBEAT_MS) {
          lastBeat = Date.now();
          await writeText(dir, HEARTBEAT_FILE, JSON.stringify({ at: new Date().toISOString() }));
        }
      } catch (err) {
        setError((err as Error).message);
      }
      if (!stopped) setTimeout(tick, 400);
    };
    tick();
    return () => {
      stopped = true;
    };
  }, [dir]);

  // Push local edits (debounced), unless a remote write is waiting to be loaded.
  const fp = fingerprint(opts.state);
  useEffect(() => {
    if (!dir || fp === lastFp.current) return;
    const id = setTimeout(async () => {
      const current = await readText(dir, ARCH_FILE);
      if (current !== null && current !== lastText.current && parse(current)) return; // the poller will load it
      const text = JSON.stringify({ ...latest.current.state, updatedBy: "app", updatedAt: new Date().toISOString() }, null, 2);
      await writeText(dir, ARCH_FILE, text);
      lastText.current = text;
      lastFp.current = fp;
    }, 400);
    return () => clearTimeout(id);
  }, [dir, fp]);

  async function writeResult(result: RunResult) {
    if (dir) await writeText(dir, RESULT_FILE, JSON.stringify(result, null, 2));
  }

  return { connected: !!dir, folder: dir?.name ?? null, error, connect, disconnect, writeResult };
}

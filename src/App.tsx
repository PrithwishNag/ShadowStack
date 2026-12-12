import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Background, BackgroundVariant, Controls, MarkerType, MiniMap, Panel, ReactFlow, useReactFlow, type Connection, type EdgeChangeset, type NodeChangeset } from "@xyflow/react";
import {
  connectionLabel,
  NO_CHAOS,
  SERVICE_META,
  CORE_TYPES,
  MORE_GROUPS,
  SERVICE_BLURB,
  connectionKind,
  defaultConfig,
  isCompute,
  validate,
  type Architecture,
  type Chaos,
  type CustomTest,
  type Injection,
  type ServiceNode,
  type ServiceType,
} from "./model";
import { TEMPLATES, templateChaos, type Template } from "./templates";
import { autoLayout } from "./layout";
import { reduce } from "./view";
import { DEFAULT_LIMITS, simulate } from "./sim/engine";
import { DRILLS, type Drill } from "./drills";
import { estimateCost, usd } from "./cost";
import { summarizeRun } from "./report";
import { diagramSvg, replayGif } from "./exporter";
import { SUITE, runSuite, type TestResult } from "./suite";
import { SuitePanel } from "./SuitePanel";
import { TestEditor } from "./TestEditor";
import { Description } from "./Description";
import { Menu, PauseIcon, PlayIcon } from "./Menu";
import { Logo } from "./Logo";
import { customId, runCustomTest } from "./customTests";
import { fingerprint } from "./workspace";
import { useWorkspace, workspaceSupported } from "./useWorkspace";
import type { SimEvent } from "./sim/events";
import { createWorkerRunner } from "./sim/workerRunner";
import { FlowEdgeView, ServiceIcon, ServiceNodeView, type FlowRFEdge, type ServiceRFNode } from "./canvas";
import { Inspector } from "./Inspector";
import { decodeShare, encodeShare, isShared, type Shared } from "./share";
import { useHistory } from "./history";
import { ConfirmDialog, type ConfirmRequest } from "./ConfirmDialog";

const STORAGE_KEY = "shadowstack.state.v1";
const THEME_KEY = "shadowstack.theme";
// Keys from before the rename; read once so existing work isn't lost.
const LEGACY_KEYS: Record<string, string> = { [STORAGE_KEY]: "dryrun.state.v1", [THEME_KEY]: "dryrun.theme" };
const readKey = (k: string) => localStorage.getItem(k) ?? localStorage.getItem(LEGACY_KEYS[k]);
type Theme = "dark" | "light";
const THEME_COLORS: Record<Theme, { grid: string; edge: string; used: string; hot: string; mask: string }> = {
  dark: {
    grid: "#2a3042",
    edge: "#4a4f63",
    used: "#7c8cff",
    hot: "#ffb547",
    mask: "rgba(10,11,16,0.7)",
  },
  light: {
    grid: "#b8bfcd",
    edge: "#a3a9b9",
    used: "#4f5fe8",
    hot: "#e08600",
    mask: "rgba(240,242,246,0.7)",
  },
};
/** Not simulated yet: listed under "More" so people can see what's planned. */
const COMING_SOON = ["Route 53", "CloudFront", "VPC and subnets", "AppSync", "MSK (Kafka)", "OpenSearch", "Glue and Athena"];
const nodeTypes = { service: ServiceNodeView };
const edgeTypes = { flow: FlowEdgeView };
/** Margins when fitting the diagram to the screen (React Flow 13 reads a plain number as pixels). The top leaves room for the Tidy up button. */
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const KEY = IS_MAC
  ? { undo: "⌘Z", redo: "⇧⌘Z", copy: "⌘C", paste: "⌘V", duplicate: "⌘D", del: "⌫" }
  : { undo: "Ctrl+Z", redo: "Ctrl+Y", copy: "Ctrl+C", paste: "Ctrl+V", duplicate: "Ctrl+D", del: "Del" };

const FIT = { padding: { top: "72px", right: "48px", bottom: "48px", left: "48px" } } as const;
const HOT_MS = 260;
const SPEEDS = [0.5, 1, 2, 3, 5, 10, 30, 100];
const TEST_PLAY_MS = 4500; // each test's replay is sped up to fit about this long

/** How long the player takes to replay these events at this speed (same pacing as the player). */
function playbackMs(events: SimEvent[], speed: number) {
  let ms = 0;
  for (let i = 1; i < events.length; i++) if (events[i].t !== events[i - 1].t) ms += Math.min(700, (events[i].t - events[i - 1].t) / speed);
  return ms;
}
const VOLUMES = [1_000, 10_000, 100_000, 1_000_000, 10_000_000];
const NEW_NAME: Record<ServiceType, string> = {
  apigw: "api",
  sqs: "queue",
  sns: "topic",
  lambda: "function",
  s3: "bucket",
  dynamodb: "table",
  eventbridge: "bus",
  alb: "lb",
  ec2: "server",
  ecs: "service",
  stepfunctions: "workflow",
  kinesis: "stream",
  firehose: "delivery",
  ses: "email",
  rds: "db",
  elasticache: "cache",
  secrets: "secrets",
  cloudwatch: "alarm",
  cognito: "users",
};

function fromTemplate(t: Template): Shared {
  return {
    v: 1,
    arch: autoLayout({ ...structuredClone(t.arch), description: t.arch.description ?? t.blurb }),
    injection: { ...t.injection },
    chaos: templateChaos(t),
  };
}

/** Older saves and shared links have no description; templates get theirs back. */
function withTemplateDescription(s: Shared): Shared {
  if (s.arch.description !== undefined) return s;
  const t = TEMPLATES.find((x) => x.arch.name === s.arch.name);
  return t ? { ...s, arch: { ...s.arch, description: t.blurb } } : s;
}

function loadLocal(): Shared {
  try {
    const raw = readKey(STORAGE_KEY);
    if (raw) {
      const d = JSON.parse(raw);
      if (isShared(d)) return withTemplateDescription(d);
    }
  } catch {
    /* ignore */
  }
  return fromTemplate(TEMPLATES[0]);
}

export default function App() {
  const flow = useReactFlow();
  const initial = useMemo(loadLocal, []);
  const [arch, setArch] = useState<Architecture>(initial.arch);
  const [injection, setInjection] = useState<Injection>(initial.injection);
  const [chaos, setChaos] = useState<Chaos>(initial.chaos);
  const [tests, setTests] = useState<CustomTest[]>(initial.tests ?? []);
  /** The custom test being written or edited in the Test tab: "new", a custom test id, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>(() => {
    const t = readKey(THEME_KEY);
    return t === "light" || t === "dark" ? t : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });
  const [moreOpen, setMoreOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);
  const colors = THEME_COLORS[theme];

  const [rfNodes, setRfNodes] = useState<ServiceRFNode[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"run" | "tests" | "drills" | "service">("run");
  const [drill, setDrill] = useState<{ id: string; fixed: boolean } | null>(null);
  const [perDay, setPerDay] = useState(100_000);
  const [pendingRun, setPendingRun] = useState<{
    id: string;
    kind: "run" | "tests";
    only?: string;
  } | null>(null);
  const [suiteResults, setSuiteResults] = useState<Record<string, TestResult>>({});
  const [suiteRunning, setSuiteRunning] = useState<string | null>(null);
  const [suiteFp, setSuiteFp] = useState("");
  /** Results computed but not yet revealed: each one plays on the canvas first. */
  const [suitePlay, setSuitePlay] = useState<{
    queue: TestResult[];
    index: number;
    requestId?: string;
    userSpeed: number;
  } | null>(null);
  const [exporting, setExporting] = useState<number | null>(null);
  const [notice, setNotice] = useState<{
    kind: "error" | "info" | "warn";
    text: string;
    action?: { label: string; run: () => void };
  } | null>(null);
  const tidyFrame = useRef<number | null>(null);

  const [events, setEvents] = useState<SimEvent[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [simulating, setSimulating] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  // Shared links: the architecture lives in the URL fragment.
  useEffect(() => {
    const m = location.hash.match(/^#a=(.+)$/);
    if (!m) return;
    decodeShare(m[1]).then((s) => {
      if (!s)
        return setNotice({
          kind: "error",
          text: "That share link is invalid or damaged.",
        });
      load(withTemplateDescription(s));
      setNotice({
        kind: "warn",
        text: "Loaded from a shared link. Review the Lambda code before running it — it runs sandboxed in your browser with no network access.",
      });
      history.replaceState(null, "", location.pathname + location.search);
    });
  }, []);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ v: 1, arch, injection, chaos, tests } satisfies Shared));
  }, [arch, injection, chaos, tests]);

  const names = useMemo(() => Object.fromEntries(arch.nodes.map((n) => [n.id, n.name])), [arch.nodes]);
  const shown = cursor ?? events.length;
  const view = useMemo(() => reduce(events, shown, names), [events, shown, names]);
  const animating = cursor !== null;
  const problems = useMemo(() => validate(arch), [arch]);
  const dlqIds = useMemo(
    () =>
      new Set(arch.edges.filter((e) => names[e.source] && arch.nodes.find((n) => n.id === e.source)?.type === "sqs" && arch.nodes.find((n) => n.id === e.target)?.type === "sqs").map((e) => e.target)),
    [arch, names],
  );

  // ---- architecture -> React Flow ----------------------------------------------
  useEffect(() => {
    setRfNodes((prev) =>
      arch.nodes.map((n) => {
        const p = prev.find((x) => x.id === n.id);
        const nv = view.nodes[n.id];
        return {
          ...(p ?? {}),
          id: n.id,
          type: "service",
          position: p?.dragging ? p.position : (n.position ?? { x: 0, y: 0 }),
          selected: n.id === selectedId,
          data: {
            node: n,
            view: nv,
            active: animating && !!nv && view.t - nv.lastActiveT <= HOT_MS,
            isDlq: dlqIds.has(n.id),
            injectTarget: injection.nodeId === n.id,
          },
        } as ServiceRFNode;
      }),
    );
  }, [arch, view, selectedId, animating, dlqIds, injection.nodeId]);

  const rfEdges: FlowRFEdge[] = useMemo(() => {
    const byId = new Map(arch.nodes.map((n) => [n.id, n]));
    return arch.edges.map((e) => {
      const s = byId.get(e.source);
      const t = byId.get(e.target);
      const kind = s && t ? connectionKind(s.type, t.type) : undefined;
      const ev = view.edges[e.id];
      const hot = animating && !!ev && view.t - ev.lastT <= HOT_MS;
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        type: "flow",
        selected: e.id === selectedEdgeId,
        data: {
          label: kind && s && t ? connectionLabel(s.type, t.type) : "invalid",
          count: ev?.count ?? 0,
          hot,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 18,
          height: 18,
          color: hot ? colors.hot : ev ? colors.used : colors.edge,
        },
      };
    });
  }, [arch, view, animating, colors, selectedEdgeId]);

  const onNodesChange = useCallback((changes: NodeChangeset<ServiceRFNode>) => {
    setRfNodes((ns) => changes.applyTo(ns));
    for (const c of changes) {
      if (c.type === "position" && c.position && !c.dragging) {
        const pos = c.position;
        setArch((a) => ({
          ...a,
          nodes: a.nodes.map((n) => (n.id === c.id ? { ...n, position: pos } : n)),
        }));
      }
      if (c.type === "select") {
        if (c.selected) {
          setSelectedId(c.id);
          setTab("service");
        } else setSelectedId((s) => (s === c.id ? null : s));
      }
      if (c.type === "remove") removeNode(c.id);
    }
  }, []);

  const onEdgesChange = useCallback((changes: EdgeChangeset<FlowRFEdge>) => {
    for (const c of changes) {
      if (c.type === "remove") setArch((a) => ({ ...a, edges: a.edges.filter((e) => e.id !== c.id) }));
      if (c.type === "select") setSelectedEdgeId((cur) => (c.selected ? c.id : cur === c.id ? null : cur));
    }
  }, []);

  const onConnect = useCallback((c: Connection) => {
    setArch((a) => {
      const s = a.nodes.find((n) => n.id === c.source);
      const t = a.nodes.find((n) => n.id === c.target);
      if (!s || !t || s.id === t.id) return a;
      if (!connectionKind(s.type, t.type)) {
        setNotice({
          kind: "error",
          text: `${SERVICE_META[s.type].label} can't send to ${SERVICE_META[t.type].label}.`,
        });
        return a;
      }
      if (a.edges.some((e) => e.source === s.id && e.target === t.id)) return a;
      return {
        ...a,
        edges: [...a.edges, { id: `${s.id}->${t.id}`, source: s.id, target: t.id }],
      };
    });
  }, []);

  function removeNode(id: string) {
    setArch((a) => ({
      ...a,
      nodes: a.nodes.filter((n) => n.id !== id),
      edges: a.edges.filter((e) => e.source !== id && e.target !== id),
    }));
    setSelectedId((s) => (s === id ? null : s));
  }

  // ---- "are you sure?" before deleting services ------------------------------------
  const [confirmReq, setConfirmReq] = useState<(ConfirmRequest & { resolve: (ok: boolean) => void }) | null>(null);
  const archRef = useRef(arch);
  archRef.current = arch;
  const askDelete = useCallback((ids: string[]): Promise<boolean> => {
    const a = archRef.current;
    const ns = a.nodes.filter((n) => ids.includes(n.id));
    if (!ns.length) return Promise.resolve(true);
    const links = a.edges.filter((e) => ids.includes(e.source) || ids.includes(e.target)).length;
    const one = ns.length === 1;
    const what = one ? `${SERVICE_META[ns[0].type].label} "${ns[0].name}"` : `${ns.length} services`;
    const code = ns.some((n) => isCompute(n.type)) ? " and handler code" : "";
    const linkText = links ? ` ${links === 1 ? "1 connection is" : `${links} connections are`} removed too.` : "";
    return new Promise((resolve) =>
      setConfirmReq((cur) => {
        if (cur) {
          resolve(false); // one question at a time
          return cur;
        }
        return { title: `Delete ${what}?`, body: `${one ? "Its" : "Their"} settings${code} go with ${one ? "it" : "them"}.${linkText} You can undo this with ${KEY.undo}.`, confirmLabel: "Delete", resolve };
      }),
    );
  }, []);
  const closeConfirm = useCallback(
    (ok: boolean) => {
      confirmReq?.resolve(ok);
      setConfirmReq(null);
    },
    [confirmReq],
  );
  // Delete key and the connection × both come through here; connections are undoable, so only services ask.
  const onBeforeDelete = useCallback(async ({ nodes }: { nodes: ServiceRFNode[]; edges: FlowRFEdge[] }) => (nodes.length ? askDelete(nodes.map((n) => n.id)) : true), [askDelete]);
  function deleteService(id: string) {
    void askDelete([id]).then((ok) => ok && removeNode(id));
  }

  // ---- copy, paste, duplicate ---------------------------------------------------------
  const clipboard = useRef<{ node: ServiceNode; pastes: number } | null>(null);
  function copySelected() {
    const n = arch.nodes.find((x) => x.id === selectedId);
    if (!n) return false;
    clipboard.current = { node: structuredClone(n), pastes: 0 };
    setNotice({ kind: "info", text: `Copied "${n.name}". Paste it with ${KEY.paste}.` });
    return true;
  }
  /** Adds a copy of `src` next to it, with a new id and a unique name; settings and code come along, connections don't. */
  function placeCopy(src: ServiceNode, step: number) {
    const id = `${src.type}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    setArch((a) => {
      const base = src.name.replace(/-copy(-\d+)?$/, "");
      let name = `${base}-copy`;
      for (let k = 2; a.nodes.some((n) => n.name === name); k++) name = `${base}-copy-${k}`;
      const p = src.position ?? { x: 0, y: 0 };
      const node: ServiceNode = { ...structuredClone(src), id, name, position: { x: p.x + 56 * step, y: p.y + 56 * step } };
      return { ...a, nodes: [...a.nodes, node] };
    });
    setSelectedId(id);
    setTab("service");
  }
  function pasteCopied() {
    const c = clipboard.current;
    if (!c) return false;
    c.pastes += 1;
    placeCopy(c.node, c.pastes);
    return true;
  }
  function duplicateSelected() {
    const n = arch.nodes.find((x) => x.id === selectedId);
    if (!n) return false;
    placeCopy(n, 1);
    return true;
  }

  function addNode(type: ServiceType) {
    const center = flow.screenToFlowPosition({
      x: window.innerWidth / 2 - 220,
      y: window.innerHeight / 2 - 60,
    });
    setArch((a) => {
      let k = 1;
      while (a.nodes.some((n) => n.name === `${NEW_NAME[type]}-${k}`)) k++;
      const n: ServiceNode = {
        id: `${type}-${Date.now().toString(36)}`,
        type,
        name: `${NEW_NAME[type]}-${k}`,
        config: defaultConfig(type),
        position: center,
      };
      setSelectedId(n.id);
      setTab("service");
      return { ...a, nodes: [...a.nodes, n] };
    });
  }

  function morePos(): React.CSSProperties {
    const r = moreBtn.current?.getBoundingClientRect();
    if (!r) return {};
    return {
      left: r.right + 8,
      bottom: Math.max(8, window.innerHeight - r.bottom),
    };
  }

  function newDiagram() {
    if (arch.nodes.length && !confirm("Start a new, empty diagram? The current one is replaced (export it first to keep a copy).")) return;
    load(
      {
        v: 1,
        arch: { name: "Untitled architecture", nodes: [], edges: [] },
        injection: {
          nodeId: "",
          payload: '{ "id": "{{i}}" }',
          count: 3,
          intervalMs: 300,
        },
        chaos: { ...NO_CHAOS },
        tests: [],
      },
    );
  }

  function load(s: Shared) {
    stopPlayback();
    setEditing(null);
    setEvents([]);
    setArch(s.arch.nodes.every((n) => n.position) ? s.arch : autoLayout(s.arch));
    setInjection(s.injection);
    setChaos({ ...NO_CHAOS, ...s.chaos });
    setTests(s.tests ?? []);
    setDrill(null);
    setSuiteResults({});
    setSuiteFp("");
    setSelectedId(null);
    setTab("run");
    // Nothing to fit on an empty diagram: reset to 100% so new services appear at normal size.
    setTimeout(() => (s.arch.nodes.length ? flow.fitView({ ...FIT, duration: 400 }) : flow.setViewport({ x: 0, y: 0, zoom: 1 }, { duration: 300 })), 60);
  }

  // ---- running --------------------------------------------------------------------
  function stopPlayback() {
    setPlaying(false);
    setCursor(null);
  }

  /** requestId is set when the AI (via the MCP server) asked for the run. */
  async function onRun(requestId?: string) {
    const fail = (text: string) => {
      setNotice({ kind: "error", text });
      if (requestId)
        void ws.writeResult({
          id: requestId,
          at: new Date().toISOString(),
          error: text,
        });
    };
    if (!arch.nodes.some((n) => n.id === injection.nodeId)) return fail("Pick where the test input goes.");
    if (problems.length) return fail(problems.join(" "));
    setSimulating(true);
    setNotice(requestId ? { kind: "info", text: "The AI started a run." } : null);
    try {
      const evs = await simulate(arch, [injection], chaos, createWorkerRunner(), { ...DEFAULT_LIMITS, ...drillDef?.limits });
      setEvents(evs);
      setCursor(0);
      setPlaying(true);
      setSelectedId(null);
      setTab("run");
      if (requestId) {
        const report = summarizeRun(arch, evs);
        if (drillDef)
          report.drill = {
            title: drillDef.title,
            ...drillDef.check(evs, arch),
          };
        await ws.writeResult({
          id: requestId,
          at: new Date().toISOString(),
          report,
        });
      }
    } catch (err) {
      fail(`Simulation failed: ${(err as Error).message}`);
    } finally {
      setSimulating(false);
    }
  }

  // ---- Tidy up: re-lay out the diagram, gliding each service to its new place ---------
  const moveTo = (targets: Map<string, { x: number; y: number }>, then?: () => void) => {
    if (tidyFrame.current !== null) cancelAnimationFrame(tidyFrame.current);
    const from = new Map(arch.nodes.map((n) => [n.id, n.position ?? { x: 0, y: 0 }]));
    const start = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - start) / 450);
      const e = 1 - (1 - k) ** 3;
      setArch((a) => ({
        ...a,
        nodes: a.nodes.map((n) => {
          const p0 = from.get(n.id);
          const p1 = targets.get(n.id);
          return p0 && p1 ? { ...n, position: { x: p0.x + (p1.x - p0.x) * e, y: p0.y + (p1.y - p0.y) * e } } : n;
        }),
      }));
      if (k < 1) tidyFrame.current = requestAnimationFrame(step);
      else {
        tidyFrame.current = null;
        then?.();
      }
    };
    tidyFrame.current = requestAnimationFrame(step);
  };

  function tidyUp() {
    if (!arch.nodes.length) return;
    const before = new Map(arch.nodes.map((n) => [n.id, n.position ?? { x: 0, y: 0 }]));
    const after = new Map(autoLayout(arch).nodes.map((n) => [n.id, n.position!]));
    const fit = () => setTimeout(() => flow.fitView({ ...FIT, duration: 400 }), 60);
    const moved = [...after].some(([id, p]) => Math.abs(p.x - before.get(id)!.x) > 1 || Math.abs(p.y - before.get(id)!.y) > 1);
    if (!moved) {
      fit();
      setNotice({ kind: "info", text: "The diagram is already tidy." });
      return;
    }
    moveTo(after, fit);
    setNotice({ kind: "info", text: "Tidied up the diagram.", action: { label: "Undo", run: () => moveTo(before, fit) } });
  }

  // ---- undo / redo ------------------------------------------------------------------
  const snapshot = useMemo(() => ({ arch, injection, chaos, tests, drill }), [arch, injection, chaos, tests, drill]);
  function applySnapshot(s: typeof snapshot) {
    const shape = (a: Architecture) => a.nodes.map((n) => n.id).sort().join() + "|" + a.edges.map((e) => e.id).sort().join();
    if (shape(s.arch) !== shape(archRef.current)) {
      // Services or connections changed: the last run no longer matches the diagram.
      stopPlayback();
      setEvents([]);
      setSuiteResults({});
      setSuiteFp("");
    }
    setArch(s.arch);
    setInjection(s.injection);
    setChaos(s.chaos);
    setTests(s.tests);
    setDrill(s.drill);
    const ids = new Set(s.arch.nodes.map((n) => n.id));
    if (selectedId && !ids.has(selectedId)) {
      setSelectedId(null);
      setTab((t) => (t === "service" ? "run" : t));
    }
  }
  const undoStack = useHistory(snapshot, applySnapshot);
  const shortcuts = useRef({ undo: undoStack.undo, redo: undoStack.redo, copySelected, pasteCopied, duplicateSelected, deleteService, selectedId });
  shortcuts.current = { undo: undoStack.undo, redo: undoStack.redo, copySelected, pasteCopied, duplicateSelected, deleteService, selectedId };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select, [contenteditable='true'], .dr-modal-backdrop")) return; // text fields keep their own undo, copy and paste
      const k = e.key.toLowerCase();
      const sc = shortcuts.current;
      let done = false;
      if (k === "z") done = e.shiftKey ? sc.redo() : sc.undo() || true;
      else if (k === "y" && !e.shiftKey) done = sc.redo() || true;
      else if (k === "c" && !e.shiftKey) {
        if (window.getSelection()?.toString()) return; // copying text from a log or panel
        done = sc.copySelected();
      } else if (k === "v" && !e.shiftKey) done = sc.pasteCopied();
      else if (k === "d" && !e.shiftKey) done = sc.duplicateSelected() || true; // never the browser's bookmark dialog
      if (done) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---- AI folder (MCP server) -------------------------------------------------------
  const shared = useMemo<Shared>(() => ({ v: 1, arch, injection, chaos, tests }), [arch, injection, chaos, tests]);
  const ws = useWorkspace({
    state: shared,
    onRemote: (s) => {
      stopPlayback();
      setEvents([]);
      setArch((prev) => {
        const pos = new Map(prev.nodes.map((n) => [n.id, n.position]));
        const nodes = s.arch.nodes.map((n) => ({
          ...n,
          position: n.position ?? pos.get(n.id),
        }));
        const next = { ...s.arch, nodes };
        return nodes.every((n) => n.position) ? next : autoLayout(next);
      });
      setInjection(s.injection);
      setChaos({ ...NO_CHAOS, ...s.chaos });
      setTests(s.tests ?? []);
      const d = DRILLS.find((x) => x.arch.name === s.arch.name);
      setDrill((cur) => (d ? (cur?.id === d.id ? cur : { id: d.id, fixed: false }) : null));
      setNotice({ kind: "info", text: "The AI updated the architecture." });
      setTimeout(() => flow.fitView({ ...FIT, duration: 400 }), 80);
    },
    onRunRequest: (id, kind, only) => setPendingRun({ id, kind, only }),
  });

  // Run after the render that applied any remote edits, so the run uses them.
  useEffect(() => {
    if (!pendingRun || simulating || suiteRunning) return;
    const req = pendingRun;
    setPendingRun(null);
    if (req.kind === "tests") void runTests(req.only, req.id);
    else void onRun(req.id);
  }, [pendingRun, simulating, suiteRunning]);

  // ---- resilience suite -----------------------------------------------------------
  async function runTests(only?: string, requestId?: string) {
    const answer = (r: Parameters<typeof ws.writeResult>[0]) => requestId && ws.writeResult(r);
    if (problems.length || !arch.nodes.some((n) => n.id === injection.nodeId)) {
      const text = problems.length ? problems.join(" ") : "Pick where the test input goes.";
      setNotice({ kind: "error", text });
      return answer({
        id: requestId!,
        at: new Date().toISOString(),
        error: text,
      });
    }
    // `only` may be a built-in id, a custom test id, or custom:<id>.
    const onlyCustom = only ? tests.find((t) => t.id === only || customId(t) === only) : undefined;
    const onlyId = onlyCustom ? customId(onlyCustom) : only;
    if (only && !onlyCustom && !SUITE.some((t) => t.id === only)) {
      const text = `Unknown test "${only}".`;
      setNotice({ kind: "error", text });
      return answer({
        id: requestId!,
        at: new Date().toISOString(),
        error: text,
      });
    }
    setSuiteRunning(onlyId ?? "all");
    setTab("tests");
    setSelectedId(null);
    if (requestId) setNotice({ kind: "info", text: "The AI started the tests." });
    if (onlyId) setSuiteResults(({ [onlyId]: _drop, ...rest }) => rest);
    else setSuiteResults({});
    try {
      const custom: TestResult[] = [];
      for (const t of onlyCustom ? [onlyCustom] : only ? [] : tests) custom.push(await runCustomTest(arch, injection, chaos.seed, t, createWorkerRunner));
      const builtIn = onlyCustom
        ? []
        : await runSuite(arch, injection, chaos.seed, createWorkerRunner, {
            only,
          });
      const results = [...custom, ...builtIn];
      setSuiteFp(
        fingerprint({
          arch,
          injection,
          tests,
          chaos: {
            ...chaos,
            duplicatePct: 0,
            errorPct: 0,
            timeoutPct: 0,
            concurrencyCap: 0,
          },
        }),
      );
      // The runs are already computed; now play each one so the user sees it happen.
      setSuitePlay({ queue: results, index: 0, requestId, userSpeed: speed });
      playTest(results[0]);
    } catch (err) {
      setNotice({
        kind: "error",
        text: `Test failed to run: ${(err as Error).message}`,
      });
      await answer({
        id: requestId!,
        at: new Date().toISOString(),
        error: (err as Error).message,
      });
      setSuiteRunning(null);
    }
  }

  function playTest(r: TestResult) {
    let s = 1;
    for (const c of SPEEDS.filter((x) => x >= 1)) {
      s = c;
      if (playbackMs(r.events, c) <= TEST_PLAY_MS) break;
    }
    setSpeed(s);
    setEvents(r.events);
    setCursor(0);
    setPlaying(true);
  }

  async function finishSuite(queue: TestResult[], requestId: string | undefined, userSpeed: number) {
    setSuiteResults((prev) => ({
      ...prev,
      ...Object.fromEntries(queue.map((r) => [r.id, r])),
    }));
    setSuitePlay(null);
    setSuiteRunning(null);
    setSpeed(userSpeed);
    if (requestId) {
      const ok = queue.filter((r) => r.status !== "fail").length;
      await ws.writeResult({
        id: requestId,
        at: new Date().toISOString(),
        tests: {
          score: `${ok}/${queue.length} survived (${queue.filter((r) => r.status === "warn").length} with warnings)`,
          results: queue.map((r) => ({
            test: testTitle(r.id),
            status: r.status,
            headline: r.headline,
            findings: r.findings,
            hints: r.hints,
          })),
        },
      });
    }
  }

  // When a test's replay ends, reveal its result and start the next one.
  useEffect(() => {
    if (!suitePlay || playing || cursor !== null) return;
    const current = suitePlay.queue[suitePlay.index];
    if (events !== current.events) return;
    setSuiteResults((prev) => ({ ...prev, [current.id]: current }));
    const next = suitePlay.index + 1;
    if (next >= suitePlay.queue.length) {
      void finishSuite(suitePlay.queue, suitePlay.requestId, suitePlay.userSpeed);
      return;
    }
    const id = setTimeout(() => {
      setSuitePlay({ ...suitePlay, index: next });
      playTest(suitePlay.queue[next]);
    }, 600);
    return () => clearTimeout(id);
  }, [suitePlay, playing, cursor, events]);

  function skipSuite() {
    if (!suitePlay) return;
    stopPlayback();
    void finishSuite(suitePlay.queue, suitePlay.requestId, suitePlay.userSpeed);
  }
  const allTests = [
    ...tests.map((t) => ({
      id: customId(t),
      title: t.title,
      what: t.description ?? "Custom test",
      custom: t,
    })),
    ...SUITE.map((t) => ({
      ...t,
      custom: undefined as CustomTest | undefined,
    })),
  ];
  function testTitle(id: string) {
    return allTests.find((t) => t.id === id)?.title ?? id;
  }
  const playingTest = suitePlay ? suitePlay.queue[suitePlay.index] : null;
  const playingMeta = playingTest ? allTests.find((t) => t.id === playingTest.id) : null;

  function watchTest(r: TestResult) {
    stopPlayback();
    setEvents(r.events);
    setCursor(0);
    setPlaying(true);
    setSelectedId(null);
    setTab("run");
    setNotice({
      kind: "info",
      text: `Replaying the "${testTitle(r.id)}" test. The diagram itself is unchanged.`,
    });
  }
  const suiteStale =
    suiteFp !== "" &&
    suiteFp !==
      fingerprint({
        arch,
        injection,
        tests,
        chaos: {
          ...chaos,
          duplicatePct: 0,
          errorPct: 0,
          timeoutPct: 0,
          concurrencyCap: 0,
        },
      });

  // Playback: show events at (compressed) virtual-time pace. Long waits such as a
  // 30 s visibility timeout are squeezed so retries stay watchable.
  useEffect(() => {
    if (!playing) return;
    const i = cursor ?? 0;
    if (i >= events.length) {
      setPlaying(false);
      setCursor(null);
      return;
    }
    let j = i + 1;
    while (j < events.length && events[j].t === events[i].t) j++;
    const gap = events[i].t - (i > 0 ? events[i - 1].t : 0);
    const id = setTimeout(() => setCursor(j), Math.min(700, gap / speed));
    return () => clearTimeout(id);
  }, [playing, cursor, events, speed]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [view.log.length]);

  // ---- share / files ---------------------------------------------------------------
  async function share() {
    const frag = await encodeShare({ v: 1, arch, injection, chaos, tests });
    const url = `${location.origin}${location.pathname}#a=${frag}`;
    try {
      await navigator.clipboard.writeText(url);
      setNotice({
        kind: "info",
        text: `Share link copied (${url.length} characters). Everything is in the link; nothing is uploaded.`,
      });
    } catch {
      setNotice({ kind: "info", text: url });
    }
  }

  const baseName =
    arch.name
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "architecture";
  function download(blob: Blob, filename: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** The current run, or a fresh one if nothing has run yet. */
  async function runEvents(): Promise<SimEvent[]> {
    if (events.length) return events;
    return simulate(arch, [injection], chaos, createWorkerRunner(), {
      ...DEFAULT_LIMITS,
      ...drillDef?.limits,
    });
  }

  async function exportAs(kind: string) {
    try {
      if (kind === "json") {
        download(new Blob([JSON.stringify({ v: 1, arch, injection, chaos, tests } satisfies Shared, null, 2)], { type: "application/json" }), `${baseName}.shadowstack.json`);
      } else if (kind === "svg") {
        download(new Blob([diagramSvg(arch, events, theme)], { type: "image/svg+xml" }), `${baseName}.svg`);
      } else if (kind === "gif") {
        if (problems.length || !arch.nodes.some((n) => n.id === injection.nodeId))
          return setNotice({
            kind: "error",
            text: "Fix the problems and set a test input before exporting a replay.",
          });
        setExporting(0);
        const evs = await runEvents();
        const gif = await replayGif(arch, evs, {
          theme,
          onProgress: (f) => setExporting(f),
        });
        download(gif, `${baseName}-replay.gif`);
        setNotice({
          kind: "info",
          text: `Saved ${baseName}-replay.gif (${(gif.size / 1024 / 1024).toFixed(1)} MB). Drop it into a doc, wiki page, README or post.`,
        });
      }
    } catch (err) {
      setNotice({
        kind: "error",
        text: `Export failed: ${(err as Error).message}`,
      });
    } finally {
      setExporting(null);
    }
  }

  function importFile(file: File) {
    file.text().then((txt) => {
      try {
        const d = JSON.parse(txt);
        if (!isShared(d)) throw new Error("not a ShadowStack file");
        load(withTemplateDescription(d));
      } catch (err) {
        setNotice({
          kind: "error",
          text: `Couldn't import: ${(err as Error).message}`,
        });
      }
    });
  }

  function startDrill(d: Drill) {
    // Only ask when the canvas holds the user's own work (not a template or another drill).
    const own = arch.nodes.length > 0 && !DRILLS.some((x) => x.arch.name === arch.name) && !TEMPLATES.some((t) => t.arch.name === arch.name);
    if (own && !confirm(`Start the drill "${d.title}"? It replaces your current diagram (export it first to keep a copy).`)) return;
    load(
      {
        v: 1,
        arch: autoLayout(structuredClone(d.arch)),
        injection: { ...d.injection },
        chaos: { ...NO_CHAOS, ...d.chaos },
      },
    );
    setDrill({ id: d.id, fixed: false });
  }

  function applyFix() {
    if (!drillDef) return;
    stopPlayback();
    setEvents([]);
    setArch((a) => autoLayout(drillDef.fix.apply(structuredClone(a))));
    setDrill({ id: drillDef.id, fixed: true });
    setTimeout(() => flow.fitView({ ...FIT, duration: 400 }), 60);
  }

  const drillDef = DRILLS.find((d) => d.id === drill?.id);
  const done = view.finished && cursor === null && events.length > 0;
  const verdict = useMemo(() => (drillDef && done ? drillDef.check(events, arch) : null), [drillDef, done, events, arch]);
  const cost = useMemo(() => (done ? estimateCost(arch, events) : null), [done, events, arch]);

  const selected = arch.nodes.find((n) => n.id === selectedId);
  const activeTab = selected ? tab : tab === "service" ? "run" : tab;
  const injectables = arch.nodes.filter((n) => SERVICE_META[n.type].injectable);
  const target = arch.nodes.find((n) => n.id === injection.nodeId);

  return (
    <div className="dr-app">
      <header className="dr-top">
        <div className="dr-top-left">
          <div className="dr-brand">
            <Logo size={30} />
            <span className="dr-brand-text">
              <span className="dr-brand-name">
                <span className="dr-brand-light">Shadow</span>Stack
              </span>
              <span className="dr-sub">Live AWS Architecture</span>
            </span>
          </div>
          <div className="dr-divider" />
          <label className="dr-title" title="Rename this architecture">
            <input
              className="dr-arch-name"
              value={arch.name}
              placeholder="Untitled architecture"
              aria-label="Architecture name"
              size={Math.max(8, Math.min(48, (arch.name || "Untitled architecture").length + 1))}
              onChange={(e) => setArch((a) => ({ ...a, name: e.target.value }))}
            />
            <svg className="dr-title-pencil" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M11.3 2.3a1.6 1.6 0 0 1 2.3 2.3l-8 8-3.1.8.8-3.1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
          </label>
        </div>
        <nav className="dr-menubar">
          <Menu
            label="File"
            items={[
              { label: "New diagram", onClick: newDiagram },
              {
                label: "Import file…",
                onClick: () => fileInput.current?.click(),
              },
              "separator",
              { heading: "Export" },
              {
                label: exporting !== null ? `Exporting GIF… ${Math.round(exporting * 100)}%` : "Replay as animated GIF",
                onClick: () => void exportAs("gif"),
                disabled: exporting !== null,
              },
              { label: "Diagram as SVG", onClick: () => void exportAs("svg") },
              {
                label: "Architecture file (.shadowstack.json)",
                onClick: () => void exportAs("json"),
              },
              "separator",
              { label: "Copy share link", onClick: share },
              "separator",
              ws.connected
                ? {
                    label: `Disconnect AI folder (${ws.folder})`,
                    onClick: ws.disconnect,
                  }
                : {
                    label: "Connect AI folder…",
                    onClick: ws.connect,
                    disabled: !workspaceSupported(),
                    hint: workspaceSupported()
                      ? "Let an AI assistant edit and run this diagram through the ShadowStack MCP server. Pick its workspace folder (~/ShadowStack by default)."
                      : "Needs Chrome or Edge (File System Access API).",
                  },
            ]}
          />
          <Menu
            label="Edit"
            items={[
              { label: "Undo", shortcut: KEY.undo, disabled: !undoStack.canUndo, onClick: undoStack.undo },
              { label: "Redo", shortcut: KEY.redo, disabled: !undoStack.canRedo, onClick: undoStack.redo },
              "separator",
              { label: "Copy service", shortcut: KEY.copy, disabled: !selected, onClick: copySelected },
              { label: "Paste service", shortcut: KEY.paste, disabled: !clipboard.current, onClick: pasteCopied },
              { label: "Duplicate service", shortcut: KEY.duplicate, disabled: !selected, onClick: duplicateSelected },
              "separator",
              { label: "Delete service…", shortcut: KEY.del, disabled: !selected, onClick: () => selected && deleteService(selected.id) },
            ]}
          />
          <Menu
            label="Templates"
            items={[
              { label: "Blank diagram", onClick: newDiagram },
              "separator" as const,
              ...TEMPLATES.map((t) => ({
                label: t.title,
                onClick: () => load(fromTemplate(t)),
              })),
            ]}
          />
          <Menu
            label="View"
            items={[
              {
                label: "Dark theme",
                checked: theme === "dark",
                onClick: () => setTheme("dark"),
              },
              {
                label: "Light theme",
                checked: theme === "light",
                onClick: () => setTheme("light"),
              },
              "separator",
              {
                label: "Tidy up diagram",
                hint: "Re-arranges services left to right, aligned to the grid",
                onClick: tidyUp,
              },
              {
                label: "Fit to screen",
                onClick: () => flow.fitView({ ...FIT, duration: 400 }),
              },
            ]}
          />
        </nav>
        <input ref={fileInput} type="file" accept=".json" hidden onChange={(e) => (e.target.files?.[0] && importFile(e.target.files[0]), (e.target.value = ""))} />
        <div className="dr-top-right">
          {ws.connected ? (
            <span className="dr-ai-status" title={`Connected to ${ws.folder}. Disconnect from the File menu.`}>
              <span className="dr-dot" /> AI connected
            </span>
          ) : null}
        </div>
      </header>

      {notice ? (
        <div className={`dr-notice ${notice.kind}`} role="status">
          <span className="dr-notice-text">{notice.text}</span>
          {notice.action ? (
            <button
              className="dr-notice-action"
              onClick={(e) => {
                e.stopPropagation();
                notice.action!.run();
                setNotice(null);
              }}
            >
              {notice.action.label}
            </button>
          ) : null}
          <button className="dr-notice-close" title="Close" aria-label="Close message" onClick={() => setNotice(null)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
      ) : null}

      <main className="dr-main">
        <aside className="dr-palette">
          {CORE_TYPES.map((t) => (
            <button key={t} title={`Add ${SERVICE_META[t].label}`} onClick={() => addNode(t)}>
              <ServiceIcon type={t} size={26} />
              <span>{SERVICE_META[t].label.replace(" Queue", "").replace(" Topic", "").replace(" Bucket", "")}</span>
            </button>
          ))}
          <hr />
          <button ref={moreBtn} className={moreOpen ? "on" : ""} title="More services" onClick={() => setMoreOpen((o) => !o)}>
            <span className="dr-pal-more">•••</span>
            <span>More</span>
          </button>
          {moreOpen ? (
            <div className="dr-more" style={morePos()} onMouseLeave={() => setMoreOpen(false)}>
              <div className="dr-more-groups">
                {MORE_GROUPS.map((g) => (
                  <div key={g.title} className="dr-more-group">
                    <div className="dr-menu-heading">{g.title}</div>
                    {g.types.map((t) => (
                      <button
                        key={t}
                        className="dr-more-item"
                        onClick={() => {
                          addNode(t);
                          setMoreOpen(false);
                        }}
                      >
                        <ServiceIcon type={t} size={22} />
                        <span className="dr-grow">
                          <b>{SERVICE_META[t].label}</b>
                          <span className="dr-muted">{SERVICE_BLURB[t]}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
              <div className="dr-menu-heading">Not simulated yet</div>
              <div className="dr-more-soon">{COMING_SOON.join(" · ")}</div>
            </div>
          ) : null}
        </aside>

        <section className="dr-canvas">
          {playingMeta && suitePlay ? (
            <div className="dr-test-banner">
              <span className="dr-spin" />
              <div className="dr-grow-wrap">
                <b>
                  Test {suitePlay.index + 1} of {suitePlay.queue.length}: {playingMeta.title}
                </b>
                <div>{playingMeta.what}</div>
              </div>
              <button className="ghost" onClick={skipSuite}>
                Skip to results
              </button>
            </div>
          ) : null}
          <ReactFlow
            nodes={rfNodes}
            edges={rfEdges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onPaneClick={() => {
              setSelectedId(null);
              setTab("run");
            }}
            fitView
            fitViewOptions={FIT}
            minZoom={0.2}
            forceColorMode={theme}
            proOptions={{ hideAttribution: true }}
            deleteKeyCode={["Backspace", "Delete"]}
            onBeforeDelete={onBeforeDelete}
          >
            <Background variant={BackgroundVariant.Cross} gap={28} size={7} color={colors.grid} />
            <Controls showInteractive={false} />
            {arch.nodes.length > 1 ? (
              <Panel position="top-right">
                <button className="dr-tidy" onClick={tidyUp} title="Re-arrange services left to right, aligned to the grid">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="6" height="5" rx="1.2" />
                    <rect x="15" y="4" width="6" height="5" rx="1.2" />
                    <rect x="15" y="15" width="6" height="5" rx="1.2" />
                    <path d="M9 6.5h6" />
                    <path d="M12 6.5v11h3" />
                    <path d="M3 13.5h4M3 17.5h6" />
                  </svg>
                  Tidy up
                </button>
              </Panel>
            ) : null}
            <MiniMap pannable zoomable nodeColor={(n) => SERVICE_META[(n.data as { node: ServiceNode }).node.type].color} maskColor={colors.mask} />
          </ReactFlow>
          {!arch.nodes.length ? (
            <div className="dr-empty">
              <h2>Draw an architecture, then send data through it</h2>
              <p>Add services from the left, drag between the dots to connect them, or pick a template.</p>
            </div>
          ) : null}
        </section>

        <aside className="dr-side">
          <div className="dr-tabs">
            <button className={activeTab === "run" ? "on" : ""} onClick={() => setTab("run")}>
              <TabIcon name="run" />
              Run
            </button>
            <button className={activeTab === "tests" ? "on" : ""} onClick={() => setTab("tests")}>
              <TabIcon name="tests" />
              Test
            </button>
            <button className={activeTab === "drills" ? "on" : ""} onClick={() => setTab("drills")}>
              <TabIcon name="drills" />
              Drills
            </button>
            {selected ? (
              <div className={`dr-tab-service ${activeTab === "service" ? "on" : ""}`} onClick={() => setTab("service")} title={`${SERVICE_META[selected.type].label}: ${selected.name}`}>
                <ServiceIcon type={selected.type} size={18} />
                <span className="dr-tab-name">{selected.name}</span>
                <button
                  className="dr-tab-close"
                  aria-label="Close"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedId(null);
                    if (tab === "service") setTab("run");
                  }}
                >
                  ×
                </button>
              </div>
            ) : null}
          </div>

          {activeTab === "service" && selected ? (
            <Inspector
              node={selected}
              view={view.nodes[selected.id]}
              isInput={injection.nodeId === selected.id}
              onUseAsInput={() => setInjection((i) => ({ ...i, nodeId: selected.id }))}
              onChange={(n) =>
                setArch((a) => ({
                  ...a,
                  nodes: a.nodes.map((x) => (x.id === n.id ? n : x)),
                }))
              }
              onDelete={() => deleteService(selected.id)}
              targets={arch.edges
                .filter((e) => e.source === selected.id)
                .map((e) => arch.nodes.find((n) => n.id === e.target)!)
                .filter(Boolean)}
              sources={arch.edges
                .filter((e) => e.target === selected.id)
                .map((e) => arch.nodes.find((n) => n.id === e.source)!)
                .filter(Boolean)}
            />
          ) : activeTab === "tests" && editing ? (
            <div className="dr-panel">
              <TestEditor
                key={editing}
                arch={arch}
                initial={editing === "new" ? undefined : tests.find((t) => customId(t) === editing)}
                existingIds={tests.map((t) => t.id)}
                onCancel={() => setEditing(null)}
                onSave={(t) => {
                  setTests((ts) => (ts.some((x) => x.id === t.id) ? ts.map((x) => (x.id === t.id ? t : x)) : [t, ...ts]));
                  setSuiteResults(({ [customId(t)]: _drop, ...rest }) => rest);
                  setEditing(null);
                  setNotice({ kind: "info", text: `Saved "${t.title}". Click Run this one to try it.` });
                }}
              />
            </div>
          ) : activeTab === "drills" ? (
            <div className="dr-panel">
              <p className="dr-hint dr-drills-intro">
                Each drill is a small architecture with a classic production bug. Start one, run it and watch it break, read why, then apply the fix and run it again. Starting a drill replaces the diagram on the canvas.
              </p>
              {DRILLS.map((d) => (
                <div key={d.id} className={`dr-drill-card ${drill?.id === d.id ? "on" : ""}`}>
                  <div className="dr-grow-wrap">
                    <b>{d.title}</b>
                    <div className="dr-muted">{d.symptom}</div>
                    {drill?.id === d.id ? <div className="dr-drill-loaded">{drill.fixed ? "Fix applied." : "Loaded."} Follow it in the Run tab.</div> : null}
                  </div>
                  <button className="ghost" onClick={() => startDrill(d)}>
                    {drill?.id === d.id ? "Restart" : "Start"}
                  </button>
                </div>
              ))}
            </div>
          ) : activeTab === "tests" ? (
            <div className="dr-panel">
              <SuitePanel
                onNewCustom={() => setEditing("new")}
                onEditCustom={(id) => setEditing(id)}
                tests={allTests}
                onDeleteCustom={(id) => {
                  setTests((ts) => ts.filter((t) => customId(t) !== id));
                  setSuiteResults(({ [id]: _drop, ...rest }) => rest);
                }}
                results={suiteResults}
                running={suiteRunning}
                current={playingTest?.id ?? null}
                stale={suiteStale}
                disabled={simulating || problems.length > 0 || !target}
                onRunAll={() => void runTests()}
                onRunOne={(id) => void runTests(id)}
                onWatch={watchTest}
              />
            </div>
          ) : (
            <div className="dr-panel">
              {drillDef ? (
                <div className="dr-drill">
                  <div className="dr-drill-title">
                    {drillDef.title}
                    {drill?.fixed ? <span className="dr-tag st-deleted">fix applied</span> : <span className="dr-tag err">broken</span>}
                  </div>
                  <p>{drill?.fixed ? drillDef.fix.explain : drillDef.watch}</p>
                  {verdict ? (
                    <div className={`dr-verdict ${verdict.ok ? "ok" : "bad"}`}>
                      <b>{verdict.ok ? "Fixed." : "Broken."}</b> {verdict.headline}
                    </div>
                  ) : (
                    <p className="dr-muted">{events.length ? "Running…" : drill?.fixed ? "Now run it again: Send & run." : "Click Send & run below."}</p>
                  )}
                  {verdict && !verdict.ok ? (
                    <>
                      <p>
                        <b>Why:</b> {drillDef.why}
                      </p>
                      {!drill?.fixed ? (
                        <button className="dr-fix" onClick={applyFix}>
                          Apply fix: {drillDef.fix.label}
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : (
                <Description value={arch.description ?? ""} onChange={(description) => setArch((a) => ({ ...a, description: description || undefined }))} />
              )}

              <h4>Test input</h4>
              <label>Send to</label>
              <select value={injection.nodeId} onChange={(e) => setInjection((i) => ({ ...i, nodeId: e.target.value }))}>
                <option value="">Choose a service…</option>
                {injectables.map((n) => (
                  <option key={n.id} value={n.id}>
                    {SERVICE_META[n.type].label}: {n.name}
                  </option>
                ))}
              </select>
              {target?.type === "s3" ? (
                <>
                  <label>Object key</label>
                  <input value={injection.key ?? "uploads/{{i}}.json"} onChange={(e) => setInjection((i) => ({ ...i, key: e.target.value }))} />
                </>
              ) : target?.type === "kinesis" ? (
                <>
                  <label>Partition key</label>
                  <input value={injection.key ?? "{{i}}"} onChange={(e) => setInjection((i) => ({ ...i, key: e.target.value }))} />
                </>
              ) : null}
              <label>{target?.type === "apigw" || target?.type === "alb" ? "Request body" : target?.type === "s3" ? "Object body" : target?.type === "stepfunctions" ? "Execution input" : target?.type === "kinesis" || target?.type === "firehose" ? "Record" : "Message"}</label>
              <textarea className="dr-code" rows={4} spellCheck={false} value={injection.payload} onChange={(e) => setInjection((i) => ({ ...i, payload: e.target.value }))} />
              <p className="dr-hint">
                <code>{"{{i}}"}</code> is the message number, <code>{"{{uuid}}"}</code> a random id.
                {target && arch.edges.some((e) => e.target === target.id && arch.nodes.find((n) => n.id === e.source)?.type === "cognito") ? (
                  <>
                    {" "}
                    Signed in? Put a user&apos;s <code>token</code> in the body.
                  </>
                ) : null}
              </p>
              <div className="dr-grid2">
                <div>
                  <label>How many</label>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={injection.count}
                    onChange={(e) =>
                      setInjection((i) => ({
                        ...i,
                        count: Math.max(1, Math.min(200, Number(e.target.value) || 1)),
                      }))
                    }
                  />
                </div>
                <div>
                  <label>
                    Every <span className="dr-muted">(ms)</span>
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    value={injection.intervalMs}
                    onChange={(e) =>
                      setInjection((i) => ({
                        ...i,
                        intervalMs: Math.max(0, Number(e.target.value) || 0),
                      }))
                    }
                  />
                </div>
              </div>

              <h4>Chaos</h4>
              <Slider label="Duplicate deliveries" value={chaos.duplicatePct} onChange={(duplicatePct) => setChaos((c) => ({ ...c, duplicatePct }))} />
              <Slider label="Lambda failures" value={chaos.errorPct} onChange={(errorPct) => setChaos((c) => ({ ...c, errorPct }))} />
              <Slider label="Lambda timeouts" value={chaos.timeoutPct} onChange={(timeoutPct) => setChaos((c) => ({ ...c, timeoutPct }))} />
              <div className="dr-grid2">
                <div>
                  <label>Concurrency cap</label>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={chaos.concurrencyCap}
                    onChange={(e) =>
                      setChaos((c) => ({
                        ...c,
                        concurrencyCap: Math.max(0, Number(e.target.value) || 0),
                      }))
                    }
                  />
                  <span className="dr-field-hint">0 = no cap</span>
                </div>
                <div>
                  <label>Random seed</label>
                  <input
                    type="number"
                    value={chaos.seed}
                    onChange={(e) =>
                      setChaos((c) => ({
                        ...c,
                        seed: Number(e.target.value) || 0,
                      }))
                    }
                  />
                  <span className="dr-field-hint">Same seed, same run</span>
                </div>
              </div>

              {problems.length ? (
                <ul className="dr-problems">
                  {problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              ) : null}

              <div className="dr-run-row">
                <button className="dr-run" onClick={() => onRun()} disabled={simulating || !!suiteRunning || problems.length > 0 || !target}>
                  {simulating ? "Simulating…" : "Send & run"}
                </button>
                {events.length ? (
                  <button className="ghost" onClick={() => (stopPlayback(), setEvents([]))}>
                    Clear
                  </button>
                ) : null}
              </div>

              {view.finished && view.stats ? (
                <div className="dr-stats">
                  <Stat k="Invocations" v={view.stats.invocations} />
                  <Stat k="Failures" v={view.stats.failures} tone={view.stats.failures ? "warn" : ""} />
                  <Stat k="To DLQ" v={view.stats.dlq} tone={view.stats.dlq ? "error" : ""} />
                  <Stat k="Lost" v={view.stats.dropped} tone={view.stats.dropped ? "error" : ""} />
                  <Stat k="Duplicates" v={view.stats.duplicates} tone={view.stats.duplicates ? "warn" : ""} />
                  <Stat k="S3 writes" v={view.stats.s3Writes} />
                  <Stat k="DDB writes" v={view.stats.ddbWrites} />
                </div>
              ) : null}

              {cost ? (
                <>
                  <h4>Cost estimate</h4>
                  <div className="dr-cost">
                    <div className="dr-cost-head">
                      <div>
                        <div className="dr-cost-total">
                          {cost.unbounded ? "∞" : usd(cost.monthly(perDay))}
                          <span>/ month</span>
                        </div>
                        <div className="dr-muted">{cost.unbounded ? "no upper bound" : `${usd(cost.perMillionInputs)} per million inputs${cost.fixedMonthly ? ` + ${usd(cost.fixedMonthly)} always-on` : ""}`}</div>
                      </div>
                      <div>
                        <label>Inputs per day</label>
                        <select value={perDay} onChange={(e) => setPerDay(Number(e.target.value))}>
                          {VOLUMES.map((v) => (
                            <option key={v} value={v}>
                              {v.toLocaleString("en-US")}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    {cost.unbounded ? <p className="dr-cost-warn">This run was cut off while still running (a loop or endless retries), so the real cost keeps growing.</p> : null}
                    {cost.lines.map((l) => (
                      <div key={l.nodeId} className="dr-cost-line" title={l.detail} onClick={() => (setSelectedId(l.nodeId), setTab("service"))}>
                        <ServiceIcon type={l.type} size={18} />
                        <span className="dr-grow">
                          {l.name} <span className="dr-muted">{l.detail}</span>
                        </span>
                        <span className="dr-cost-bar">
                          <i
                            style={{
                              width: `${cost.monthly(perDay) ? (cost.lineMonthly(l, perDay) / cost.monthly(perDay)) * 100 : 0}%`,
                            }}
                          />
                        </span>
                        <b>{cost.unbounded && !l.fixedMonthly ? "—" : usd(cost.lineMonthly(l, perDay))}</b>
                      </div>
                    ))}
                    <p className="dr-hint">
                      Scaled from this run ({cost.inputs} inputs). Approximate us-east-1 on-demand list prices, no free tier; excludes storage, data transfer, logs and idle SQS polling. Set Lambda
                      memory in its settings.
                    </p>
                  </div>
                </>
              ) : null}

              {view.log.length ? (
                <>
                  <h4>Event log</h4>
                  <div className="dr-log" ref={logRef}>
                    {view.log.map((l, i) => (
                      <div key={i} className={`dr-log-line ${l.tone}`} onClick={() => l.nodeId && (setSelectedId(l.nodeId), setTab("service"))}>
                        <span className="dr-log-t">{(l.t / 1000).toFixed(2)}s</span>
                        {l.text}
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          )}
        </aside>
      </main>

      {events.length ? (
        <footer className="dr-timeline">
          <button
            className="dr-play"
            title={playing ? "Pause" : "Play"}
            aria-label={playing ? "Pause" : "Play"}
            onClick={() => {
              if (playing) setPlaying(false);
              else {
                if ((cursor ?? events.length) >= events.length) setCursor(0);
                setPlaying(true);
              }
            }}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
          </button>
          <input
            type="range"
            className="dr-range hot"
            style={{ "--pct": `${events.length ? (shown / events.length) * 100 : 0}%` } as React.CSSProperties}
            min={0}
            max={events.length}
            value={shown}
            onChange={(e) => {
              setPlaying(false);
              const v = Number(e.target.value);
              setCursor(v >= events.length ? null : v);
            }}
          />
          <span className="dr-clock">t = {(view.t / 1000).toFixed(2)}s</span>
          <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} title="Playback speed">
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
        </footer>
      ) : null}
      {confirmReq ? <ConfirmDialog req={confirmReq} onClose={closeConfirm} /> : null}
    </div>
  );
}

function Slider({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <div className="dr-slider">
      <span>{label}</span>
      <input type="range" className="dr-range" style={{ "--pct": `${value}%` } as React.CSSProperties} min={0} max={100} step={5} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <b className={value ? "on" : ""}>{value}%</b>
    </div>
  );
}

function Stat({ k, v, tone = "" }: { k: string; v: number; tone?: string }) {
  return (
    <div className={`dr-stat ${tone}`}>
      <b>{v}</b>
      <span>{k}</span>
    </div>
  );
}

/** Line icons for the side-panel tabs (no emojis). */
function TabIcon({ name }: { name: "run" | "tests" | "drills" }) {
  const paths = {
    // Play
    run: <path d="M7 4.5v15l12-7.5Z" />,
    // A shield with a check: does the design hold up?
    tests: (
      <>
        <path d="M12 3 4.5 6v5.5c0 4.6 3.2 8 7.5 9.5 4.3-1.5 7.5-4.9 7.5-9.5V6Z" />
        <path d="m8.5 12 2.5 2.5 4.5-5" />
      </>
    ),
    // A target: practice on a known bug
    drills: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <circle cx="12" cy="12" r="4.5" />
        <circle cx="12" cy="12" r="0.8" fill="currentColor" />
      </>
    ),
  };
  return (
    <svg className="dr-tab-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

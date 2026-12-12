// Records the README demo: drives the app in headless Chrome, captures a 4K screencast,
// and builds the videos and the README GIF with ffmpeg.
//
//   npm run build && npm run preview      # in one terminal (http://127.0.0.1:4174)
//   npm i --no-save puppeteer-core && npm run demo:record
//
// Writes docs/demo.mp4 (1080p), docs/demo.gif (README) and docs/demo-4k.mp4 (2160p, not committed).
// Needs Google Chrome, ffmpeg and puppeteer-core (not a project dependency).
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const puppeteer = (await import(process.env.PUPPETEER ?? "puppeteer-core")).default;
const APP_URL = process.env.DEMO_URL ?? "http://127.0.0.1:4174/";
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FRAMES = "/tmp/shadowstack-demo-frames";
const DOCS = new URL("../docs/", import.meta.url).pathname;
// 1600×900 CSS pixels at 2.4× = 3840×2160: big enough UI to read on a phone, sharp on a 4K screen.
const W = 1600;
const H = 900;
const DPR = 2.4;

rmSync(FRAMES, { recursive: true, force: true });
mkdirSync(FRAMES, { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: "/tmp/shadowstack-demo-profile", defaultViewport: { width: W, height: H, deviceScaleFactor: DPR } });
const page = await browser.newPage();
page.on("dialog", (d) => d.accept());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start on an empty diagram.
await page.goto(APP_URL, { waitUntil: "networkidle0" });
await page.evaluate(() => {
  localStorage.clear();
  localStorage.setItem("shadowstack.theme", "dark");
});
await page.reload({ waitUntil: "networkidle0" });
const byText = async (text, scope = "") => {
  const [el] = await page.$$(`xpath/.//${scope}button[contains(normalize-space(.), "${text}")]`);
  if (!el) throw new Error(`no button "${text}"`);
  return el;
};
await (await byText("File", "*[contains(@class,'dr-menubar')]//")).click();
await sleep(150);
await (await byText("New diagram", "*[contains(@class,'dr-menu-list')]//")).click();
await sleep(500);

// ---- overlay: a visible cursor, click ripples and captions -------------------------
await page.evaluate(() => {
  const cursor = document.createElement("div");
  Object.assign(cursor.style, { position: "fixed", left: "0px", top: "0px", width: "24px", height: "24px", zIndex: "99999", pointerEvents: "none" });
  cursor.innerHTML =
    '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M4 2.5 19 13l-6.6 1.2L16 21l-3 1.4-3.6-6.9L4 19.5Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  document.body.appendChild(cursor);
  addEventListener("mousemove", (e) => (cursor.style.transform = `translate(${e.clientX - 3}px, ${e.clientY - 2}px)`), true);
  addEventListener(
    "mousedown",
    (e) => {
      const r = document.createElement("div");
      Object.assign(r.style, {
        position: "fixed",
        left: e.clientX - 18 + "px",
        top: e.clientY - 18 + "px",
        width: "36px",
        height: "36px",
        borderRadius: "50%",
        border: "3px solid #f5b83d",
        zIndex: "99998",
        pointerEvents: "none",
        transition: "transform 450ms ease-out, opacity 450ms ease-out",
      });
      document.body.appendChild(r);
      requestAnimationFrame(() => Object.assign(r.style, { transform: "scale(1.8)", opacity: "0" }));
      setTimeout(() => r.remove(), 500);
    },
    true,
  );
  const cap = document.createElement("div");
  cap.id = "demo-caption";
  Object.assign(cap.style, {
    position: "fixed",
    left: "50%",
    bottom: "64px",
    transform: "translateX(-50%)",
    zIndex: "99997",
    pointerEvents: "none",
    background: "rgba(12,14,22,0.92)",
    color: "#fff",
    font: "600 20px/1.35 system-ui, -apple-system, sans-serif",
    padding: "12px 22px",
    borderRadius: "12px",
    border: "1px solid rgba(255,255,255,0.18)",
    boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
    opacity: "0",
    transition: "opacity 250ms",
    whiteSpace: "nowrap",
  });
  document.body.appendChild(cap);
});
const caption = (text) =>
  page.evaluate((t) => {
    const c = document.getElementById("demo-caption");
    if (t) c.textContent = t;
    c.style.opacity = t ? "1" : "0";
  }, text);

// ---- frame capture: Chrome's screencast pushes a frame on every paint ------------------
const frames = [];
const writes = [];
const cdp = await page.createCDPSession();
cdp.on("Page.screencastFrame", (f) => {
  const file = join(FRAMES, `f${String(frames.length).padStart(5, "0")}.jpg`);
  frames.push({ file, t: f.metadata.timestamp });
  writes.push(writeFile(file, Buffer.from(f.data, "base64")));
  cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
});

// ---- helpers -------------------------------------------------------------------------
let mx = W / 2;
let my = H / 2;
async function glide(x, y, speed = 22) {
  const steps = Math.max(6, Math.round(Math.hypot(x - mx, y - my) / speed));
  await page.mouse.move(x, y, { steps });
  mx = x;
  my = y;
}
async function center(el, dx = 0.5, dy = 0.5) {
  const b = await el.boundingBox();
  return [b.x + b.width * dx, b.y + b.height * dy];
}
async function moveTo(el, dx, dy) {
  await glide(...(await center(el, dx, dy)));
  await sleep(120);
}
async function clickEl(el, pause = 300) {
  await moveTo(el);
  await page.mouse.down();
  await sleep(60);
  await page.mouse.up();
  await sleep(pause);
}
async function drag(fromX, fromY, toX, toY) {
  await glide(fromX, fromY);
  await sleep(100);
  await page.mouse.down();
  await sleep(80);
  await glide(toX, toY, 14);
  await sleep(80);
  await page.mouse.up();
  await sleep(250);
}
// Cmd+A doesn't select in headless Chrome, so select the focused field directly.
const selectAll = () => page.evaluate(() => document.activeElement?.select?.());
const tab = async (name) => (await page.$$(`xpath/.//div[contains(@class,'dr-tabs')]/button[normalize-space(.)="${name}"]`))[0];
const node = async (name) => (await page.$$(`xpath/.//div[contains(concat(' ', @class, ' '), ' react-flow__node ')][.//div[contains(@class,'dr-node-name')][text()="${name}"]]`))[0];
const paletteButton = async (label) => (await page.$$(`xpath/.//aside[contains(@class,'dr-palette')]/button[contains(normalize-space(.), "${label}")]`))[0];
const waitDone = async (timeout = 90_000) => {
  await page.waitForSelector(".dr-stats", { hidden: true, timeout: 5000 }).catch(() => {});
  await page.waitForSelector(".dr-stats", { timeout });
};
const setSpeed = (v) => page.select(".dr-timeline select", String(v)).catch(() => {});
async function rename(name) {
  await clickEl(await page.$(".dr-name-input"), 100);
  await selectAll();
  await page.keyboard.type(name, { delay: 35 });
  await sleep(200);
}
/** Add a service from the palette, name it, and drag it to (x, y) on the canvas. */
async function addService(label, name, x, y) {
  await clickEl(await paletteButton(label), 350);
  await rename(name);
  const [sx, sy] = await center(await node(name), 0.5, 0.3);
  await drag(sx, sy, x, y);
}
async function connect(from, to) {
  const [ax, ay] = await center(await (await node(from)).$(".react-flow__handle.source"));
  const [bx, by] = await center(await (await node(to)).$(".react-flow__handle.target"));
  await drag(ax, ay, bx, by);
  await sleep(200);
}

await page.mouse.move(mx, my);
await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: W * DPR, maxHeight: H * DPR, everyNthFrame: 1 });
await caption("ShadowStack: draw an AWS architecture, then run it in your browser");
await sleep(2000);

// 1. Build: add services, name them, connect them, move them
await caption("Add services and connect them");
await addService("SQS", "orders", 250, 380);
await addService("Lambda", "save-order", 620, 380);
await addService("DynamoDB", "orders-table", 990, 380);
await connect("orders", "save-order");
await connect("save-order", "orders-table");
await caption("Move things around: connections follow");
{
  const [x, y] = await center(await node("save-order"), 0.5, 0.3);
  await drag(x, y, x + 20, y - 150);
  await sleep(100);
  await drag(x + 20, y - 150, x, y);
}

// 2. Code: the Lambda runs a real handler
await caption("Write the handler: real JavaScript, run in a sandbox");
await clickEl(await node("save-order"), 400);
await page.waitForFunction(() => document.querySelector(".dr-name-input")?.value === "save-order", { timeout: 3000 });
await clickEl(await page.$(".dr-panel textarea.dr-code"), 100);
await selectAll();
await page.keyboard.press("Backspace");
const lines = ["export async function handler(event, ctx) {", "  for (const record of event.Records) {", "    const order = JSON.parse(record.body);", "    await ctx.dynamo.put(order);", "  }", "}"];
for (const [i, line] of lines.entries()) {
  await page.keyboard.type(line, { delay: 12 });
  if (i < lines.length - 1) await page.keyboard.press("Enter");
}
await sleep(700);

// 3. Happy flow
await caption("Send test data and watch it flow");
await clickEl(await node("orders"), 350);
const useAsInput = await byText("Send test input here").catch(() => null); // the first service added is already the input
if (useAsInput) await clickEl(useAsInput, 300);
await page.waitForSelector("xpath/.//button[normalize-space(.)='Test input goes here']", { timeout: 3000 }).catch(() => {
  throw new Error("the queue didn't become the test input");
});
await clickEl(await tab("Run"), 300);
const [howMany] = await page.$$(`xpath/.//label[normalize-space(.)="How many"]/following-sibling::input[1]`);
if (howMany) {
  await clickEl(howMany, 80);
  await selectAll();
  await page.keyboard.type("5", { delay: 40 });
}
await clickEl(await byText("Send & run"), 200);
await waitDone();
await sleep(900);
await caption("Click a service: every event, log line and write");
await clickEl(await node("save-order"), 500);
const [firstInv] = await page.$$(".dr-panel .dr-row-head");
if (firstInv) await clickEl(firstInv, 1800);
await clickEl(await node("orders-table"), 1800);

// 4. Test suite against the diagram we just built
await caption("Test it against 6 failure scenarios");
await clickEl(await tab("Test"), 300);
await clickEl(await byText("Run all tests"), 200);
await sleep(3200);
const skip = await byText("Skip to results").catch(() => null);
if (skip) await clickEl(skip, 200);
await page.waitForFunction(() => !/Testing…/.test(document.querySelector(".dr-panel")?.innerText ?? ""), { timeout: 90_000 });
await sleep(500);
await caption("Each failure says what broke and how to fix it");
const fail = await page.$(".dr-panel .dr-test.fail, .dr-panel .dr-test.warn");
if (fail) await moveTo(fail, 0.4, 0.15);
await sleep(2600);

// 5. A drill: broken, then fixed
await caption("Drills: a classic production bug. Watch it break...");
await clickEl(await tab("Drills"), 400);
const [card] = await page.$$(`xpath/.//div[contains(@class,"dr-drill-card")][.//b[text()="At-least-once delivery charges twice"]]`);
await clickEl(await card.$("button"), 700);
await clickEl(await byText("Send & run"), 200);
await setSpeed(5);
await waitDone();
await moveTo(await page.$(".dr-verdict"), 0.5, 0.6);
await sleep(2200);
await caption("...then apply the fix and run it again");
await clickEl(await byText("Apply fix"), 600);
await clickEl(await byText("Send & run"), 200);
await setSpeed(5);
await waitDone();
await moveTo(await page.$(".dr-verdict"), 0.5, 0.6);
await sleep(2200);

// 6. Close
await caption("No AWS account. Nothing deployed. An AI can build it too, over MCP.");
await sleep(2800);
await caption("");
await sleep(300);

await cdp.send("Page.stopScreencast");
await Promise.all(writes);
await browser.close();

// ---- encode ----------------------------------------------------------------------------
// Frames arrive only when something repaints, so each one is held until the next.
const list = frames.map((f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.t ?? f.t + 0.1) - f.t).toFixed(4)}`).join("\n") + `\nfile '${frames.at(-1).file}'\n`;
writeFileSync(join(FRAMES, "list.txt"), list);
const ff = (args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
const src = ["-f", "concat", "-safe", "0", "-i", join(FRAMES, "list.txt")];
const h264 = ["-c:v", "libx264", "-preset", "slow", "-tune", "stillimage", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
ff([...src, "-vf", "fps=30,scale=3840:2160:flags=lanczos", ...h264, "-crf", "18", "-profile:v", "high", "-level", "5.1", join(DOCS, "demo-4k.mp4")]);
ff([...src, "-vf", "fps=30,scale=1920:1080:flags=lanczos", ...h264, "-crf", "18", join(DOCS, "demo.mp4")]);
ff([
  "-i",
  join(DOCS, "demo.mp4"),
  "-vf",
  "fps=10,scale=1200:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
  join(DOCS, "demo.gif"),
]);
const secs = (frames.at(-1).t - frames[0].t).toFixed(1);
console.log(`Recorded ${frames.length} frames over ${secs} s → docs/demo-4k.mp4, docs/demo.mp4, docs/demo.gif`);

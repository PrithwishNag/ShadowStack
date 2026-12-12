// Records the README demo: drives the app in headless Chrome, captures frames,
// and builds docs/demo.gif (README) and docs/demo.mp4 (LinkedIn) with ffmpeg.
//
//   npm run build && npm run preview      # in one terminal (http://127.0.0.1:4174)
//   npm i --no-save puppeteer-core && npm run demo:record
//
// Needs Google Chrome, ffmpeg and puppeteer-core (not a project dependency).
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const puppeteer = (await import(process.env.PUPPETEER ?? "puppeteer-core")).default;
const APP_URL = process.env.DEMO_URL ?? "http://127.0.0.1:4174/";
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FRAMES = "/tmp/shadowstack-demo-frames";
const DOCS = new URL("../docs/", import.meta.url).pathname;
const W = 1440;
const H = 900;

rmSync(FRAMES, { recursive: true, force: true });
mkdirSync(FRAMES, { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: "/tmp/shadowstack-demo-profile", defaultViewport: { width: W, height: H } });
const page = await browser.newPage();
page.on("dialog", (d) => d.accept());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await page.goto(APP_URL, { waitUntil: "networkidle0" });
await page.evaluate(() => {
  localStorage.clear();
  localStorage.setItem("shadowstack.theme", "dark");
});
await page.reload({ waitUntil: "networkidle0" });

// ---- overlay: a visible cursor, click ripples and captions -------------------------
await page.evaluate(() => {
  const cursor = document.createElement("div");
  Object.assign(cursor.style, { position: "fixed", left: "0px", top: "0px", width: "22px", height: "22px", zIndex: "99999", pointerEvents: "none", transition: "transform 60ms linear" });
  cursor.innerHTML =
    '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2.5 19 13l-6.6 1.2L16 21l-3 1.4-3.6-6.9L4 19.5Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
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
    font: "600 19px/1.35 system-ui, -apple-system, sans-serif",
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
    c.textContent = t;
    c.style.opacity = t ? "1" : "0";
  }, text);

// ---- frame capture ---------------------------------------------------------------------
const frames = [];
let recording = true;
const capture = (async () => {
  while (recording) {
    const t = Date.now();
    const file = join(FRAMES, `f${String(frames.length).padStart(5, "0")}.jpg`);
    await page.screenshot({ path: file, type: "jpeg", quality: 90 });
    frames.push({ file, t });
  }
})();

// ---- helpers -------------------------------------------------------------------------
let mx = W / 2;
let my = H / 2;
async function moveTo(el, dx = 0.5, dy = 0.5) {
  const b = await el.boundingBox();
  const x = b.x + b.width * dx;
  const y = b.y + b.height * dy;
  const steps = Math.max(8, Math.round(Math.hypot(x - mx, y - my) / 25));
  await page.mouse.move(x, y, { steps });
  mx = x;
  my = y;
  await sleep(150);
}
async function clickEl(el, pause = 350) {
  await moveTo(el);
  await page.mouse.down();
  await sleep(70);
  await page.mouse.up();
  await sleep(pause);
}
const byText = async (text, scope = "") => {
  const [el] = await page.$$(`xpath/.//${scope}button[contains(normalize-space(.), "${text}")]`);
  if (!el) throw new Error(`no button "${text}"`);
  return el;
};
const tab = async (name) => (await page.$$(`xpath/.//div[contains(@class,'dr-tabs')]/button[normalize-space(.)="${name}"]`))[0];
const waitDone = async (timeout = 90_000) => {
  await page.waitForSelector(".dr-stats", { hidden: true, timeout: 5000 }).catch(() => {});
  await page.waitForSelector(".dr-stats", { timeout });
};
const setSpeed = (v) => page.select(".dr-timeline select", String(v)).catch(() => {});

// ---- the story ------------------------------------------------------------------------
await page.mouse.move(mx, my);
await caption("ShadowStack: a runnable AWS architecture, simulated in your browser");
await sleep(2200);

// 1. Template
await caption("Pick a template, or draw your own");
await clickEl(await byText("Templates", "*[contains(@class,'dr-menubar')]//"), 500);
await clickEl(await byText("Web app on containers", "*[contains(@class,'dr-menu-list')]//"), 1400);

// 2. Run it
await caption("Send test data and watch it flow");
await clickEl(await byText("Send & run"), 400);
await sleep(600);
await setSpeed(2);
await sleep(7000);

// 3. Inspect a service
await caption("Click a service: real handler code, its events, logs and output");
const [lambda] = await page.$$(`xpath/.//div[contains(@class,'dr-node-name')][text()="orders-service"]`);
await clickEl(lambda, 1800);
const [firstInv] = await page.$$(".dr-panel .dr-row-head");
if (firstInv) await clickEl(firstInv, 2600);

// 4. A drill: broken, then fixed
await caption("Drills: classic production bugs. Watch it break...");
await clickEl(await tab("Drills"), 600);
const [card] = await page.$$(`xpath/.//div[contains(@class,"dr-drill-card")][.//b[text()="At-least-once delivery charges twice"]]`);
await clickEl(await card.$("button"), 900);
await clickEl(await byText("Send & run"), 300);
await setSpeed(5);
await waitDone();
await moveTo(await page.$(".dr-verdict"));
await sleep(2600);
await caption("...then apply the fix and run it again");
await clickEl(await byText("Apply fix"), 900);
await clickEl(await byText("Send & run"), 300);
await setSpeed(5);
await waitDone();
await moveTo(await page.$(".dr-verdict"));
await sleep(2600);

// 5. Test suite against the open diagram
await caption("Test any diagram against 6 failure scenarios");
await clickEl(await tab("Test"), 500);
await clickEl(await byText("Run all tests"), 300);
await sleep(5200);
const skip = await byText("Skip to results").catch(() => null);
if (skip) await clickEl(skip, 300);
await page.waitForFunction(() => !/Testing…/.test(document.querySelector(".dr-panel")?.innerText ?? ""), { timeout: 90_000 });
await sleep(2600);

// 6. Close
await caption("No AWS account, nothing deployed. An AI can build it too, over MCP.");
await sleep(3200);
await caption("");
await sleep(400);

recording = false;
await capture;
await browser.close();

// ---- encode ----------------------------------------------------------------------------
const list = frames.map((f, i) => `file '${f.file}'\nduration ${(((frames[i + 1]?.t ?? f.t + 100) - f.t) / 1000).toFixed(3)}`).join("\n") + `\nfile '${frames.at(-1).file}'\n`;
writeFileSync(join(FRAMES, "list.txt"), list);
const ff = (args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
ff([
  "-f",
  "concat",
  "-safe",
  "0",
  "-i",
  join(FRAMES, "list.txt"),
  "-vf",
  "fps=30,format=yuv420p",
  "-c:v",
  "libx264",
  "-preset",
  "slow",
  "-crf",
  "20",
  "-movflags",
  "+faststart",
  join(DOCS, "demo.mp4"),
]);
ff([
  "-i",
  join(DOCS, "demo.mp4"),
  "-vf",
  "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
  join(DOCS, "demo.gif"),
]);
const secs = ((frames.at(-1).t - frames[0].t) / 1000).toFixed(1);
console.log(`Recorded ${frames.length} frames over ${secs} s → docs/demo.mp4, docs/demo.gif`);

// Takes the README screenshots (docs/screenshots/*.png) against a running preview.
//
//   npm run build && npm run preview      # in one terminal (http://127.0.0.1:4174)
//   npm i --no-save puppeteer-core && npm run demo:screenshots
//
// Needs Google Chrome and puppeteer-core (not a project dependency).
import { mkdirSync } from "node:fs";

const puppeteer = (await import(process.env.PUPPETEER ?? "puppeteer-core")).default;
const APP_URL = process.env.DEMO_URL ?? "http://127.0.0.1:4174/";
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT = new URL("../docs/screenshots/", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: "/tmp/shadowstack-shots-profile", defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
const page = await browser.newPage();
page.on("dialog", (d) => d.accept());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(theme) {
  await page.goto(APP_URL, { waitUntil: "networkidle0" });
  await page.evaluate((t) => {
    localStorage.clear();
    localStorage.setItem("shadowstack.theme", t);
  }, theme);
  await page.reload({ waitUntil: "networkidle0" });
}
const button = async (text, scope = "") => {
  const [el] = await page.$$(`xpath/.//${scope}button[contains(normalize-space(.), "${text}")]`);
  if (!el) throw new Error(`no button "${text}"`);
  return el;
};
const click = async (text, scope = "", pause = 400) => {
  await (await button(text, scope)).click();
  await sleep(pause);
};
const template = async (title) => {
  await click("Templates", "*[contains(@class,'dr-menubar')]//", 200);
  await click(title, "*[contains(@class,'dr-menu-list')]//", 800);
};
const tab = async (name) => {
  const [el] = await page.$$(`xpath/.//div[contains(@class,'dr-tabs')]/button[normalize-space(.)="${name}"]`);
  await el.click();
  await sleep(400);
};
const node = async (name) => {
  const [el] = await page.$$(`xpath/.//div[contains(@class,'dr-node-name')][text()="${name}"]`);
  await el.click();
  await sleep(500);
};
const runToEnd = async () => {
  await click("Send & run", "", 300);
  await page.select(".dr-timeline select", "100").catch(() => {});
  await page.waitForSelector(".dr-stats", { timeout: 90_000 });
  await sleep(500);
};
const shot = (name) => page.screenshot({ path: OUT + name });

// 1. A run, with a service open in the inspector
await open("dark");
await template("Web app on containers");
await runToEnd();
await node("orders-service");
const [inv] = await page.$$(".dr-panel .dr-row-head");
if (inv) await inv.click();
await sleep(400);
await shot("run.png");

// 2. A drill, broken
await open("dark");
await tab("Drills");
const [card] = await page.$$(`xpath/.//div[contains(@class,"dr-drill-card")][.//b[text()="Lambda burst exhausts database connections"]]`);
await (await card.$("button")).click();
await sleep(800);
await runToEnd();
await shot("drill.png");

// 3. The test suite
await open("dark");
await template("SNS fan-out");
await tab("Test");
await click("Run all tests", "", 600);
const skip = await button("Skip to results").catch(() => null);
if (skip) await skip.click();
await page.waitForFunction(() => !/Testing…/.test(document.querySelector(".dr-panel")?.innerText ?? ""), { timeout: 90_000 });
await sleep(600);
await (await page.$(".react-flow__controls-fitview"))?.click();
await sleep(800);
await shot("test.png");

// 4. Light theme
await open("light");
await template("Order workflow");
await runToEnd();
await node("checkout-flow");
await shot("light.png");

await browser.close();
console.log("Saved run.png, drill.png, test.png, light.png to docs/screenshots/");

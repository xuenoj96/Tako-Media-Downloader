// Records demo scenes: raw screenshots of the page and the GrabmOJi panel plus a timeline
// (cursor path, clicks, captions). compose.ts turns them into stage frames, GIFs and MP4s.
import { join } from "jsr:@std/path@1.0.8";
import { decodeBase64 } from "jsr:@std/encoding@1.0.10/base64";
import { DEMO, launch, newPage, openPanel, Page, sleep } from "./lib.ts";

const BAR_H = 84, PANEL_X = 482, PANEL_Y = 80, EXT_ICON = { x: 932, y: 60 };
const SITE = "http://127.0.0.1:8765/";

class Rec {
  cursor: { t: number; x: number; y: number; down?: boolean }[] = [];
  rings: { t: number; x: number; y: number }[] = [];
  captions: { t: number; html: string }[] = [];
  hoverExt: { t: number; on: boolean }[] = [];
  panelOpen = false;
  panelH = 260;
  pos = { x: 420, y: 420 };
  #t0 = 0;
  #running = false;
  #loopDone!: Promise<void>;
  constructor(public name: string, public page: Page, public panel: Page, public title: string, public url: string) {}
  now() { return (performance.now() - this.#t0) / 1000; }
  get dir() { return join(DEMO, "site", "_frames", this.name); }

  pageFrames: { t: number; file: string }[] = [];
  panelFrames: { t: number; file: string }[] = [];
  panelLog: { t: number; open: boolean; h: number }[] = [];
  #writes: Promise<unknown>[] = [];
  #offs: (() => void)[] = [];

  async start(panelOpen = false) {
    await Deno.remove(this.dir, { recursive: true }).catch(() => {});
    await Deno.mkdir(this.dir, { recursive: true });
    this.#t0 = performance.now();
    this.cursor.push({ t: 0, ...this.pos });
    // The browser pushes a frame whenever the page repaints; idle stretches simply reuse the last one.
    for (const [pg, list, prefix] of [[this.page, this.pageFrames, "p"], [this.panel, this.panelFrames, "q"]] as const) {
      let n = 0;
      this.#offs.push(pg.cdp.on((m) => {
        if (m.sessionId !== pg.sessionId || m.method !== "Page.screencastFrame") return;
        pg.send("Page.screencastFrameAck", { sessionId: m.params.sessionId }).catch(() => {});
        const file = `${prefix}${String(n++).padStart(5, "0")}.png`;
        list.push({ t: this.now(), file });
        this.#writes.push(Deno.writeFile(join(this.dir, file), decodeBase64(m.params.data)));
      }));
      await pg.send("Page.startScreencast", { format: "png", maxWidth: pg.width, maxHeight: pg.height, everyNthFrame: 1 });
    }
    await this.setPanel(panelOpen);
    this.#running = true;
    this.#loopDone = this.#loop();
  }
  async setPanel(open: boolean) {
    this.panelOpen = open;
    this.panelH = Math.min(600, await this.panel.eval<number>("Math.ceil(document.body.getBoundingClientRect().height)"));
    this.panelLog.push({ t: this.now(), open, h: this.panelH });
  }
  async #loop() { // track the panel's height: like the real popup, its window fits its content (up to 600px)
    while (this.#running) {
      const h = Math.min(600, await this.panel.eval<number>("Math.ceil(document.body.getBoundingClientRect().height)"));
      if (h !== this.panelH) {
        this.panelH = h;
        await fitPanel(this.panel, h);
        this.panelLog.push({ t: this.now(), open: this.panelOpen, h });
      }
      await sleep(60);
    }
  }
  async stop() {
    this.#running = false;
    await this.#loopDone;
    const meta = { title: this.title, url: this.url, duration: this.now() };
    for (const pg of [this.page, this.panel]) await pg.send("Page.stopScreencast").catch(() => {});
    this.#offs.forEach((o) => o());
    await Promise.all(this.#writes);
    await Deno.writeTextFile(join(this.dir, "timeline.json"), JSON.stringify({ meta, pageFrames: this.pageFrames, panelFrames: this.panelFrames, panelLog: this.panelLog, cursor: this.cursor, rings: this.rings, captions: this.captions, hoverExt: this.hoverExt }));
    console.log(`${this.name}: ${this.pageFrames.length} page + ${this.panelFrames.length} panel frames in ${meta.duration.toFixed(1)}s`);
  }
  caption(html: string) { this.captions.push({ t: this.now(), html }); }
  wait(ms: number) { return sleep(ms); }

  hit(x: number, y: number): { pg: Page; x: number; y: number } | null {
    if (this.panelOpen && x >= PANEL_X && x < PANEL_X + 470 && y >= PANEL_Y && y < PANEL_Y + this.panelH) return { pg: this.panel, x: x - PANEL_X, y: y - PANEL_Y };
    if (y >= BAR_H) return { pg: this.page, x, y: y - BAR_H };
    return null;
  }
  async moveTo(x: number, y: number, ms?: number) {
    const from = { ...this.pos };
    const dist = Math.hypot(x - from.x, y - from.y);
    ms ??= Math.min(1100, 350 + dist * 1.1);
    const steps = Math.max(1, Math.round(ms / 16));
    for (let s = 1; s <= steps; s++) {
      const k = s / steps, e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      this.pos = { x: from.x + (x - from.x) * e, y: from.y + (y - from.y) * e };
      this.cursor.push({ t: this.now(), ...this.pos });
      if (s % 4 === 0 || s === steps) { const h = this.hit(this.pos.x, this.pos.y); if (h) await h.pg.mouse("mouseMoved", h.x, h.y); }
      await sleep(16);
    }
    const nearExt = Math.hypot(x - EXT_ICON.x, y - EXT_ICON.y) < 20;
    this.hoverExt.push({ t: this.now(), on: nearExt });
  }
  async click() {
    const { x, y } = this.pos;
    this.cursor.push({ t: this.now(), x, y, down: true });
    this.rings.push({ t: this.now(), x, y });
    const h = this.hit(x, y);
    if (h) { await h.pg.mouse("mousePressed", h.x, h.y); await sleep(90); await h.pg.mouse("mouseReleased", h.x, h.y); } else await sleep(90);
    this.cursor.push({ t: this.now(), x, y, down: false });
  }
  async stagePoint(pg: Page, selector: string) {
    const r = await pg.rect(selector);
    return pg === this.panel ? { x: PANEL_X + r.x, y: PANEL_Y + r.y } : { x: r.x, y: BAR_H + r.y };
  }
  async hover(pg: Page, selector: string, pause = 500) { const p = await this.stagePoint(pg, selector); await this.moveTo(p.x, p.y); await sleep(pause); }
  async clickOn(pg: Page, selector: string, { before = 300, after = 500 } = {}) {
    const p = await this.stagePoint(pg, selector);
    await this.moveTo(p.x, p.y);
    await sleep(before);
    await this.click();
    await sleep(after);
  }
  async clickExtension() {
    await this.moveTo(EXT_ICON.x, EXT_ICON.y);
    await sleep(350);
    await this.click();
    await this.setPanel(true);
    await sleep(700);
  }
  async wheel(pg: Page, x: number, y: number, dy: number) {
    await pg.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: dy });
  }
  async until(pg: Page, expr: string, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await pg.eval<boolean>(expr)) return; await sleep(200); }
    console.warn(`${this.name}: timed out waiting for ${expr}`);
  }
}

const fitPanel = (panel: Page, h: number) =>
  panel.send("Emulation.setDeviceMetricsOverride", { width: 470, height: h, deviceScaleFactor: 1, mobile: false });

async function scene(name: string, path: string, body: (r: Rec) => Promise<void>, { panelOpen = false } = {}) {
  const { cdp, kill } = await launch(join(DEMO, "profile"), join(DEMO, "dl", name, "GrabmOJi demo", "Downloads"));
  try {
    const url = SITE + path;
    const page = await newPage(cdp, 960, 600, url);
    await sleep(1800);
    await page.eval("document.querySelectorAll('video').forEach(v => { v.pause(); v.currentTime = 4; })");
    const { panel } = await openPanel(cdp, url);
    await sleep(1200);
    await fitPanel(panel, Math.min(600, await panel.eval<number>("Math.ceil(document.body.getBoundingClientRect().height)")));
    await sleep(200);
    const title = await page.eval<string>("document.title");
    const r = new Rec(name, page, panel, title, url.replace(/^http:\/\//, ""));
    await r.start(panelOpen);
    await body(r);
    await r.stop();
  } finally {
    await kill();
  }
}

const saved = "[...document.querySelectorAll('.prog.done')].length";
const only = Deno.args;
const want = (n: string) => !only.length || only.includes(n);

if (want("01-download")) await scene("01-download", "watch.html", async (r) => {
  r.caption("<em>1</em>Open any page with a video");
  await r.wait(1600);
  r.caption("<em>2</em>Click the GrabmOJi icon &nbsp;·&nbsp; or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd>");
  await r.clickExtension();
  await r.wait(900);
  r.caption("<em>3</em>It finds the video · pick a format and press Download");
  await r.hover(r.panel, ".fmt select", 1100);
  await r.clickOn(r.panel, ".dl", { before: 500, after: 300 });
  r.caption("Progress shows right in the panel");
  await r.moveTo(r.pos.x - 40, r.pos.y + 70, 600);
  await r.until(r.panel, `${saved} >= 1`);
  r.caption("<em>✓</em>Saved to your Downloads folder");
  await r.hover(r.panel, "text=Show file", 2400);
});

if (want("02-options")) await scene("02-options", "watch.html", async (r) => {
  r.caption("Rename before downloading · click the pencil");
  await r.wait(900);
  await r.clickOn(r.panel, "button.sq", { after: 400 });
  await r.panel.type("My sunset clip");
  await r.wait(500);
  await r.panel.key("Enter", "Enter", 13);
  await r.wait(1300);
  r.caption("The arrow next to Download has more options");
  await r.clickOn(r.panel, ".more", { after: 700 });
  for (const label of ["Save as…", "Download with yt-dlp", "Download a section…", "Preview", "Copy URL"]) await r.hover(r.panel, `text=${label}`, 420);
  r.caption("Download a section · set From and To");
  await r.clickOn(r.panel, "text=Download a section…", { after: 600 });
  await r.clickOn(r.panel, ".clip input.time", { after: 200 });
  await r.panel.type("0:05");
  await r.clickOn(r.panel, ".clip input.time:nth-of-type(2)", { after: 200 });
  await r.panel.type("0:15");
  await r.hover(r.panel, "text=Download section", 1600);
  await r.clickOn(r.panel, "text=Close", { after: 500 });
  r.caption("Preview plays the video right in the panel");
  await r.clickOn(r.panel, ".more", { after: 500 });
  await r.clickOn(r.panel, "text=Preview", { after: 300 });
  await r.moveTo(r.pos.x - 220, r.pos.y + 150, 700);
  await r.wait(3200);
}, { panelOpen: true });

if (want("03-download-all")) await scene("03-download-all", "gallery.html", async (r) => {
  r.caption("Pages with several videos get a <b>Download all</b> button");
  await r.wait(1500);
  await r.clickOn(r.panel, ".bulk button", { before: 600, after: 300 });
  r.caption("Up to 3 run at once · the rest wait as Queued");
  await r.moveTo(r.pos.x - 60, r.pos.y + 160, 700);
  await r.until(r.panel, `${saved} >= 3`, 40000);
  r.caption("<em>✓</em>All saved · the clock icon shows your download history");
  await r.wait(1000);
  await r.clickOn(r.panel, "#btnHistory", { before: 400, after: 2800 });
}, { panelOpen: true });

if (want("04-settings")) await scene("04-settings", "watch.html", async (r) => {
  r.caption("Settings live behind the gear icon");
  await r.wait(800);
  await r.clickOn(r.panel, "#btnSettings", { before: 400, after: 1600 });
  r.caption("Format, quality, folder, how many at once, and more");
  for (let i = 0; i < 7; i++) { await r.wheel(r.panel, 235, 300, 110); await r.wait(650); }
  r.caption("yt-dlp extras: cookies, playlists, subtitles, SponsorBlock");
  for (let i = 0; i < 6; i++) { await r.wheel(r.panel, 235, 300, 110); await r.wait(650); }
  await r.wait(1500);
}, { panelOpen: true });

if (want("05-modes")) await scene("05-modes", "watch.html", async (r) => {
  r.caption("Two modes for websites, switched at the bottom");
  await r.hover(r.panel, '[data-mode="scraper"]', 1300);
  r.caption("<b>Scraper</b> finds the files in the page and downloads them in the browser");
  await r.wait(2200);
  r.caption("<b>yt-dlp</b> reads the page with yt-dlp (about 1,800 sites)");
  await r.clickOn(r.panel, '[data-mode="ytdlp"]', { after: 400 });
  await r.until(r.panel, "!!document.querySelector('.card .fmt select') && !document.querySelector('.note')?.textContent.includes('Reading')", 30000);
  await r.wait(800);
  await r.hover(r.panel, ".fmt select", 1800);
  r.caption("GrabmOJi remembers your choice for each site · YouTube always uses yt-dlp");
  await r.clickOn(r.panel, '[data-mode="scraper"]', { after: 2200 });
}, { panelOpen: true });

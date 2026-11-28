// Minimal Chrome DevTools Protocol client + helpers to drive a throwaway headless Brave
// with the GrabmOJi extension loaded.
import { dirname, fromFileUrl, join } from "jsr:@std/path@1.0.8";
import { decodeBase64 } from "jsr:@std/encoding@1.0.10/base64";

export const DEMO = dirname(fromFileUrl(import.meta.url));
export const EXT = Deno.env.get("EXT_DIR")!;
export const EXT_ID = "diejdekojeebkeaopjabnhjgopcfmfnk";
export const BRAVE = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };

export class CDP {
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, { res: (v: any) => void; rej: (e: any) => void; method: string }>();
  #listeners: ((m: Msg) => void)[] = [];
  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.onmessage = (e) => {
      const m: Msg = JSON.parse(e.data);
      if (m.id != null) {
        const p = this.#pending.get(m.id);
        this.#pending.delete(m.id);
        if (m.error) p?.rej(new Error(`${p?.method}: ${m.error.message}`));
        else p?.res(m.result);
      } else this.#listeners.forEach((l) => l(m));
    };
  }
  static connect(url: string) {
    return new Promise<CDP>((res, rej) => {
      const ws = new WebSocket(url);
      ws.onopen = () => res(new CDP(ws));
      ws.onerror = (e) => rej(e);
    });
  }
  send(method: string, params: any = {}, sessionId?: string): Promise<any> {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => this.#pending.set(id, { res, rej, method }));
  }
  on(fn: (m: Msg) => void) { this.#listeners.push(fn); return () => { this.#listeners = this.#listeners.filter((l) => l !== fn); }; }
  waitFor(pred: (m: Msg) => boolean, timeout = 15000) {
    return new Promise<Msg>((res, rej) => {
      const t = setTimeout(() => { off(); rej(new Error("timeout waiting for event")); }, timeout);
      const off = this.on((m) => { if (pred(m)) { clearTimeout(t); off(); res(m); } });
    });
  }
  close() { this.#ws.close(); }
}

export class Page {
  constructor(public cdp: CDP, public sessionId: string, public targetId: string, public width: number, public height: number) {}
  send(method: string, params: any = {}) { return this.cdp.send(method, params, this.sessionId); }
  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("eval failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async goto(url: string) {
    const loaded = this.cdp.waitFor((m) => m.sessionId === this.sessionId && m.method === "Page.loadEventFired", 20000);
    await this.send("Page.navigate", { url });
    await loaded;
  }
  async shot(path: string, clipHeight?: number) {
    const clip = clipHeight ? { x: 0, y: 0, width: this.width, height: clipHeight, scale: 1 } : undefined;
    const r = await this.send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: false });
    await Deno.writeFile(path, decodeBase64(r.data));
  }
  async rect(selector: string) {
    const r = await this.eval<any>(`(() => { const el = typeof ${JSON.stringify(selector)} === 'string' && ${JSON.stringify(selector)}.startsWith('text=')
        ? [...document.querySelectorAll('button,a,option,label,span,div')].reverse().find(e => e.offsetParent !== null && e.textContent.trim() === ${JSON.stringify(selector)}.slice(5))
        : document.querySelector(${JSON.stringify(selector)});
      if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height }; })()`);
    if (!r) throw new Error("not found: " + selector);
    return r as { x: number; y: number; w: number; h: number };
  }
  mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number) {
    return this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
  }
  async type(text: string) { for (const ch of text) { await this.send("Input.insertText", { text: ch }); await sleep(55); } }
  key(key: string, code = key, keyCode = 0) {
    return this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode })
      .then(() => this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode }));
  }
}

export async function launch(profile: string, downloads: string) {
  await Deno.remove(profile, { recursive: true }).catch(() => {});
  await Deno.mkdir(join(profile, "Default"), { recursive: true });
  await Deno.mkdir(downloads, { recursive: true });
  await Deno.writeTextFile(join(profile, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: downloads },
    brave: { shields: { advanced_view_enabled: false } },
  }));
  const proc = new Deno.Command(BRAVE, {
    args: ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
      "--disable-features=DisableLoadExtensionCommandLineSwitch,CalculateNativeWinOcclusion", `--load-extension=${EXT}`,
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--autoplay-policy=no-user-gesture-required",
      "--hide-scrollbars", "--force-color-profile=srgb", "--lang=en-US", "about:blank"],
    stdout: "null", stderr: "null",
  }).spawn();
  let port = "";
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(150);
    port = (await Deno.readTextFile(join(profile, "DevToolsActivePort")).catch(() => "")).split("\n")[0];
  }
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const cdp = await CDP.connect(ver.webSocketDebuggerUrl);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, eventsEnabled: true }).catch(() => {});
  // wait for the extension's service worker
  for (let i = 0; i < 60; i++) {
    const { targetInfos } = await cdp.send("Target.getTargets");
    if (targetInfos.some((t: any) => t.url.startsWith(`chrome-extension://${EXT_ID}/`))) break;
    await sleep(250);
  }
  const kill = async () => { try { cdp.close(); } catch { /* */ } try { proc.kill(); } catch { /* */ } await proc.status.catch(() => {}); };
  return { cdp, kill };
}

export async function newPage(cdp: CDP, width: number, height: number, url = "about:blank") {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, width, height });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const p = new Page(cdp, sessionId, targetId, width, height);
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  if (url !== "about:blank") await p.goto(url);
  return p;
}

/** Opens the GrabmOJi panel (popup.html) as a page that shows the tab with the given URL. */
export async function openPanel(cdp: CDP, pageUrl: string, height = 600) {
  const panel = await newPage(cdp, 470, height, `chrome-extension://${EXT_ID}/popup.html?tab=0`);
  const tabId = await panel.eval<number>(`chrome.tabs.query({}).then(ts => ts.find(t => t.url === ${JSON.stringify(pageUrl)})?.id)`);
  if (!tabId) throw new Error("demo tab not found for " + pageUrl);
  await panel.goto(`chrome-extension://${EXT_ID}/popup.html?tab=${tabId}`);
  return { panel, tabId };
}

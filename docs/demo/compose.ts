// Turns recorded timelines into finished clips. The browser renders only the fixed pieces once
// (browser frame, captions, cursor); every frame is layered here in memory and piped to FFmpeg.
import { join } from "jsr:@std/path@1.0.8";
import { decodeBase64 } from "jsr:@std/encoding@1.0.10/base64";
import { PNG } from "npm:pngjs@7.0.0";
import { Buffer } from "node:buffer";
import { DEMO, launch, newPage, Page } from "./lib.ts";

const FPS = 20, W = 960, H = 684, PANEL_X = 482, PANEL_Y = 80, PAGE_Y = 84;
const FFMPEG = Deno.env.get("FFMPEG")!;
const OUT = join(DEMO, "out");
await Deno.mkdir(OUT, { recursive: true });
const scenes = Deno.args.length ? Deno.args : ["01-download", "02-options", "03-download-all", "04-settings", "05-modes"];

type Img = { w: number; h: number; d: Uint8Array };
const decode = (bytes: Uint8Array): Img => { const p = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)); return { w: p.width, h: p.height, d: new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.length) }; };
const readImg = async (path: string) => decode(await Deno.readFile(path));

/** Alpha-blends `src` (or its top `rows` rows) onto the RGBA frame at (x, y); `radius` rounds the corners. */
function blit(dst: Uint8Array, src: Img, x0: number, y0: number, rows = src.h, radius = 0, alpha = 1) {
  for (let y = 0; y < rows; y++) {
    const dy = y0 + y; if (dy < 0 || dy >= H) continue;
    for (let x = 0; x < src.w; x++) {
      const dx = x0 + x; if (dx < 0 || dx >= W) continue;
      if (radius) { // outside a rounded corner?
        const cx = x < radius ? radius - x : x >= src.w - radius ? x - (src.w - radius - 1) : 0;
        const cy = y < radius ? radius - y : y >= rows - radius ? y - (rows - radius - 1) : 0;
        if (cx && cy && cx * cx + cy * cy > radius * radius) continue;
      }
      const s = (y * src.w + x) * 4, d = (dy * W + dx) * 4, a = (src.d[s + 3] / 255) * alpha;
      if (a <= 0) continue;
      dst[d] = src.d[s] * a + dst[d] * (1 - a);
      dst[d + 1] = src.d[s + 1] * a + dst[d + 1] * (1 - a);
      dst[d + 2] = src.d[s + 2] * a + dst[d + 2] * (1 - a);
    }
  }
}
function shade(dst: Uint8Array, x0: number, y0: number, w: number, h: number, a: number, rgb = [0, 0, 0]) {
  for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
    const d = (y * W + x) * 4;
    for (let c = 0; c < 3; c++) dst[d + c] = rgb[c] * a + dst[d + c] * (1 - a);
  }
}
function panelShadow(dst: Uint8Array, h: number) {
  for (let i = 12; i >= 1; i--) shade(dst, PANEL_X - i, PANEL_Y - i + 6, 470 + 2 * i, h + 2 * i, 0.035);
  shade(dst, PANEL_X - 1, PANEL_Y - 1, 472, h + 2, 1, [58, 63, 75]); // 1px border
}
function ring(dst: Uint8Array, cx: number, cy: number, p: number) {
  const r = 11 + 22 * p, a = 1 - p;
  for (let y = Math.floor(cy - r - 3); y <= cy + r + 3; y++) for (let x = Math.floor(cx - r - 3); x <= cx + r + 3; x++) {
    if (x < 0 || y < 0 || x >= W || y >= H) continue;
    const dist = Math.abs(Math.hypot(x - cx, y - cy) - r);
    if (dist > 2.5) continue;
    const k = a * Math.min(1, 2.5 - dist), d = (y * W + x) * 4;
    dst[d] = 255 * k + dst[d] * (1 - k); dst[d + 1] = 210 * k + dst[d + 1] * (1 - k); dst[d + 2] = 63 * k + dst[d + 2] * (1 - k);
  }
}

const lastAt = <T extends { t: number }>(arr: T[], t: number) => { let v: T | undefined; for (const a of arr) { if (a.t <= t) v = a; else break; } return v; };

async function ff(args: string[]) {
  const r = await new Deno.Command(FFMPEG, { args: ["-hide_banner", "-loglevel", "error", "-y", ...args] }).output();
  if (!r.success) throw new Error("ffmpeg failed: " + new TextDecoder().decode(r.stderr));
}

// ---------- render the fixed pieces with the browser (a handful of screenshots) ----------
const { cdp, kill } = await launch(join(DEMO, "profile-stage"), join(DEMO, "downloads", "_stage"));
let stage: Page;
const shotImg = async (clip?: { x: number; y: number; width: number; height: number }) =>
  decode(decodeBase64((await stage.send("Page.captureScreenshot", { format: "png", clip: clip && { ...clip, scale: 1 } })).data));
const assets = new Map<string, Img>();
try {
  stage = await newPage(cdp, W, H, "http://127.0.0.1:8765/stage.html");
  await stage.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  const tls = new Map<string, any>();
  for (const name of scenes) tls.set(name, JSON.parse(await Deno.readTextFile(join(DEMO, "site", "_frames", name, "timeline.json"))));
  const blank = { page: null, panel: null, cursor: null, ring: null, caption: null };
  for (const [name, tl] of tls) {
    for (const hover of [false, true]) {
      await stage.eval(`show(${JSON.stringify({ ...blank, title: tl.meta.title, url: tl.meta.url, hoverExt: hover })})`);
      assets.set(`bg:${name}:${hover}`, await shotImg({ x: 0, y: 0, width: W, height: PAGE_Y }));
    }
    for (const c of tl.captions) {
      if (assets.has(`cap:${c.html}`)) continue;
      await stage.eval(`(document.documentElement.classList.add('clear'), show(${JSON.stringify({ ...blank, title: "", url: "", caption: c.html })}))`);
      const r = await stage.eval<any>("(() => { const b = document.getElementById('caption').getBoundingClientRect(); return { x: Math.floor(b.x) - 2, y: Math.floor(b.y) - 2, width: Math.ceil(b.width) + 4, height: Math.ceil(b.height) + 4 }; })()");
      const img = await shotImg(r);
      assets.set(`cap:${c.html}`, img);
      assets.set(`capxy:${c.html}`, { w: r.x, h: r.y, d: new Uint8Array() }); // position
      await stage.eval("document.documentElement.classList.remove('clear')");
    }
  }
  for (const down of [false, true]) {
    await stage.eval(`(document.documentElement.classList.add('clear'), show(${JSON.stringify({ ...blank, title: "", url: "", cursor: { x: 100, y: 100, down } })}))`);
    assets.set(`cursor:${down}`, await shotImg({ x: 90, y: 90, width: 34, height: 40 }));
  }
} finally {
  await kill();
}

// ---------- compose every frame and pipe raw RGBA into FFmpeg ----------
for (const name of scenes) {
  const t0 = performance.now();
  const dir = join(DEMO, "site", "_frames", name);
  const tl = JSON.parse(await Deno.readTextFile(join(dir, "timeline.json")));
  const cache = new Map<string, Img>();
  const get = async (f: string) => { let i = cache.get(f); if (!i) { i = await readImg(join(dir, f)); cache.set(f, i); if (cache.size > 40) cache.delete(cache.keys().next().value!); } return i; };
  const lossless = join(OUT, `${name}.mkv`);
  const proc = new Deno.Command(FFMPEG, {
    args: ["-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "-", "-c:v", "ffv1", lossless],
    stdin: "piped",
  }).spawn();
  const writer = proc.stdin.getWriter();
  const total = Math.ceil(tl.meta.duration * FPS);
  const frame = new Uint8Array(W * H * 4);
  for (let i = 0; i < total; i++) {
    const t = i / FPS;
    frame.fill(255);
    const hover = lastAt(tl.hoverExt, t)?.on ?? false;
    const pstate = lastAt(tl.panelLog, t) ?? tl.panelLog[0];
    blit(frame, assets.get(`bg:${name}:${hover || !!pstate?.open}`)!, 0, 0);
    const pageFr = lastAt(tl.pageFrames, t) ?? tl.pageFrames[0];
    blit(frame, await get(pageFr.file), 0, PAGE_Y);
    if (pstate?.open) {
      const pf = lastAt(tl.panelFrames, t) ?? tl.panelFrames[0];
      const img = await get(pf.file);
      const h = Math.min(pstate.h, img.h);
      panelShadow(frame, h);
      blit(frame, img, PANEL_X, PANEL_Y, h, 10);
    }
    const cap = lastAt(tl.captions, t);
    if (cap) { const xy = assets.get(`capxy:${cap.html}`)!; const age = t - cap.t; blit(frame, assets.get(`cap:${cap.html}`)!, xy.w, xy.h, undefined, 0, Math.min(1, age / 0.25)); }
    const r = lastAt(tl.rings, t);
    if (r && t - r.t < 0.45) ring(frame, r.x, r.y, (t - r.t) / 0.45);
    const cs = tl.cursor;
    let k = 0; while (k + 1 < cs.length && cs[k + 1].t <= t) k++;
    const a = cs[k], b = cs[k + 1];
    const f = b && b.t > a.t ? Math.min(1, (t - a.t) / (b.t - a.t)) : 0;
    const cx = b ? a.x + (b.x - a.x) * f : a.x, cy = b ? a.y + (b.y - a.y) * f : a.y;
    blit(frame, assets.get(`cursor:${!!a.down}`)!, Math.round(cx) - 10, Math.round(cy) - 10);
    await writer.write(frame);
  }
  await writer.close();
  if (!(await proc.status).success) throw new Error("ffmpeg (compose) failed for " + name);

  const mp4 = join(OUT, `${name}.mp4`), gif = join(OUT, `${name}.gif`), pal = join(OUT, `${name}-palette.png`);
  await ff(["-i", lossless, "-vf", "tpad=stop_mode=clone:stop_duration=1.5,format=yuv420p", "-c:v", "libx264", "-crf", "18", "-preset", "slow", "-r", String(FPS), "-movflags", "+faststart", mp4]);
  await ff(["-i", lossless, "-vf", "fps=12,scale=860:-1:flags=lanczos,palettegen=stats_mode=diff:max_colors=200", pal]);
  await ff(["-i", lossless, "-i", pal, "-lavfi", "fps=12,scale=860:-1:flags=lanczos,tpad=stop_mode=clone:stop_duration=1.5[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle", gif]);
  const mb = (p: string) => (Deno.statSync(p).size / 1e6).toFixed(1) + " MB";
  console.log(`${name}: ${total} frames in ${((performance.now() - t0) / 1000).toFixed(0)}s → gif ${mb(gif)}, mp4 ${mb(mp4)}`);
}

if (!Deno.args.length) { // the full walkthrough only on a full run, so a partial redo can't shorten it
  const list = join(OUT, "list.txt");
  await Deno.writeTextFile(list, scenes.map((s) => `file '${join(OUT, s + ".mp4").replaceAll("\\", "/")}'`).join("\n"));
  await ff(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", join(OUT, "grabmoji-walkthrough.mp4")]);
  console.log("walkthrough:", (Deno.statSync(join(OUT, "grabmoji-walkthrough.mp4")).size / 1e6).toFixed(1), "MB");
}

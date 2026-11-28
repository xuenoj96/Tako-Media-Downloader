// Native messaging host: lets the GrabmOJi extension run yt-dlp (and ffmpeg for .ts -> .mp4).
// Chrome starts this through host.bat and talks to it over stdin/stdout:
// each message is a 4-byte little-endian length followed by that many bytes of JSON.
// Chrome starts a separate copy of this helper for every connection, so several can run at once.
//
// In:  {action: "version"}                                     -> helper / yt-dlp / ffmpeg / JS runtime status
//      {action: "update"}                                      -> runs "yt-dlp -U"
//      {action: "info", url, cookies?, playlist?}              -> title, duration, thumbnail, qualities, sizes
//                                                                 (playlist: title and number of videos)
//      {action: "download", url, format, name?, referer?, cookies?, options?}
//                                                              -> progress / status / done
//          format:  {kind: "video"|"audio", container, height}   container "keep" (audio): no conversion
//          options: {subs, subLangs, thumbnail, sponsorblock, section: {start, end}, subfolder, playlist}
//          cookies: chrome.cookies.Cookie[] for the site, used for logged-in pages
//      {action: "cancel"}                                      -> stops yt-dlp / ffmpeg and everything they started
//      {action: "remux", path}                                 -> copies a .ts download into a seekable .mp4
//      {action: "reveal", path}                                -> shows a file in Explorer
// Out: {type: "version", ...} | {type: "update", ok, text} | {type: "info", ok, info?, error?}
//      | {type: "progress", percent, speed, eta, phase, index?, count?} | {type: "status", text}
//      | {type: "done", ok, file?, error?, warning?} | {type: "remux", ok, file?, error?, cancelled?}

const HELPER_VERSION = "0.8.0";
const cfg = JSON.parse(await Deno.readTextFile(new URL("./config.json", import.meta.url)));
const TASKKILL = "C:\\Windows\\System32\\taskkill.exe";
const EXPLORER = "C:\\Windows\\explorer.exe";
const ENV = { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };
// yt-dlp needs a JavaScript runtime for YouTube; name Deno explicitly so it's found even when Chrome's PATH is short.
const JS_RUNTIME = cfg.deno ? ["--js-runtimes", `deno:${cfg.deno}`] : [];
// yt-dlp writes in the Windows code page unless told otherwise, which garbles non-English titles and file paths.
const UTF8 = ["--encoding", "utf-8"];

// config.json holds the tools' real paths inside WinGet's folders, and an FFmpeg upgrade moves FFmpeg to a new
// version folder. Say so plainly instead of failing somewhere deep inside yt-dlp.
const moved = (tool: string) => `${tool} isn't where it was when the helper was installed (probably updated) — run native\\install.ps1 again, then reload GrabmOJi.`;
function spawnTool(path: string, tool: string, opts: Deno.CommandOptions) {
  try { return new Deno.Command(path, opts).spawn(); } catch { throw new Error(moved(tool)); }
}
async function ffmpegRuns() {
  if (!cfg.ffmpeg) return false;
  try { return (await new Deno.Command(cfg.ffmpeg, { args: ["-version"], stdin: "null", stdout: "null", stderr: "null" }).output()).success; }
  catch { return false; }
}

// ---------- framing ----------
async function readExact(n: number): Promise<Uint8Array | null> {
  const buf = new Uint8Array(n);
  let off = 0;
  while (off < n) {
    const r = await Deno.stdin.read(buf.subarray(off));
    if (r === null) return null;
    off += r;
  }
  return buf;
}

async function readMessage(): Promise<any | null> {
  const head = await readExact(4);
  if (!head) return null;
  const len = new DataView(head.buffer).getUint32(0, true);
  const body = await readExact(len);
  return body ? JSON.parse(new TextDecoder().decode(body)) : null;
}

let writing = Promise.resolve();
function send(msg: unknown) {
  const body = new TextEncoder().encode(JSON.stringify(msg));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, true);
  out.set(body, 4);
  writing = writing.then(async () => {
    let off = 0;
    while (off < out.length) off += await Deno.stdout.write(out.subarray(off));
  }).catch(() => { /* Chrome closed the pipe; nothing left to tell it */ });
}

// A stray failure must never kill the helper while yt-dlp runs (it would leave yt-dlp orphaned).
globalThis.addEventListener("unhandledrejection", e => e.preventDefault());

async function* lines(stream: ReadableStream<Uint8Array>) {
  let rest = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    rest += chunk;
    const parts = rest.split(/\r?\n/);
    rest = parts.pop()!;
    yield* parts;
  }
  if (rest) yield rest;
}

const isHttp = (u: unknown) => typeof u === "string" && /^https?:\/\//i.test(u);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const lastError = (stderr: string) => stderr.split(/\r?\n/).filter(l => l.startsWith("ERROR")).at(-1)?.replace(/^ERROR:\s*/, "");

// ---------- format choice -> yt-dlp arguments ----------
type Format = { kind?: "video" | "audio"; container?: string; height?: number };
type Options = {
  subs?: boolean; subLangs?: string; thumbnail?: boolean; sponsorblock?: boolean;
  section?: { start?: string; end?: string }; subfolder?: string; playlist?: boolean;
};

// Resolution first, then the codec that suits the container. (Filtering on the codec first would cap
// YouTube at 1080p, the highest it offers in H.264; 1440p and 4K come as VP9/AV1, which MP4 can hold too.)
function formatArgs(f: Format = {}): string[] {
  if (f.kind === "audio") {
    if (f.container === "keep") return ["-f", "ba/b"];  // already an audio file (FLAC, WAV, …): no re-encoding
    return f.container === "m4a"
      ? ["-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a"]
      : ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"];
  }
  const h = Number(f.height) > 0 ? Number(f.height) : 0;
  const cap = h ? `[height<=${h}]` : "";
  const res = h ? `res:${h}` : "res";
  if (f.container === "webm") {
    return ["-f", `bv*${cap}+ba/b${cap}/bv*+ba/b`, "-S", `${res},vcodec:vp9,acodec:opus`, "--merge-output-format", "webm/mkv"];
  }
  return ["-f", `bv*${cap}+ba/b${cap}/bv*+ba/b`, "-S", `${res},vcodec:h264,acodec:aac`, "--merge-output-format", "mp4", "--remux-video", "mp4"];
}

const TIME = /^(\d{1,3}:)?(\d{1,2}:)?\d{1,2}(\.\d+)?$/;
// Subtitle languages as yt-dlp patterns, e.g. "en.*,de". Not "all": YouTube offers dozens of tracks and
// fetching every one of them gets rate-limited (HTTP 429).
const LANGS = /^[A-Za-z0-9.*,_-]{1,100}$/;
function optionArgs(f: Format = {}, o: Options = {}): string[] {
  const out: string[] = [];
  const s = o.section;
  const hasSection = !!(s && (TIME.test(s.start || "") || TIME.test(s.end || "")));
  if (hasSection) {
    const start = TIME.test(s!.start || "") ? s!.start : "0";
    const end = TIME.test(s!.end || "") ? s!.end : "inf";
    out.push("--download-sections", `*${start}-${end}`);
  }
  if (o.subs && f.kind !== "audio") {
    const langs = LANGS.test(o.subLangs || "") ? o.subLangs! : "en.*";
    out.push("--embed-subs", "--sub-langs", `${langs},-live_chat`, "--sleep-subtitles", "1");
  }
  if (o.thumbnail && f.container !== "webm" && f.container !== "keep") out.push("--embed-thumbnail", "--embed-metadata");
  // SponsorBlock works on YouTube video and audio (MP3/M4A); skip when cutting a manual section (timestamps wouldn't align).
  if (o.sponsorblock && !hasSection && f.container !== "keep") out.push("--sponsorblock-remove", "sponsor");
  return out;
}

// ---------- file names and folders ----------
// Same rules as the extension: Windows-safe characters, no device names (CON, NUL, COM1…), no leading or
// trailing dots/spaces, and never cut in the middle of a character. The limit counts UTF-16 units, which is
// what Windows counts (255 per name): an emoji is two, so 150 emoji would not fit even though they're "150".
function fitUnits(s: string, max: number) {
  let out = "";
  for (const ch of s) { if (out.length + ch.length > max) break; out += ch; }
  return out;
}
function safeBase(name: string, max = 150) {
  let n = String(name).normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff0-\uffff]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
  n = fitUnits(n, max).replace(/^[\s.~]+|[\s.]+$/g, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)$/i.test(n)) n = `_${n}`;
  return n || "video";
}

// An optional subfolder inside the download folder ("Videos" or "Videos\Courses"): every part made safe,
// no "..", at most three levels.
function outDirFor(subfolder: unknown) {
  if (typeof subfolder !== "string" || !subfolder.trim()) return cfg.outDir;
  const parts = subfolder.split(/[\\/]+/).map(p => p.trim()).filter(p => p && p !== "." && p !== "..").slice(0, 3).map(p => safeBase(p, 60));
  return parts.length ? `${cfg.outDir}\\${parts.join("\\")}` : cfg.outDir;
}

// Never hand back an older file that happens to have the same name (e.g. the 1080p copy when 4K was asked for):
// pick "name (1)", "name (2)", … like Chrome does. Needs read access to the download folder; without it, the
// name is used as is.
const FINAL_EXTS = ["mp4", "webm", "mkv", "mp3", "m4a", "opus", "ogg", "flac", "wav", "mov", "aac"];
const exists = async (p: string) => { try { await Deno.stat(p); return true; } catch (e) { if (e instanceof Deno.errors.NotFound) return false; throw e; } };
async function freeBase(base: string, dir: string) {
  try {
    for (let n = 0; n < 1000; n++) {
      const b = n ? `${base} (${n})` : base;
      let taken = false;
      for (const ext of FINAL_EXTS) if (await exists(`${dir}\\${b}.${ext}`)) { taken = true; break; }
      if (!taken) return b;
    }
  } catch { /* no permission to look: keep the name */ }
  return base;
}

async function outputTemplate(name: unknown, dir: string, playlist: boolean): Promise<string> {
  const esc = (s: string) => s.replace(/%/g, "%%");
  if (playlist) {
    // A folder per playlist, numbered files inside. Videos already there are skipped, so a stopped playlist resumes.
    const folder = typeof name === "string" && name.trim() ? esc(safeBase(name, 80)) : "%(playlist_title).80B";
    return `${folder}/%(playlist_index)03d - %(title).120B.%(ext)s`;
  }
  if (typeof name !== "string" || !name.trim()) return "%(title).150B [%(id)s].%(ext)s";
  return `${esc(await freeBase(safeBase(name), dir))}.%(ext)s`;
}

// ---------- browser cookies -> temporary Netscape cookie file ----------
// The extension sends the site's cookies from Chrome (yt-dlp can't read Chrome's encrypted store itself).
// Each run writes its own file in native\cookies and deletes it when yt-dlp is done.
type Cookie = { domain: string; hostOnly?: boolean; path?: string; secure?: boolean; expirationDate?: number; name: string; value: string; httpOnly?: boolean };
const COOKIE_DIR = new URL("./cookies/", import.meta.url);
const activeJars = new Set<string>();

async function cookieFile(cookies: unknown): Promise<string | null> {
  if (!Array.isArray(cookies) || !cookies.length) return null;
  const clean = (s: unknown) => String(s ?? "").replace(/[\t\r\n]/g, "");
  const rows = (cookies as Cookie[]).filter(c => c && c.name && c.domain).map(c => {
    const domain = clean(c.hostOnly ? c.domain.replace(/^\./, "") : (c.domain.startsWith(".") ? c.domain : "." + c.domain));
    return [(c.httpOnly ? "#HttpOnly_" : "") + domain, c.hostOnly ? "FALSE" : "TRUE", clean(c.path || "/"),
      c.secure ? "TRUE" : "FALSE", String(Math.floor(c.expirationDate || 0)), clean(c.name), clean(c.value)].join("\t");
  });
  await Deno.mkdir(COOKIE_DIR, { recursive: true });
  const file = new URL(`${crypto.randomUUID()}.txt`, COOKIE_DIR);
  await Deno.writeTextFile(file, "# Netscape HTTP Cookie File\n" + rows.join("\n") + "\n");
  const path = decodeURIComponent(file.pathname.replace(/^\//, "")).replace(/\//g, "\\");
  activeJars.add(path);
  return path;
}
const dropFile = (p: string | null) => {
  if (!p) return Promise.resolve();
  activeJars.delete(p);
  return Deno.remove(p).catch(() => {});
};

// Files from runs that were killed before they could clean up. Other helpers may be running right now
// with their own cookie files, so only files older than 6 hours are removed.
async function sweepOldCookies() {
  try {
    for await (const f of Deno.readDir(COOKIE_DIR)) {
      if (!f.name.endsWith(".txt")) continue;
      const p = new URL(f.name, COOKIE_DIR);
      const st = await Deno.stat(p).catch(() => null);
      if (st?.mtime && Date.now() - st.mtime.getTime() > 6 * 3600_000) await Deno.remove(p).catch(() => {});
    }
  } catch { /* no folder yet */ }
}

// ---------- yt-dlp ----------
let child = null as Deno.ChildProcess | null;       // yt-dlp
let remuxChild = null as Deno.ChildProcess | null;  // ffmpeg (.ts -> .mp4)
let infoChild = null as Deno.ChildProcess | null;   // yt-dlp -J (reading a page's details)
let disconnected = false;                          // Chrome closed the connection: start nothing new
let cancelled = false;

// Rough download sizes per quality, from what yt-dlp reports (exact size, approximate size, or bitrate × length).
function sizesOf(j: any, heights: number[]) {
  const fmts: any[] = j.formats || [];
  const sz = (f: any) => f.filesize || f.filesize_approx || (f.tbr && j.duration ? f.tbr * 125 * j.duration : 0);
  const isVideo = (f: any) => f.vcodec && f.vcodec !== "none";
  const audioOnly = fmts.filter(f => f.acodec && f.acodec !== "none" && !isVideo(f));
  const audio = Math.max(0, ...audioOnly.map(sz));
  const sizes: Record<string, number> = {};
  for (const h of heights) {
    const vids = fmts.filter(f => isVideo(f) && f.height === h);
    const h264 = vids.filter(f => /^avc1/.test(f.vcodec));
    const pool = h264.length ? h264 : vids;               // what the MP4 choice would take
    const best = pool.reduce((a, f) => (sz(f) > sz(a) ? f : a), pool[0]);
    if (!best || !sz(best)) continue;
    const muxed = best.acodec && best.acodec !== "none";
    sizes[h] = Math.round(sz(best) + (muxed ? 0 : audio));
  }
  return { sizes, audioSize: Math.round(audio) };
}

async function info(url: string, cookies?: unknown, playlist = false) {
  if (!isHttp(url)) return send({ type: "info", ok: false, error: "Only http(s) links are supported" });
  const jar = await cookieFile(cookies);
  const args = playlist
    ? ["-J", "--flat-playlist", "--yes-playlist", "--no-warnings"]
    : ["-J", "--no-playlist", "--no-warnings"];
  // Tracked (not a plain .output()) so a closed connection or "cancel" can stop it; stdin "null" so yt-dlp
  // never reads Chrome's messages.
  if (disconnected) return dropFile(jar); // the extension went away while the cookie file was being written
  cancelled = false;
  infoChild = spawnTool(cfg.ytdlp, "yt-dlp", {
    args: [...args, ...UTF8, ...JS_RUNTIME, ...(jar ? ["--cookies", jar] : []), "--", url], stdin: "null", stdout: "piped", stderr: "piped", env: ENV,
  });
  const r = await infoChild.output().finally(() => { infoChild = null; return dropFile(jar); });
  if (cancelled) return; // nobody is waiting for the answer any more
  if (r.code !== 0) return send({ type: "info", ok: false, error: lastError(decode(r.stderr)) || "yt-dlp could not read this page" });
  const j = JSON.parse(decode(r.stdout));
  if (playlist) {
    const count = j.playlist_count || (j.entries || []).length || 0;
    const thumb = j.thumbnails?.at?.(-1)?.url || j.entries?.[0]?.thumbnails?.at?.(-1)?.url || "";
    return send({ type: "info", ok: true, info: { title: j.title, count, thumbnail: thumb, uploader: j.uploader || j.channel || "", url: j.webpage_url || url, playlist: true } });
  }
  const heights = [...new Set<number>((j.formats || [])
    .filter((f: any) => f.vcodec && f.vcodec !== "none" && f.height)
    .map((f: any) => f.height))].sort((a, b) => b - a);
  send({
    type: "info", ok: true,
    info: {
      title: j.title, duration: j.duration || 0, thumbnail: j.thumbnail || "",
      site: j.extractor_key || "", url: j.webpage_url || url, isLive: !!j.is_live,
      heights, hasVideo: heights.length > 0 || (j.vcodec && j.vcodec !== "none"),
      ...sizesOf(j, heights),
    },
  });
}

async function download({ url, format, name, referer, cookies, options = {} }: { url: string; format?: Format; name?: string; referer?: string; cookies?: unknown; options?: Options }) {
  if (!isHttp(url)) return send({ type: "done", ok: false, error: "Only http(s) links are supported" });
  if (child) return send({ type: "done", ok: false, error: "A download is already running" });
  // Merging video and audio (nearly every YouTube download) and converting audio need FFmpeg.
  if (!(await ffmpegRuns())) return send({ type: "done", ok: false, error: moved("FFmpeg") });

  const playlist = !!options.playlist;
  // No line breaks in a header value (they would start a new header).
  const ref = typeof referer === "string" ? referer.replace(/[\r\n]/g, "") : undefined;
  let refOrigin = "";
  if (isHttp(ref)) { try { refOrigin = new URL(ref!).origin; } catch { /* ignore malformed referer */ } }
  const dir = outDirFor(options.subfolder);
  const jar = await cookieFile(cookies);
  try {
    const outTpl = await outputTemplate(name, dir, playlist);
    if (disconnected) return; // Chrome closed the connection while preparing: don't orphan yt-dlp
    const args = [
      ...UTF8,
      ...JS_RUNTIME,
      ...(jar ? ["--cookies", jar] : []),
      ...formatArgs(format),
      ...optionArgs(format, options),
      ...(playlist ? ["--yes-playlist", "--ignore-errors"] : ["--no-playlist"]),
      "--newline", "--progress", "--color", "never", "--no-warnings",
      // Ride out flaky or rate-limiting hosts instead of giving up after a few quick tries.
      "--retries", "15", "--fragment-retries", "30", "--file-access-retries", "10", "--socket-timeout", "45",
      "--retry-sleep", "http:exp=1:30", "--retry-sleep", "fragment:exp=1:30",
      "--ffmpeg-location", cfg.ffmpeg,
      "-P", dir,
      "-o", outTpl,
      "--progress-template", "download:PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.vcodec)s|%(info.playlist_index)s|%(info.n_entries)s",
      "--progress-template", "postprocess:POST|%(progress.status)s|%(progress.postprocessor)s",
      "--print", "after_move:FILE|%(filepath)s",
      // Look like the page's own player: Referer and Origin of the page the video was found on.
      ...(refOrigin ? ["--add-headers", `Referer:${ref}`, "--add-headers", `Origin:${refOrigin}`] : []),
      "--", url, // "--" so a URL can never be read as an option
    ];

    cancelled = false;
    child = spawnTool(cfg.ytdlp, "yt-dlp", { args, stdin: "null", stdout: "piped", stderr: "piped", env: ENV });

    const files: string[] = [];
    const errors: string[] = [];
    const out = (async () => {
      for await (const line of lines(child!.stdout)) {
        if (line.startsWith("PROG|")) {
          const [, percent, speed, eta, vcodec, index, count] = line.split("|").map(s => s.trim());
          const n = (s: string) => (/^\d+$/.test(s) ? Number(s) : undefined);
          send({ type: "progress", percent: parseFloat(percent) || 0, speed, eta, phase: vcodec === "none" ? "audio" : "video", index: n(index), count: n(count) });
        } else if (line.startsWith("POST|")) {
          const pp = line.split("|")[2] || "";
          send({ type: "status", text: /Merger/i.test(pp) ? "Merging video and audio…" : /ExtractAudio/i.test(pp) ? "Converting audio…"
            : /EmbedSubtitle/i.test(pp) ? "Adding subtitles…" : /EmbedThumbnail|Metadata/i.test(pp) ? "Adding cover art and details…"
            : /SponsorBlock|ModifyChapters/i.test(pp) ? "Cutting out sponsor segments…" : "Finishing…" });
        } else if (line.startsWith("FILE|")) {
          files.push(line.slice(5));
        }
      }
    })();
    const err = (async () => {
      for await (const line of lines(child!.stderr)) if (line.startsWith("ERROR")) errors.push(line.replace(/^ERROR:\s*/, ""));
    })();

    const { code } = await child.status;
    await Promise.all([out, err]);
    if (cancelled) return send({ type: "done", ok: false, cancelled: true, error: "Cancelled" });
    if (code === 0) return send({ type: "done", ok: true, file: files.at(-1) || "" });
    // A playlist with a few unavailable videos (private, removed, region-locked) still counts as done.
    if (playlist && files.length) {
      return send({ type: "done", ok: true, file: files.at(-1), warning: `${errors.length} video${errors.length === 1 ? "" : "s"} couldn’t be downloaded` });
    }
    send({ type: "done", ok: false, error: errors.at(-1) || `yt-dlp exited with code ${code}` });
  } finally {
    child = null;
    await dropFile(jar);
  }
}

// yt-dlp.exe starts a second copy of itself (and ffmpeg); kill the whole tree, not just the first process.
const killTree = (p: Deno.ChildProcess) => new Deno.Command(TASKKILL, { args: ["/PID", String(p.pid), "/T", "/F"], stdout: "null", stderr: "null" }).output()
  .catch(() => { try { p.kill(); } catch { /* already gone */ } });
async function cancel() {
  if (!child && !remuxChild && !infoChild) return;
  cancelled = true;
  await Promise.all([child && killTree(child), remuxChild && killTree(remuxChild), infoChild && killTree(infoChild)]);
}

// ---------- status / update ----------
async function version() {
  // async + try: a missing program makes output() throw right away, not reject.
  const run = async (cmd: string, args: string[]) => {
    try { return decode((await new Deno.Command(cmd, { args, stdout: "piped", stderr: "null", env: ENV }).output()).stdout).split(/\r?\n/)[0].trim(); }
    catch { return ""; }
  };
  const [ytdlp, ffmpeg] = await Promise.all([run(cfg.ytdlp, ["--version"]), cfg.ffmpeg ? run(cfg.ffmpeg, ["-version"]) : Promise.resolve("")]);
  const problem = !ytdlp ? moved("yt-dlp") : cfg.ffmpeg && !ffmpeg ? moved("FFmpeg") : "";
  send({ type: "version", helper: HELPER_VERSION, version: ytdlp, ffmpeg: ffmpeg.replace(/^ffmpeg version (\S+).*/, "$1"), jsRuntime: cfg.deno ? "deno" : "", problem });
}

async function update() {
  const r = await new Deno.Command(cfg.ytdlp, { args: ["-U"], stdout: "piped", stderr: "piped", env: ENV }).output().catch(e => ({ code: 1, stdout: new Uint8Array(), stderr: new TextEncoder().encode(String(e)) }));
  const text = (decode(r.stdout) + "\n" + decode(r.stderr)).split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-3).join(" · ");
  const ok = r.code === 0;
  // yt-dlp can't always update itself (e.g. no write access to its folder); winget always can.
  send({ type: "update", ok, text: (text || (ok ? "Up to date" : "Update failed")) + (ok ? "" : " — if it keeps failing, run “winget upgrade yt-dlp.yt-dlp” in PowerShell") });
}

// ---------- .ts -> .mp4 ----------
// HLS streams in MPEG-TS form are saved as .ts, which many players can't seek in. ffmpeg copies the same
// video and audio into an .mp4 (no re-encoding, no quality change). The extension deletes the .ts afterwards.
// Runs in the background so "cancel" can stop it; a cancelled or failed conversion removes its half-written .mp4.
async function remux(path: unknown) {
  if (typeof path !== "string" || !/^[a-z]:\\/i.test(path) || !/\.ts$/i.test(path) || path.includes('"')) {
    return send({ type: "remux", ok: false, error: "Not a .ts file" });
  }
  if (!cfg.ffmpeg) return send({ type: "remux", ok: false, error: "ffmpeg isn't set up — re-run native\\install.ps1" });
  if (remuxChild || child) return send({ type: "remux", ok: false, error: "This helper is busy" });
  cancelled = false;
  const base = path.slice(0, -3);
  for (let n = 0; n < 50; n++) {
    const target = `${base}${n ? ` (${n})` : ""}.mp4`;
    // ffmpeg -n exits with code 0 even when it refuses to overwrite, so look first (where we may) and read what it says.
    if (await exists(target).catch(() => false)) continue;
    if (disconnected) return;
    remuxChild = spawnTool(cfg.ffmpeg, "FFmpeg", {
      args: ["-hide_banner", "-loglevel", "error", "-n", "-i", path, "-map", "0:v?", "-map", "0:a?", "-c", "copy", "-movflags", "+faststart", target],
      stdin: "null", stdout: "null", stderr: "piped",
    });
    const [{ code }, errBytes] = await Promise.all([remuxChild.status, new Response(remuxChild.stderr).arrayBuffer()]);
    remuxChild = null;
    const err = decode(new Uint8Array(errBytes));
    if (/already exists/i.test(err)) continue;
    const discard = () => Deno.remove(target).catch(() => {});
    if (cancelled) { await discard(); return send({ type: "remux", ok: false, cancelled: true, error: "Cancelled" }); }
    if (code === 0 && !/Error opening output|Conversion failed/i.test(err)) {
      // Make sure something was really written (when the folder is one we may look into).
      const st = await Deno.stat(target).catch(e => e instanceof Deno.errors.NotFound ? null : "unknown");
      if (st === null || (typeof st === "object" && st.size === 0)) { await discard(); return send({ type: "remux", ok: false, error: "ffmpeg wrote nothing" }); }
      return send({ type: "remux", ok: true, file: target });
    }
    await discard();
    return send({ type: "remux", ok: false, error: err.split(/\r?\n/).filter(Boolean).at(-1) || "ffmpeg failed" });
  }
  send({ type: "remux", ok: false, error: "No free file name" });
}

async function reveal(path: unknown) {
  if (typeof path !== "string" || !/^[a-z]:\\/i.test(path) || path.includes('"')) return;
  await new Deno.Command(EXPLORER, { args: [`/select,"${path}"`], windowsRawArguments: true }).output().catch(() => {});
}

// ---------- main loop ----------
sweepOldCookies(); // in the background; never touches the files of runs in progress

while (true) {
  const msg = await readMessage();
  if (!msg) break; // Chrome closed the connection
  const guard = (p: Promise<unknown>, type: string) => p.catch(e => send({ type, ok: false, error: String(e?.message || e) }));
  if (msg.action === "version") await guard(version(), "version");
  else if (msg.action === "update") await guard(update(), "update");
  // In the background, so a closed connection (the extension no longer needs it) is noticed and stops yt-dlp.
  else if (msg.action === "info") guard(info(msg.url, msg.cookies, !!msg.playlist), "info");
  else if (msg.action === "download") {
    // In the background so "cancel" can still be read.
    download(msg).catch(e => { child = null; send({ type: "done", ok: false, error: String(e?.message || e) }); });
  } else if (msg.action === "remux") {
    guard(remux(msg.path), "remux").finally(() => { remuxChild = null; }); // background, so "cancel" works
  } else if (msg.action === "cancel") await cancel();
  else if (msg.action === "reveal") await reveal(msg.path);
}
disconnected = true;
await cancel();
await Promise.all([...activeJars].map(dropFile));
await writing;

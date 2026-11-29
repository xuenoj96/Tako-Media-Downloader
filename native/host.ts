// Native messaging host: lets the Tako extension run yt-dlp and ffmpeg on Windows, macOS, and Linux.
// The browser starts this through host.bat (Windows) or host.sh (macOS/Linux) and talks over stdin/stdout:
// each message is a 4-byte little-endian length followed by that many bytes of JSON.
// A separate copy of this helper runs for every connection, so several downloads can run at once.
//
// In:  {action: "version"}                                     -> helper / yt-dlp / ffmpeg / JS runtime status
//      {action: "update"}                                      -> runs "yt-dlp -U"
//      {action: "info", url, cookies?, playlist?}              -> title, duration, thumbnail, qualities, sizes
//                                                                 (playlist: title, count, entries[])
//      {action: "download", url, format, name?, referer?, cookies?, options?}
//                                                              -> progress / status / done
//          format:  {kind: "video"|"audio", container, height}   container "keep" (audio): no conversion
//          options: {subs, subLangs, thumbnail, metadata, sponsorblock, section: {start, end},
//                    subfolder, playlist, playlistItems, archive}
//          cookies: chrome.cookies.Cookie[] for the site, used for logged-in pages
//      {action: "cancel"}                                      -> stops yt-dlp / ffmpeg and everything they started
//      {action: "remux", path}                                 -> copies a .ts download into a seekable .mp4
//      {action: "postprocess", path, format?, section?}        -> converts/trims a browser-downloaded media file via ffmpeg
//      {action: "reveal", path}                                -> shows a file in Explorer / Finder / file manager

export const HELPER_VERSION = "0.9.0";
export const IS_WIN = Deno.build.os === "windows";
export const IS_MAC = Deno.build.os === "darwin";
export const SEP = IS_WIN ? "\\" : "/";

type HostConfig = { ytdlp: string; ffmpeg: string; deno: string; outDir: string; pkill?: string; opener?: string };
let cfg: HostConfig = { ytdlp: "yt-dlp", ffmpeg: "ffmpeg", deno: "", outDir: "." };

const TASKKILL = "C:\\Windows\\System32\\taskkill.exe";
const EXPLORER = "C:\\Windows\\explorer.exe";
const ENV = { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };
// yt-dlp writes in the Windows code page unless told otherwise, which garbles non-English titles and file paths.
const UTF8 = ["--encoding", "utf-8"];

const INSTALL_CMD = IS_WIN ? "native\\install.ps1" : "./native/install.sh";
const UPGRADE_HINT = IS_WIN
  ? "run “winget upgrade yt-dlp.yt-dlp” in PowerShell"
  : IS_MAC
  ? "run “brew upgrade yt-dlp” in Terminal"
  : "upgrade yt-dlp with your package manager";

export const moved = (tool: string) =>
  `${tool} isn't where it was when the helper was installed (probably updated) — run ${INSTALL_CMD} again, then reload Tako.`;

// yt-dlp needs a JavaScript runtime for YouTube; name Deno explicitly so it's found even when the browser's PATH is short.
function jsRuntimeArgs(): string[] {
  return cfg.deno ? ["--js-runtimes", `deno:${cfg.deno}`] : [];
}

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
  }).catch(() => { /* browser closed the pipe */ });
}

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

export const isHttp = (u: unknown) => typeof u === "string" && /^https?:\/\//i.test(u);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
export const lastError = (stderr: string) => stderr.split(/\r?\n/).filter(l => l.startsWith("ERROR")).at(-1)?.replace(/^ERROR:\s*/, "");

// Converts a file: URL to a native path on Windows ("C:\...") and POSIX ("/...").
export function urlToPath(u: URL, win = IS_WIN): string {
  if (win) return decodeURIComponent(u.pathname.replace(/^\//, "")).replace(/\//g, "\\");
  return decodeURIComponent(u.pathname);
}

export function isValidLocalPath(p: unknown, win = IS_WIN): p is string {
  if (typeof p !== "string" || !p || p.includes('"') || p.includes("\0")) return false;
  return win ? /^[a-z]:\\/i.test(p) : p.startsWith("/");
}

// ---------- format choice -> yt-dlp arguments ----------
export type Format = { kind?: "video" | "audio"; container?: string; height?: number };
export type Options = {
  subs?: boolean; subLangs?: string; thumbnail?: boolean; metadata?: boolean;
  sponsorblock?: boolean | "off" | "sponsor" | "default" | "all";
  section?: { start?: string; end?: string }; subfolder?: string;
  playlist?: boolean; playlistItems?: string; archive?: boolean;
};

// Resolution first, then the codec that suits the container. (Filtering on the codec first would cap
// YouTube at 1080p, the highest it offers in H.264; 1440p and 4K come as VP9/AV1, which MP4 can hold too.)
export function formatArgs(f: Format = {}): string[] {
  if (f.kind === "audio") {
    if (f.container === "keep") return ["-f", "ba/b"];
    if (f.container === "m4a") return ["-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a"];
    if (f.container === "opus") return ["-f", "ba[acodec=opus]/ba/b", "-x", "--audio-format", "opus", "--audio-quality", "0"];
    if (f.container === "flac") return ["-f", "ba/b", "-x", "--audio-format", "flac"];
    if (f.container === "wav") return ["-f", "ba/b", "-x", "--audio-format", "wav"];
    return ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"];
  }
  const h = Number(f.height) > 0 ? Number(f.height) : 0;
  const cap = h ? `[height<=${h}]` : "";
  const res = h ? `res:${h}` : "res";
  if (f.container === "webm") {
    return ["-f", `bv*${cap}+ba/b${cap}/bv*+ba/b`, "-S", `${res},vcodec:vp9,acodec:opus`, "--merge-output-format", "webm/mkv"];
  }
  if (f.container === "mkv") {
    return ["-f", `bv*${cap}+ba/b${cap}/bv*+ba/b`, "-S", res, "--merge-output-format", "mkv", "--remux-video", "mkv"];
  }
  return ["-f", `bv*${cap}+ba/b${cap}/bv*+ba/b`, "-S", `${res},vcodec:h264,acodec:aac`, "--merge-output-format", "mp4", "--remux-video", "mp4"];
}

export const TIME = /^(\d{1,3}:)?(\d{1,2}:)?\d{1,2}(\.\d+)?$/;
// Subtitle languages as yt-dlp patterns, e.g. "en.*,de". Not "all": YouTube offers dozens of tracks and
// fetching every one of them gets rate-limited (HTTP 429).
const LANGS = /^[A-Za-z0-9.*,_-]{1,100}$/;
const PLAYLIST_ITEMS = /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/;

export function optionArgs(f: Format = {}, o: Options = {}): string[] {
  const out: string[] = [];
  const s = o.section;
  const hasSection = !!(s && (TIME.test(s.start || "") || TIME.test(s.end || "")));
  if (hasSection) {
    const start = TIME.test(s!.start || "") ? s!.start! : "0";
    const end = TIME.test(s!.end || "") ? s!.end! : "inf";
    out.push("--download-sections", `*${start}-${end}`);
  }
  if (o.subs && f.kind !== "audio") {
    const langs = LANGS.test(o.subLangs || "") ? o.subLangs! : "en.*";
    out.push("--embed-subs", "--sub-langs", `${langs},-live_chat`, "--sleep-subtitles", "1");
  }
  const container = (f.container || "mp4").toLowerCase();
  const wantMeta = o.metadata !== undefined ? !!o.metadata : !!o.thumbnail;
  if (o.thumbnail && !/^(webm|wav|keep)$/.test(container)) {
    out.push("--embed-thumbnail");
  }
  if (wantMeta && container !== "keep") {
    out.push("--embed-metadata");
    if (f.kind !== "audio" && !hasSection && container !== "wav") out.push("--embed-chapters");
  }
  // SponsorBlock: skipped when cutting a manual section (its timestamps wouldn't line up with the cut).
  const sb = o.sponsorblock;
  if (sb && sb !== "off" && !hasSection && container !== "keep") {
    const cats = sb === "default"
      ? "sponsor,selfpromo,interaction,intro,outro"
      : sb === "all"
      ? "all"
      : "sponsor";
    out.push("--sponsorblock-remove", cats);
  }
  if (o.playlist && o.playlistItems) {
    const items = o.playlistItems.replace(/\s+/g, "");
    if (PLAYLIST_ITEMS.test(items)) out.push("--playlist-items", items);
  }
  return out;
}

// ---------- file names and folders ----------
function fitUnits(s: string, max: number) {
  let out = "";
  for (const ch of s) { if (out.length + ch.length > max) break; out += ch; }
  return out;
}

export function safeBase(name: string, max = 150) {
  let n = String(name).normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff0-\uffff]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
  n = fitUnits(n, max).replace(/^[\s.~]+|[\s.]+$/g, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)$/i.test(n)) n = `_${n}`;
  return n || "video";
}

// An optional subfolder inside the download folder ("Videos" or "Videos/Courses"): every part made safe,
// no "..", at most three levels.
export function outDirFor(subfolder: unknown, baseDir = cfg.outDir, sep = SEP) {
  if (typeof subfolder !== "string" || !subfolder.trim()) return baseDir;
  const parts = subfolder.split(/[\\/]+/).map(p => p.trim()).filter(p => p && p !== "." && p !== "..").slice(0, 3).map(p => safeBase(p, 60));
  return parts.length ? `${baseDir.replace(/[\\/]+$/, "")}${sep}${parts.join(sep)}` : baseDir;
}

const FINAL_EXTS = ["mp4", "webm", "mkv", "mp3", "m4a", "opus", "ogg", "flac", "wav", "mov", "aac"];
const exists = async (p: string) => { try { await Deno.stat(p); return true; } catch (e) { if (e instanceof Deno.errors.NotFound) return false; throw e; } };

// Never hand back an older file that happens to have the same name (e.g. the 1080p copy when 4K was asked for):
// pick "name (1)", "name (2)", … like the browser does. Needs read access to the download folder; without it,
// the name is used as is.
async function freeBase(base: string, dir: string) {
  try {
    for (let n = 0; n < 1000; n++) {
      const b = n ? `${base} (${n})` : base;
      let taken = false;
      for (const ext of FINAL_EXTS) if (await exists(`${dir}${SEP}${b}.${ext}`)) { taken = true; break; }
      if (!taken) return b;
    }
  } catch { /* no permission to look: keep the name */ }
  return base;
}

export async function outputTemplate(name: unknown, dir: string, playlist: boolean): Promise<string> {
  const esc = (s: string) => s.replace(/%/g, "%%");
  if (playlist) {
    const folder = typeof name === "string" && name.trim() ? esc(safeBase(name, 80)) : "%(playlist_title).80B";
    return `${folder}/%(playlist_index)03d - %(title).120B.%(ext)s`;
  }
  if (typeof name !== "string" || !name.trim()) return "%(title).150B [%(id)s].%(ext)s";
  return `${esc(await freeBase(safeBase(name), dir))}.%(ext)s`;
}

// ---------- browser cookies -> temporary Netscape cookie file ----------
export type Cookie = { domain: string; hostOnly?: boolean; path?: string; secure?: boolean; expirationDate?: number; name: string; value: string; httpOnly?: boolean };
// The extension sends the site's cookies from the browser (yt-dlp can't read Chrome's encrypted store itself).
// Each run writes its own file in native/cookies and deletes it when yt-dlp is done.
const COOKIE_DIR = new URL("./cookies/", import.meta.url);
const activeJars = new Set<string>();

export function formatNetscapeCookies(cookies: unknown): string {
  if (!Array.isArray(cookies) || !cookies.length) return "";
  const clean = (s: unknown) => String(s ?? "").replace(/[\t\r\n]/g, "");
  const rows = (cookies as Cookie[]).filter(c => c && c.name && c.domain).map(c => {
    const domain = clean(c.hostOnly ? c.domain.replace(/^\./, "") : (c.domain.startsWith(".") ? c.domain : "." + c.domain));
    return [(c.httpOnly ? "#HttpOnly_" : "") + domain, c.hostOnly ? "FALSE" : "TRUE", clean(c.path || "/"),
      c.secure ? "TRUE" : "FALSE", String(Math.floor(c.expirationDate || 0)), clean(c.name), clean(c.value)].join("\t");
  });
  return rows.length ? "# Netscape HTTP Cookie File\n" + rows.join("\n") + "\n" : "";
}

async function cookieFile(cookies: unknown): Promise<string | null> {
  const content = formatNetscapeCookies(cookies);
  if (!content) return null;
  await Deno.mkdir(COOKIE_DIR, { recursive: true });
  const file = new URL(`${crypto.randomUUID()}.txt`, COOKIE_DIR);
  await Deno.writeTextFile(file, content);
  const path = urlToPath(file);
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
let remuxChild = null as Deno.ChildProcess | null;  // ffmpeg (.ts -> .mp4 or postprocess)
let infoChild = null as Deno.ChildProcess | null;   // yt-dlp -J
let disconnected = false;
let cancelled = false;

export function sizesOf(j: any, heights: number[]) {
  const fmts: any[] = j.formats || [];
  const sz = (f: any) => f.filesize || f.filesize_approx || (f.tbr && j.duration ? f.tbr * 125 * j.duration : 0);
  const isVideo = (f: any) => f.vcodec && f.vcodec !== "none";
  const audioOnly = fmts.filter(f => f.acodec && f.acodec !== "none" && !isVideo(f));
  const audio = Math.max(0, ...audioOnly.map(sz));
  const sizes: Record<string, number> = {};
  for (const h of heights) {
    const vids = fmts.filter(f => isVideo(f) && f.height === h);
    const h264 = vids.filter(f => /^avc1/.test(f.vcodec));
    const pool = h264.length ? h264 : vids;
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
    ? ["-J", "--flat-playlist", "--yes-playlist", "--playlist-end", "200", "--no-warnings"]
    : ["-J", "--no-playlist", "--no-warnings"];
  if (disconnected) return dropFile(jar);
  cancelled = false;
  infoChild = spawnTool(cfg.ytdlp, "yt-dlp", {
    args: [...args, ...UTF8, ...jsRuntimeArgs(), ...(jar ? ["--cookies", jar] : []), "--", url],
    stdin: "null", stdout: "piped", stderr: "piped", env: ENV,
  });
  const r = await infoChild.output().finally(() => { infoChild = null; return dropFile(jar); });
  if (cancelled) return;
  if (r.code !== 0) return send({ type: "info", ok: false, error: lastError(decode(r.stderr)) || "yt-dlp could not read this page" });
  const j = JSON.parse(decode(r.stdout));
  if (playlist || j._type === "playlist") {
    const rawEntries: any[] = Array.isArray(j.entries) ? j.entries : [];
    const entries = rawEntries.slice(0, 200).map((e, idx) => ({
      index: Number(e?.playlist_index) || (idx + 1),
      id: String(e?.id || ""),
      title: String(e?.title || `Video ${idx + 1}`),
      duration: Number(e?.duration) || 0,
      url: String(e?.url || e?.webpage_url || ""),
    }));
    const count = j.playlist_count || rawEntries.length || 0;
    const thumb = j.thumbnails?.at?.(-1)?.url || rawEntries[0]?.thumbnails?.at?.(-1)?.url || "";
    return send({
      type: "info", ok: true,
      info: { title: j.title, count, entries, thumbnail: thumb, uploader: j.uploader || j.channel || "", url: j.webpage_url || url, playlist: true },
    });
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
  if (!(await ffmpegRuns())) return send({ type: "done", ok: false, error: moved("FFmpeg") });

  const playlist = !!options.playlist;
  // No line breaks in a header value (they would start a new header).
  const ref = typeof referer === "string" ? referer.replace(/[\r\n]/g, "") : undefined;
  let refOrigin = "";
  if (isHttp(ref)) { try { refOrigin = new URL(ref!).origin; } catch { /* ignore */ } }
  const dir = outDirFor(options.subfolder);
  const archiveArgs = options.archive ? ["--download-archive", `${cfg.outDir.replace(/[\\/]+$/, "")}${SEP}.tako-archive.txt`] : [];
  const jar = await cookieFile(cookies);
  try {
    const outTpl = await outputTemplate(name, dir, playlist);
    if (disconnected) return;
    const args = [
      ...UTF8,
      ...jsRuntimeArgs(),
      ...(jar ? ["--cookies", jar] : []),
      ...formatArgs(format),
      ...optionArgs(format, options),
      ...archiveArgs,
      ...(playlist ? ["--yes-playlist", "--ignore-errors"] : ["--no-playlist"]),
      "--newline", "--progress", "--color", "never", "--no-warnings",
      "--retries", "15", "--fragment-retries", "30", "--file-access-retries", "10", "--socket-timeout", "45",
      "--retry-sleep", "http:exp=1:30", "--retry-sleep", "fragment:exp=1:30",
      "--ffmpeg-location", cfg.ffmpeg,
      "-P", dir,
      "-o", outTpl,
      "--progress-template", "download:PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.vcodec)s|%(info.playlist_index)s|%(info.n_entries)s",
      "--progress-template", "postprocess:POST|%(progress.status)s|%(progress.postprocessor)s",
      "--print", "after_move:FILE|%(filepath)s",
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
    if (playlist && files.length) {
      return send({ type: "done", ok: true, file: files.at(-1), warning: `${errors.length} video${errors.length === 1 ? "" : "s"} couldn’t be downloaded` });
    }
    send({ type: "done", ok: false, error: errors.at(-1) || `yt-dlp exited with code ${code}` });
  } finally {
    child = null;
    await dropFile(jar);
  }
}

// yt-dlp starts further processes (a second copy of itself on Windows, and ffmpeg); kill the whole tree,
// not just the first process, or Cancel leaves ffmpeg running.
async function killTree(p: Deno.ChildProcess) {
  if (IS_WIN) {
    await new Deno.Command(TASKKILL, { args: ["/PID", String(p.pid), "/T", "/F"], stdout: "null", stderr: "null" }).output()
      .catch(() => { try { p.kill(); } catch { /* already gone */ } });
    return;
  }
  if (cfg.pkill) {
    await new Deno.Command(cfg.pkill, { args: ["-KILL", "-P", String(p.pid)], stdout: "null", stderr: "null" }).output().catch(() => {});
  }
  try { p.kill("SIGKILL"); } catch { /* already gone */ }
}

async function cancel() {
  if (!child && !remuxChild && !infoChild) return;
  cancelled = true;
  await Promise.all([child && killTree(child), remuxChild && killTree(remuxChild), infoChild && killTree(infoChild)]);
}

// ---------- status / update ----------
async function version() {
  const run = async (cmd: string, args: string[]) => {
    try { return decode((await new Deno.Command(cmd, { args, stdout: "piped", stderr: "null", env: ENV }).output()).stdout).split(/\r?\n/)[0].trim(); }
    catch { return ""; }
  };
  const [ytdlp, ffmpeg] = await Promise.all([run(cfg.ytdlp, ["--version"]), cfg.ffmpeg ? run(cfg.ffmpeg, ["-version"]) : Promise.resolve("")]);
  const problem = !ytdlp ? moved("yt-dlp") : cfg.ffmpeg && !ffmpeg ? moved("FFmpeg") : "";
  send({ type: "version", helper: HELPER_VERSION, version: ytdlp, ffmpeg: ffmpeg.replace(/^ffmpeg version (\S+).*/, "$1"), jsRuntime: cfg.deno ? "deno" : "", os: Deno.build.os, problem });
}

async function update() {
  const r = await new Deno.Command(cfg.ytdlp, { args: ["-U"], stdout: "piped", stderr: "piped", env: ENV }).output()
    .catch(e => ({ code: 1, stdout: new Uint8Array(), stderr: new TextEncoder().encode(String(e)) }));
  const text = (decode(r.stdout) + "\n" + decode(r.stderr)).split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-3).join(" · ");
  const ok = r.code === 0;
  send({ type: "update", ok, text: (text || (ok ? "Up to date" : "Update failed")) + (ok ? "" : ` — if it keeps failing, ${UPGRADE_HINT}`) });
}

// ---------- local ffmpeg remux / audio extraction / section trim ----------
const MEDIA_SOURCE_EXT = /\.(ts|mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|oga|opus|flac|wav)$/i;

export function buildFfmpegArgs(inputPath: string, targetPath: string, format?: Format, section?: { start?: string; end?: string }): string[] {
  const trim: string[] = [];
  if (section) {
    if (section.start && TIME.test(section.start) && section.start !== "0") trim.push("-ss", section.start);
    if (section.end && TIME.test(section.end)) trim.push("-to", section.end);
  }
  const base = ["-hide_banner", "-loglevel", "error", "-n", ...trim, "-i", inputPath];
  if (format?.kind === "audio") {
    const c = (format.container || "mp3").toLowerCase();
    if (c === "m4a") return [...base, "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", targetPath];
    if (c === "opus") return [...base, "-vn", "-c:a", "libopus", "-b:a", "160k", targetPath];
    if (c === "flac") return [...base, "-vn", "-c:a", "flac", targetPath];
    if (c === "wav") return [...base, "-vn", "-c:a", "pcm_s16le", targetPath];
    return [...base, "-vn", "-c:a", "libmp3lame", "-q:a", "0", targetPath];
  }
  const mov = /\.mp4$/i.test(targetPath) ? ["-movflags", "+faststart"] : [];
  return [...base, "-map", "0:v?", "-map", "0:a?", "-c", "copy", ...mov, targetPath];
}

async function runFfmpegJob(replyType: "remux" | "postprocess", path: unknown, format?: Format, section?: { start?: string; end?: string }) {
  if (!isValidLocalPath(path) || !MEDIA_SOURCE_EXT.test(path)) {
    return send({ type: replyType, ok: false, error: "Unsupported media file path" });
  }
  if (replyType === "remux" && !/\.ts$/i.test(path)) {
    return send({ type: "remux", ok: false, error: "Not a .ts file" });
  }
  if (!cfg.ffmpeg) return send({ type: replyType, ok: false, error: `ffmpeg isn't set up — re-run ${INSTALL_CMD}` });
  if (remuxChild || child) return send({ type: replyType, ok: false, error: "This helper is busy" });
  cancelled = false;

  const srcExt = path.match(/\.[^.\\/]+$/)?.[0] || "";
  const stem = srcExt ? path.slice(0, -srcExt.length) : path;
  const outExt = format?.kind === "audio"
    ? (["mp3", "m4a", "opus", "flac", "wav"].includes((format.container || "").toLowerCase()) ? format.container!.toLowerCase() : "mp3")
    : (replyType === "remux" ? "mp4" : (srcExt.replace(/^\./, "").toLowerCase() === "ts" ? "mp4" : (srcExt.replace(/^\./, "").toLowerCase() || "mp4")));

  for (let n = 0; n < 50; n++) {
    const suffix: string = n ? ` (${n})` : (`${stem}.${outExt}` === path ? " (cut)" : "");
    const target: string = `${stem}${suffix}.${outExt}`;
    if (target === path) continue;
    // ffmpeg -n exits with code 0 even when it refuses to overwrite, so look first (where we may) and read what it says.
    if (await exists(target).catch(() => false)) continue;
    if (disconnected) return;

    remuxChild = spawnTool(cfg.ffmpeg, "FFmpeg", {
      args: buildFfmpegArgs(path, target, format, section),
      stdin: "null", stdout: "null", stderr: "piped",
    });
    const [{ code }, errBytes] = await Promise.all([remuxChild.status, new Response(remuxChild.stderr).arrayBuffer()]);
    remuxChild = null;
    const err = decode(new Uint8Array(errBytes));
    if (/already exists/i.test(err)) continue;
    const discard = () => Deno.remove(target).catch(() => {});
    if (cancelled) { await discard(); return send({ type: replyType, ok: false, cancelled: true, error: "Cancelled" }); }
    if (code === 0 && !/Error opening output|Conversion failed/i.test(err)) {
      const st = await Deno.stat(target).catch(e => e instanceof Deno.errors.NotFound ? null : "unknown");
      if (st === null || (typeof st === "object" && st.size === 0)) { await discard(); return send({ type: replyType, ok: false, error: "ffmpeg wrote nothing" }); }
      return send({ type: replyType, ok: true, file: target });
    }
    await discard();
    return send({ type: replyType, ok: false, error: err.split(/\r?\n/).filter(Boolean).at(-1) || "ffmpeg failed" });
  }
  send({ type: replyType, ok: false, error: "No free file name" });
}

async function reveal(path: unknown) {
  if (!isValidLocalPath(path)) return;
  if (IS_WIN) {
    await new Deno.Command(EXPLORER, { args: [`/select,"${path}"`], windowsRawArguments: true }).output().catch(() => {});
  } else if (IS_MAC) {
    await new Deno.Command(cfg.opener || "/usr/bin/open", { args: ["-R", path], stdout: "null", stderr: "null" }).output().catch(() => {});
  } else if (cfg.opener) {
    const dir = path.replace(/\/[^/]+$/, "") || "/";
    await new Deno.Command(cfg.opener, { args: [dir], stdout: "null", stderr: "null" }).output().catch(() => {});
  }
}

// ---------- main loop ----------
async function main() {
  // A stray failure must never kill the helper while yt-dlp runs (it would leave yt-dlp orphaned).
  globalThis.addEventListener("unhandledrejection", e => e.preventDefault());
  cfg = JSON.parse(await Deno.readTextFile(new URL("./config.json", import.meta.url)));
  sweepOldCookies();

  while (true) {
    const msg = await readMessage();
    if (!msg) break;
    const guard = (p: Promise<unknown>, type: string) => p.catch(e => send({ type, ok: false, error: String(e?.message || e) }));
    if (msg.action === "version") await guard(version(), "version");
    else if (msg.action === "update") await guard(update(), "update");
    else if (msg.action === "info") guard(info(msg.url, msg.cookies, !!msg.playlist), "info");
    else if (msg.action === "download") {
      // In the background, so "cancel" can still be read.
      download(msg).catch(e => { child = null; send({ type: "done", ok: false, error: String(e?.message || e) }); });
    } else if (msg.action === "remux") {
      guard(runFfmpegJob("remux", msg.path), "remux").finally(() => { remuxChild = null; });
    } else if (msg.action === "postprocess") {
      guard(runFfmpegJob("postprocess", msg.path, msg.format, msg.section), "postprocess").finally(() => { remuxChild = null; });
    } else if (msg.action === "cancel") await cancel();
    else if (msg.action === "reveal") await reveal(msg.path);
  }
  disconnected = true;
  await cancel();
  await Promise.all([...activeJars].map(dropFile));
  await writing;
}

if (import.meta.main) {
  await main();
}

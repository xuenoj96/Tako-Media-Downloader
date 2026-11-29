"""Tako Media Downloader: Telegram bot.

Send the bot a link from your phone: it reads the page with yt-dlp on this PC, offers the qualities as
buttons, downloads the one you tap and sends the file back into the chat. Files of up to 2 GB work, because
the bot talks to Telegram directly (MTProto, via Telethon) and not through the Bot API's 50 MB upload.

It uses the same yt-dlp, FFmpeg and Deno as the extension (paths from ..\\native\\config.json, written by
native\\install.ps1). Its own settings and secrets are in bot\\config.json. Only the Telegram users listed in
"allowed_users" can use it; everyone else is ignored.
"""
import asyncio
import copy
import hashlib
import json
import logging
import math
import os
import re
import secrets
import shutil
import signal
import sys
import tempfile
import time
from asyncio.subprocess import DEVNULL, PIPE
from logging.handlers import RotatingFileHandler
from pathlib import Path

from telethon import Button, TelegramClient, errors, events, helpers
from telethon.network import MTProtoSender
from telethon.tl import functions
from telethon.tl.alltlobjects import LAYER
from telethon.tl.types import (
    BotCommand,
    BotCommandScopeDefault,
    DocumentAttributeAudio,
    DocumentAttributeVideo,
    InputFile,
    InputFileBig,
)

import hls
import scraper

HERE = Path(__file__).resolve().parent
NATIVE_PATH = HERE.parent / "native" / "config.json"
CFG_PATH = HERE / "config.json"
LOG_PATH = HERE / "bot.log"

log = logging.getLogger("grabmoji")


def setup_logging() -> None:
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", "%H:%M:%S")
    console = logging.StreamHandler(sys.stdout)
    console.setFormatter(fmt)
    file_handler = RotatingFileHandler(LOG_PATH, maxBytes=2 * 1024 * 1024, backupCount=2, encoding="utf-8")
    file_handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", "%Y-%m-%d %H:%M:%S"))
    log.setLevel(logging.INFO)
    log.addHandler(console)
    log.addHandler(file_handler)
    logging.getLogger("telethon").setLevel(logging.WARNING)


def load_json(p: Path) -> dict:
    return json.loads(p.read_text(encoding="utf-8-sig"))  # PowerShell writes a BOM


DEFAULTS = {
    "api_id": 0, "api_hash": "", "bot_token": "", "allowed_users": [],
    "subfolder": "Tako Bot", "keep_files": True, "parallel": 2,
    "concurrent_fragments": 4, "upload_connections": 8,
    "auto_split": True, "quick_quality": "",
    "subtitles": False, "subtitle_langs": "en.*", "embed_thumbnail": False, "sponsorblock": False,
    "cookies_file": "",
}


def save_config() -> None:
    """Atomically persist CFG to bot/config.json."""
    tmp = CFG_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(CFG, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, CFG_PATH)


def safe_name(s: str, max_len: int = 60) -> str:
    s = re.sub(r'[\x00-\x1f\\/:*?"<>|]', "_", str(s)).strip(" .")[:max_len].strip(" .")
    return s or "Tako Bot"


IS_WIN = os.name == "nt"
INSTALL_CMD = r"native\install.ps1" if IS_WIN else "./native/install.sh"
UPGRADE_HINT = (
    'run "winget upgrade yt-dlp.yt-dlp" in PowerShell'
    if IS_WIN
    else ('run "brew upgrade yt-dlp" in Terminal' if sys.platform == "darwin" else "upgrade yt-dlp with your package manager")
)
AUDIO_CHOICES = ("mp3", "m4a", "opus", "flac", "wav")

NATIVE = load_json(NATIVE_PATH) if NATIVE_PATH.exists() else {}
CFG = {**DEFAULTS, **(load_json(CFG_PATH) if CFG_PATH.exists() else {})}

YTDLP = NATIVE.get("ytdlp", "yt-dlp")
FFMPEG = NATIVE.get("ffmpeg", "")
DENO = NATIVE.get("deno", "")
FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe" if IS_WIN else "ffprobe")) if FFMPEG else ""
TASKKILL = r"C:\Windows\System32\taskkill.exe"
ENV = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
LIMIT = 2000 * 1024 * 1024  # Telegram: 4000 parts of 512 KB per file
SPLIT_TARGET = 1900 * 1024 * 1024  # ~1.90 GB target per split part (leaves margin for keyframes)
BIG_FILE_THRESHOLD = 10 * 1024 * 1024  # Telegram uses SaveBigFilePartRequest above 10 MB
PART_SIZE = 512 * 1024  # 512 KB max chunk size for fastest uploads
STREAM_LIMIT = 1024 * 1024  # 1 MB line buffer for subprocess stdout/stderr
ALLOWED = {int(u) for u in CFG["allowed_users"]}
CONCURRENT_FRAGMENTS = max(1, min(16, int(CFG["concurrent_fragments"])))
UPLOAD_CONNECTIONS = max(1, min(12, int(CFG["upload_connections"])))
UPLOAD_PIPELINE = 2  # concurrent 512 KB chunks in flight per MTProto connection

OUT = Path(NATIVE.get("outDir") or Path.home() / "Downloads") / safe_name(CFG["subfolder"])
TMP_ROOT = OUT / ".tmp"

_cookies = str(CFG.get("cookies_file") or "").strip()
_has_cookies = bool(_cookies and Path(_cookies).is_file())

# Every yt-dlp run: UTF-8 output (non-English titles), Deno for YouTube, the user's cookie file if valid.
BASE = [
    "--encoding", "utf-8", "--no-warnings",
    *(["--js-runtimes", f"deno:{DENO}"] if DENO else []),
    *(["--cookies", _cookies] if _has_cookies else []),
]
RETRIES = [
    "--retries", "15", "--fragment-retries", "30", "--file-access-retries", "10", "--socket-timeout", "45",
    "--retry-sleep", "http:exp=1:30", "--retry-sleep", "fragment:exp=1:30",
]

URL = re.compile(r"https?://[^\s<>\"']+", re.I)
T = r"\d{1,2}(?::\d{1,2}){0,2}"
SECTION = re.compile(rf"(?<![\d:])({T})\s*[-–]\s*({T})(?![\d:])")

STARTED_AT = time.monotonic()


class Failure(Exception):
    """A problem to show the user as is."""


# ---------- small helpers ----------
def human(n: float) -> str:
    if n >= 1024**3:
        return f"{n / 1024**3:.2f} GB"
    if n >= 1024**2:
        return f"{n / 1024**2:.1f} MB" if n < 10 * 1024**2 else f"{n / 1024**2:.0f} MB"
    return f"{n / 1024:.0f} KB"


def clock(s: float) -> str:
    s = max(0, int(s or 0))
    return f"{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"


def pbar(pct: float, width: int = 10) -> str:
    pct = max(0.0, min(100.0, float(pct)))
    filled = round(pct / 100.0 * width)
    return f"{'▓' * filled}{'░' * (width - filled)} {pct:.0f}%"


def secs(t: str) -> int:
    n = 0
    for part in t.split(":"):
        n = n * 60 + int(part)
    return n


def last_error(stderr: bytes) -> str:
    lines = [l for l in stderr.decode("utf-8", "replace").splitlines() if l.startswith("ERROR")]
    return re.sub(r"^ERROR:\s*", "", lines[-1]) if lines else ""


def explain(err: str, url: str) -> str:
    # Same hint as the extension: these YouTube errors usually mean yt-dlp is behind YouTube's latest change.
    if re.search(r"youtu\.?be", url) and re.search(
        r"Sign in to confirm|nsig|n challenge|Unable to extract|"
        r"Requested format is not available|HTTP Error 403|player response|Precondition",
        err, re.I,
    ):
        return f"{err}\n\nyt-dlp may be out of date: send /update, then try again."
    return err


async def kill_tree(proc) -> None:
    # yt-dlp starts child processes (including FFmpeg): terminate the whole tree on Windows, macOS, and Linux.
    if proc and proc.returncode is None:
        if IS_WIN:
            try:
                k = await asyncio.create_subprocess_exec(
                    TASKKILL, "/PID", str(proc.pid), "/T", "/F", stdout=DEVNULL, stderr=DEVNULL
                )
                await asyncio.wait_for(k.wait(), timeout=10)
                return
            except Exception:
                pass
        else:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
                return
            except OSError:
                pass
        try:
            proc.kill()
        except ProcessLookupError:
            pass


async def run(*args: str, timeout: float = 180) -> tuple[int, bytes, bytes]:
    p = await asyncio.create_subprocess_exec(
        *args, stdin=DEVNULL, stdout=PIPE, stderr=PIPE, env=ENV, limit=STREAM_LIMIT, start_new_session=not IS_WIN
    )
    try:
        out, err = await asyncio.wait_for(p.communicate(), timeout)
    except BaseException:
        await kill_tree(p)
        raise
    return p.returncode, out, err


# ---------- reading a link ----------
INFO_SLOTS = asyncio.Semaphore(3)


async def read_info(url: str, playlist: bool = False) -> dict:
    # --flat-playlist: a playlist comes back as a list of links (fast); a single video comes back in full.
    args = ["-J", "--flat-playlist", "--yes-playlist" if playlist else "--no-playlist", *BASE, "--", url]
    async with INFO_SLOTS:
        try:
            code, out, err = await run(YTDLP, *args, timeout=120)
        except FileNotFoundError:
            raise Failure(
                f"yt-dlp isn't where it was when the helper was installed (probably updated) — "
                f"run {INSTALL_CMD} again, then restart the bot."
            )
        except asyncio.TimeoutError:
            raise Failure("The site took too long to answer.")
    if code:
        raise Failure(explain(last_error(err) or "yt-dlp could not read this page", url))
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        raise Failure("yt-dlp returned unreadable data for this page.")


def sizes_of(j: dict, heights: list[int]) -> tuple[dict, float]:
    """Rough size per height for the MP4 choice (H.264 when there is one), like the extension shows."""
    fmts = j.get("formats") or []
    sz = lambda f: f.get("filesize") or f.get("filesize_approx") or ((f.get("tbr") or 0) * 125 * (j.get("duration") or 0))
    is_video = lambda f: f.get("vcodec") not in (None, "none")
    audio = max([sz(f) for f in fmts if f.get("acodec") not in (None, "none") and not is_video(f)] or [0])
    sizes = {}
    for h in heights:
        vids = [f for f in fmts if is_video(f) and f.get("height") == h]
        pool = [f for f in vids if str(f.get("vcodec", "")).startswith("avc1")] or vids
        best = max(pool, key=sz, default=None)
        if best and sz(best):
            sizes[h] = sz(best) + (0 if best.get("acodec") not in (None, "none") else audio)
    return sizes, audio


# ---------- choices -> yt-dlp arguments (same rules as native/host.ts) ----------
def format_args(choice: str) -> list[str]:
    if choice == "m4a":
        return ["-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a"]
    if choice == "opus":
        return ["-f", "ba[acodec=opus]/ba/b", "-x", "--audio-format", "opus", "--audio-quality", "0"]
    if choice == "flac":
        return ["-f", "ba/b", "-x", "--audio-format", "flac"]
    if choice == "wav":
        return ["-f", "ba/b", "-x", "--audio-format", "wav"]
    if choice == "mp3":
        return ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"]
    h = int(choice) if choice.isdigit() else 0
    cap, res = (f"[height<={h}]", f"res:{h}") if h else ("", "res")
    # Resolution first, then H.264/AAC: plays everywhere, iPhones included.
    return [
        "-f", f"bv*{cap}+ba/b{cap}/bv*+ba/b", "-S", f"{res},vcodec:h264,acodec:aac",
        "--merge-output-format", "mp4", "--remux-video", "mp4",
    ]


def option_args(choice: str, section: tuple[str, str] | None) -> list[str]:
    out = []
    audio = choice in AUDIO_CHOICES
    if section:
        out += ["--download-sections", f"*{section[0]}-{section[1]}"]
    if CFG["subtitles"] and not audio:
        langs = CFG["subtitle_langs"] if re.fullmatch(r"[A-Za-z0-9.*,_-]{1,100}", CFG["subtitle_langs"] or "") else "en.*"
        out += ["--embed-subs", "--sub-langs", f"{langs},-live_chat", "--sleep-subtitles", "1"]
    if CFG["embed_thumbnail"]:
        if choice != "wav":
            out += ["--embed-thumbnail"]
        out += ["--embed-metadata"]
    if CFG["sponsorblock"] and not section:
        out += ["--sponsorblock-remove", "sponsor"]
    return out


# ---------- one job: download, then send ----------
class Status:
    """The job's own message in the chat, edited as it goes (throttled & race-free)."""

    def __init__(self, msg, head: str, buttons=None):
        self.msg = msg
        self.head = head
        self.text = ""
        self.last = 0.0
        self.blocked_until = 0.0
        self.buttons = buttons
        self.closed = False
        self._lock = asyncio.Lock()

    async def set(self, text: str, force: bool = False, final: bool = False) -> None:
        if self.closed:
            return
        now = time.monotonic()
        if not force and (text == self.text or now - self.last < 3.5 or now < self.blocked_until or self._lock.locked()):
            return
        async with self._lock:
            if self.closed:
                return
            now = time.monotonic()
            if not force and (text == self.text or now - self.last < 3.5 or now < self.blocked_until):
                return
            if final:
                self.closed = True
            self.text = text
            self.last = now
            try:
                await self.msg.edit(f"{self.head}\n{text}", buttons=self.buttons)
            except errors.MessageNotModifiedError:
                pass
            except errors.FloodWaitError as e:
                self.blocked_until = time.monotonic() + e.seconds + 1
                log.warning("Status edit rate-limited for %ds", e.seconds)
            except errors.RPCError as e:
                log.debug("Status edit skipped: %s", e)

    async def delete(self) -> None:
        async with self._lock:
            self.closed = True
            try:
                await self.msg.delete()
            except errors.RPCError:
                pass


class Job:
    def __init__(self, title: str, choice: str):
        self.title = title
        self.choice = choice
        self.stage = "Queued"
        self.proc = None
        self.task: asyncio.Task | None = None
        self.started = time.monotonic()

    async def cancel(self) -> None:
        # Stop the task first: download()'s "finally" then ends yt-dlp, and the job reports "Cancelled".
        if self.task and not self.task.done():
            self.task.cancel()


POST = [
    ("Merger", "Merging video and audio…"),
    ("ExtractAudio", "Converting audio…"),
    ("EmbedSubtitle", "Adding subtitles…"),
    ("EmbedThumbnail", "Adding cover art…"),
    ("Metadata", "Adding details…"),
    ("SponsorBlock", "Cutting out sponsor segments…"),
    ("ModifyChapters", "Cutting out sponsor segments…"),
]


async def download(
    job: Job,
    url: str,
    choice: str,
    section,
    status: Status,
    prefix: str,
    *,
    referer: str = "",
    origin: str = "",
) -> dict:
    tag = choice if choice in AUDIO_CHOICES else f"{choice}p" if choice.isdigit() else "best"
    if section:
        tag += f" {section[0]}-{section[1]}".replace(":", ".")

    hdr_args: list[str] = []
    if referer:
        hdr_args += ["--add-headers", f"Referer:{referer}"]
    if origin:
        hdr_args += ["--add-headers", f"Origin:{origin}"]

    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TMP_ROOT, prefix="job_") as tmpdir:
        args = [
            *BASE, *format_args(choice), *option_args(choice, section), "--no-playlist",
            "--newline", "--progress", "--color", "never",
            "--concurrent-fragments", str(CONCURRENT_FRAGMENTS),
            *RETRIES,
            *(["--ffmpeg-location", FFMPEG] if FFMPEG else []),
            *hdr_args,
            "-P", f"home:{OUT}", "-P", f"temp:{tmpdir}",
            "-o", f"%(title).100B [%(id).40B] {tag}.%(ext)s",
            "--progress-template", "download:PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
            "--progress-template", "postprocess:POST|%(progress.postprocessor)s",
            "--print", "after_move:FILE|%(filepath)s",
            "--print", 'after_move:META|{"u":%(uploader|null)j,"t":%(title|null)j}',
            "--", url,
        ]
        try:
            job.proc = await asyncio.create_subprocess_exec(
                YTDLP, *args, stdin=DEVNULL, stdout=PIPE, stderr=PIPE, env=ENV, limit=STREAM_LIMIT, start_new_session=not IS_WIN
            )
        except FileNotFoundError:
            raise Failure(
                f"yt-dlp isn't where it was when the helper was installed — "
                f"run {INSTALL_CMD} again, then restart the bot."
            )

        item, errs = None, []

        async def read_out():
            nonlocal item
            async for raw in job.proc.stdout:
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("PROG|"):
                    _, pct, speed, eta = (line.split("|") + ["", "", ""])[:4]
                    pct_s, speed_s, eta_s = pct.strip(), speed.strip(), eta.strip()
                    m_pct = re.search(r"(\d+(?:\.\d+)?)", pct_s)
                    bar_str = pbar(float(m_pct.group(1))) if m_pct else pct_s
                    parts = [p for p in (bar_str, speed_s, f"{eta_s} left" if eta_s and eta_s != "Unknown" else "") if p and p != "NA"]
                    job.stage = f"Downloading {pct_s}"
                    await status.set(f"{prefix}⬇️ {' · '.join(parts)}")
                elif line.startswith("POST|"):
                    pp = line.split("|", 1)[1]
                    label = next((t for k, t in POST if k in pp), "Finishing…")
                    job.stage = label.rstrip("…")
                    await status.set(f"{prefix}⚙️ {label}", force=True)
                elif line.startswith("FILE|"):
                    path_str = line[5:].strip()
                    if path_str and path_str != "NA":
                        item = {"path": Path(path_str), "title": item["title"] if item else job.title, "uploader": item["uploader"] if item else ""}
                elif line.startswith("META|"):
                    try:
                        meta = json.loads(line[5:])
                        uploader = meta.get("u") or ""
                        title = meta.get("t") or ""
                        if item is None:
                            item = {"path": None, "title": title or job.title, "uploader": "" if uploader == "NA" else str(uploader)}
                        else:
                            if title:
                                item["title"] = str(title)
                            item["uploader"] = "" if uploader == "NA" else str(uploader)
                    except json.JSONDecodeError:
                        log.warning("Could not parse yt-dlp META line: %s", line[:200])

        async def read_err():
            async for raw in job.proc.stderr:
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("ERROR"):
                    errs.append(re.sub(r"^ERROR:\s*", "", line))

        try:
            await asyncio.gather(read_out(), read_err())
            code = await job.proc.wait()
        finally:
            await kill_tree(job.proc)  # only does something when this task was cancelled
            job.proc = None

    if code or not item or not item.get("path") or not item["path"].is_file():
        raise Failure(explain(errs[-1] if errs else f"yt-dlp stopped (code {code})", url))
    return item


async def download_scraped(
    job: Job,
    media: scraper.ScrapedMedia,
    choice: str,
    section: tuple[str, str] | None,
    status: Status,
    prefix: str,
) -> dict:
    """Download a scraped HLS (including AES-128 encrypted), MPEG-DASH, or direct video stream."""
    audio_only = choice in AUDIO_CHOICES
    if audio_only:
        # Prefer a variant with a separate audio track, else the smallest variant to save bandwidth
        variant = next((v for v in media.variants if v.audio_url), media.variants[-1])
    else:
        idx = int(choice[1:]) if choice.startswith("s") and choice[1:].isdigit() else 0
        variant = media.variants[min(idx, len(media.variants) - 1)]

    if variant.kind == "dash":
        ytdlp_choice = choice if audio_only else (str(variant.height) if variant.height else "best")
        res = await download(job, variant.url, ytdlp_choice, section, status, prefix, referer=variant.referer, origin=variant.origin)
        res["title"] = media.title or res["title"]
        res["uploader"] = res["uploader"] or media.host
        return res

    ext = choice if audio_only else "mp4"
    tag = choice if audio_only else (variant.label or "best")
    if section:
        tag += f" {section[0]}-{section[1]}".replace(":", ".")
    out_name = f"{safe_name(media.title, 100)} [{safe_name(tag, 30)}].{ext}"
    out_path = OUT / out_name
    if out_path.exists():
        out_path = OUT / f"{safe_name(media.title, 90)} [{safe_name(tag, 25)} {secrets.token_hex(2)}].{ext}"

    enc_badge = "🔓 AES-128 · " if variant.encryption == "aes-128" else ""
    t0 = time.monotonic()

    async def on_hls_progress(done: int, total: int, nbytes: int, note: str) -> None:
        pct = done * 100 / max(total, 1)
        elapsed = max(time.monotonic() - t0, 0.1)
        rate = nbytes / elapsed
        job.stage = f"Downloading {pct:.0f}% ({done}/{total})"
        extra = f" · {note}" if note and note != "AES-128" else ""
        await status.set(f"{prefix}⬇️ {enc_badge}{pbar(pct)} ({done}/{total}) · {human(rate)}/s{extra}")

    async def on_file_progress(got: int, total: int) -> None:
        elapsed = max(time.monotonic() - t0, 0.1)
        rate = got / elapsed
        if total:
            pct = min(100.0, got * 100 / total)
            job.stage = f"Downloading {pct:.0f}%"
            await status.set(f"{prefix}⬇️ {pbar(pct)} · {human(rate)}/s ({human(got)} / {human(total)})")
        else:
            job.stage = f"Downloading {human(got)}"
            await status.set(f"{prefix}⬇️ Downloading {human(got)} · {human(rate)}/s")

    async def on_stage(text: str) -> None:
        job.stage = text.lstrip("⬇️⚙️ ").rstrip("…")
        await status.set(f"{prefix}{text}", force=True)

    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TMP_ROOT, prefix="hls_") as tmpdir:
        tmp = Path(tmpdir)
        try:
            if variant.kind == "hls":
                # If audio-only and separate audio playlist exists, download only the audio playlist!
                pl_url = variant.audio_url if (audio_only and variant.audio_url) else variant.url
                aud_url = None if audio_only else variant.audio_url
                await hls.download_hls(
                    pl_url, out_path, tmp,
                    audio_url=aud_url,
                    referer=variant.referer, origin=variant.origin,
                    cookies_file=_cookies if _has_cookies else "",
                    ffmpeg=FFMPEG, choice=choice, section=section,
                    parallel=CONCURRENT_FRAGMENTS,
                    on_progress=on_hls_progress, on_stage=on_stage,
                    env=ENV, kill_tree_fn=kill_tree,
                )
            else:
                await hls.download_direct_file(
                    variant.url, out_path, tmp,
                    referer=variant.referer, origin=variant.origin,
                    cookies_file=_cookies if _has_cookies else "",
                    ffmpeg=FFMPEG, choice=choice, section=section,
                    on_progress=on_file_progress, on_stage=on_stage,
                    env=ENV, kill_tree_fn=kill_tree,
                )
        except hls.HlsError as e:
            raise Failure(str(e))

    if not out_path.exists():
        raise Failure("Download finished, but the output file was not created.")
    return {"path": out_path, "title": media.title, "uploader": media.host}


async def probe(path: Path) -> tuple[int, int, int]:
    """Width, height (rotation-aware) and duration for Telegram's player."""
    if not FFPROBE or not Path(FFPROBE).exists():
        return 0, 0, 0
    try:
        code, out, _ = await run(
            FFPROBE, "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration",
            "-of", "json", str(path), timeout=60,
        )
        j = json.loads(out) if code == 0 else {}
    except Exception:
        j = {}
    s = (j.get("streams") or [{}])[0]
    w, h = int(s.get("width") or 0), int(s.get("height") or 0)
    rot = 0
    try:
        rot = int((s.get("tags") or {}).get("rotate") or 0)
        if not rot:
            for sd in s.get("side_data_list") or []:
                if "rotation" in sd:
                    rot = int(float(sd["rotation"]))
                    break
    except (TypeError, ValueError):
        rot = 0
    if abs(rot) % 180 == 90:
        w, h = h, w
    dur = int(float((j.get("format") or {}).get("duration") or 0))
    return w, h, dur


async def thumbnail(path: Path, duration: int, folder: str) -> str | None:
    """A small <=320px JPEG preview frame; without one Telegram shows a black box on the phone."""
    if not FFMPEG or not Path(FFMPEG).exists():
        return None
    thumb = os.path.join(folder, "thumb.jpg")
    seek = min(3.0, duration / 4) if duration > 0 else 0.0
    try:
        code, _, _ = await run(
            FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
            "-ss", f"{seek:.2f}", "-i", str(path), "-frames:v", "1",
            "-vf", "scale='min(320,iw)':'min(320,ih)':force_original_aspect_ratio=decrease",
            "-q:v", "5", thumb, timeout=60,
        )
    except Exception:
        return None
    return thumb if code == 0 and os.path.exists(thumb) else None


class UploadPool:
    """Reusable pool of warm MTProto connections for fast pipelined uploads."""

    def __init__(self) -> None:
        self._senders: list[MTProtoSender] = []
        self._dc_id: int | None = None
        self._lock = asyncio.Lock()

    async def _make_sender(self, c: TelegramClient, dc_id: int) -> MTProtoSender:
        dc = await c._get_dc(dc_id)
        sender = MTProtoSender(c.session.auth_key, loggers=c._log)
        await sender.connect(c._connection(
            dc.ip_address, dc.port, dc.id,
            loggers=c._log, proxy=c._proxy, local_addr=c._local_addr,
        ))
        init_req = copy.copy(c._init_request)
        init_req.query = functions.help.GetConfigRequest()
        await sender.send(functions.InvokeWithLayerRequest(LAYER, init_req))
        return sender

    async def get(self, c: TelegramClient, count: int) -> list[MTProtoSender]:
        dc_id = c.session.dc_id
        async with self._lock:
            if self._dc_id != dc_id:
                await self._close_all_unlocked()
                self._dc_id = dc_id
            alive = [s for s in self._senders if s.is_connected()]
            need = count - len(alive)
            if need > 0:
                created = await asyncio.gather(*(self._make_sender(c, dc_id) for _ in range(need)))
                alive.extend(created)
            self._senders = alive
            return list(self._senders[:count])

    async def replace(self, c: TelegramClient, old: MTProtoSender) -> MTProtoSender:
        dc_id = c.session.dc_id
        async with self._lock:
            # If another worker already replaced this sender, reuse the fresh one.
            if old not in self._senders and self._senders:
                for s in self._senders:
                    if s.is_connected():
                        return s
            try:
                await old.disconnect()
            except Exception:
                pass
            fresh = await self._make_sender(c, dc_id)
            self._senders = [fresh if s is old else s for s in self._senders]
            if fresh not in self._senders:
                self._senders.append(fresh)
            return fresh

    async def _close_all_unlocked(self) -> None:
        if self._senders:
            await asyncio.gather(*(s.disconnect() for s in self._senders), return_exceptions=True)
            self._senders.clear()

    async def close(self) -> None:
        async with self._lock:
            await self._close_all_unlocked()


UPLOAD_POOL = UploadPool()


async def fast_upload(c: TelegramClient, path: Path, size: int, progress_callback):
    """Upload files >=512 KB using warm parallel MTProto connections + request pipelining."""
    if size <= PART_SIZE or UPLOAD_CONNECTIONS <= 1:
        return await c.upload_file(str(path), part_size_kb=512, progress_callback=progress_callback)

    is_big = size > BIG_FILE_THRESHOLD
    part_count = (size + PART_SIZE - 1) // PART_SIZE
    conn_n = min(UPLOAD_CONNECTIONS, max(2, part_count))

    try:
        senders = await UPLOAD_POOL.get(c, conn_n)
    except Exception as e:
        log.warning("Parallel upload setup failed (%s); falling back to standard upload", e)
        return await c.upload_file(str(path), part_size_kb=512, progress_callback=progress_callback)

    conn_n = len(senders)
    file_id = helpers.generate_random_long()
    workers_per_sender = UPLOAD_PIPELINE if part_count >= conn_n * 2 else 1
    total_workers = conn_n * workers_per_sender
    queue: asyncio.Queue[tuple[int, bytes] | None] = asyncio.Queue(maxsize=total_workers * 2)
    uploaded = 0
    md5 = hashlib.md5() if not is_big else None

    async def reader():
        with open(path, "rb") as fh:
            for idx in range(part_count):
                chunk = await asyncio.to_thread(fh.read, PART_SIZE)
                if not chunk:
                    break
                if md5 is not None:
                    md5.update(chunk)
                await queue.put((idx, chunk))
        for _ in range(total_workers):
            await queue.put(None)

    async def worker(slot: int):
        nonlocal uploaded
        sender = senders[slot]
        while True:
            entry = await queue.get()
            if entry is None:
                return
            idx, chunk = entry
            req = (
                functions.upload.SaveBigFilePartRequest(file_id, idx, part_count, chunk)
                if is_big
                else functions.upload.SaveFilePartRequest(file_id, idx, chunk)
            )
            for attempt in range(5):
                try:
                    ok = await asyncio.wait_for(sender.send(req), timeout=60)
                    if not ok:
                        raise RuntimeError(f"Telegram rejected file part {idx}")
                    break
                except errors.FloodWaitError as e:
                    await asyncio.sleep(e.seconds + 1)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    if attempt == 4:
                        raise
                    sender = senders[slot] = await UPLOAD_POOL.replace(c, sender)
                    await asyncio.sleep(0.75 * (attempt + 1))
            uploaded += len(chunk)
            if progress_callback:
                await progress_callback(uploaded, size)

    try:
        async with asyncio.TaskGroup() as tg:
            tg.create_task(reader())
            for slot in range(conn_n):
                for _ in range(workers_per_sender):
                    tg.create_task(worker(slot))
    except* Exception as eg:
        raise eg.exceptions[0]

    if is_big:
        return InputFileBig(file_id, part_count, path.name)
    assert md5 is not None
    return InputFile(file_id, part_count, path.name, md5_checksum=md5.hexdigest())


async def split_file_lossless(path: Path, dur: int, out_dir: Path, depth: int = 0) -> list[Path]:
    """Losslessly split a >2 GB media file into <=1.9 GB parts using FFmpeg stream copy."""
    size = path.stat().st_size
    if size <= LIMIT:
        return [path]
    n_parts = max(2, math.ceil(size / SPLIT_TARGET))
    seg_time = max(2, int(dur / n_parts)) if dur > 0 else 1800
    sub_dir = out_dir / f"s{depth}_{secrets.token_hex(2)}"
    sub_dir.mkdir(parents=True, exist_ok=True)
    ext = path.suffix or ".mp4"
    pattern = str(sub_dir / f"part_%03d{ext}")
    code, _, err = await run(
        FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(path), "-c", "copy", "-map", "0",
        "-f", "segment", "-segment_time", str(seg_time),
        "-reset_timestamps", "1", "-movflags", "+faststart", pattern,
        timeout=600,
    )
    parts = sorted(sub_dir.glob(f"part_*{ext}"))
    if code != 0 or not parts:
        msg = err.decode("utf-8", "replace").strip().splitlines()
        raise Failure(f"Could not split file over 2 GB: {msg[-1] if msg else f'FFmpeg exit {code}'}")
    final: list[Path] = []
    for p in parts:
        if p.stat().st_size > LIMIT and depth < 2:
            _, _, p_dur = await probe(p)
            final.extend(await split_file_lossless(p, p_dur, out_dir, depth + 1))
        else:
            final.append(p)
    return final


async def _send_one_file(
    path: Path, caption: str, title: str, uploader: str, job: Job, req: "Request", status: Status, prefix: str
) -> None:
    size = path.stat().st_size
    if size > LIMIT:
        raise Failure(f"Part is {human(size)}, still over Telegram's 2 GB limit.")
    audio = path.suffix.lower() in (".mp3", ".m4a", ".opus", ".ogg", ".flac", ".wav", ".aac")
    w, h, dur = await probe(path)
    t0 = time.monotonic()

    async def progress(sent_bytes: int, total: int):
        pct = min(100.0, sent_bytes * 100 / max(total, 1))
        elapsed = max(time.monotonic() - t0, 0.1)
        rate = sent_bytes / elapsed
        eta = (total - sent_bytes) / rate if rate > 0 else 0
        job.stage = f"Uploading {pct:.0f}%"
        await status.set(
            f"{prefix}⬆️ {pbar(pct)} · {human(rate)}/s · {clock(eta)} left ({human(sent_bytes)} / {human(total)})"
        )

    with tempfile.TemporaryDirectory() as tmp:
        job.stage = "Uploading 0%"
        await status.set(f"{prefix}⬆️ {pbar(0)} · 0 B / {human(size)}", force=True)
        if audio:
            attrs = [DocumentAttributeAudio(duration=dur, title=title[:64], performer=uploader[:64])]
            uploaded = await fast_upload(client, path, size, progress)
            thumb = None
        else:
            attrs = [DocumentAttributeVideo(duration=dur, w=w, h=h, supports_streaming=True)]
            # Generate thumbnail concurrently while uploading the video
            uploaded, thumb = await asyncio.gather(
                fast_upload(client, path, size, progress),
                thumbnail(path, dur, tmp),
            )
        for attempt in range(3):
            try:
                await client.send_file(
                    req.chat, uploaded, caption=caption[:1000], reply_to=req.msg_id,
                    thumb=thumb, attributes=attrs, supports_streaming=not audio,
                )
                break
            except errors.FloodWaitError as e:
                await asyncio.sleep(e.seconds + 1)
            except (asyncio.TimeoutError, ConnectionError, OSError):
                if attempt == 2:
                    raise
                await asyncio.sleep(2 * (attempt + 1))


async def send(item: dict, job: Job, req: "Request", status: Status, prefix: str) -> None:
    path: Path = item["path"]
    size = path.stat().st_size
    if size > LIMIT:
        if not CFG.get("auto_split", True) or not FFMPEG or not Path(FFMPEG).exists():
            raise Failure(
                f"The file is {human(size)}, over Telegram's 2 GB limit. "
                f"Enable Auto-Split in /settings or pick a lower quality. It's saved on the PC:\n{path}"
            )
        _, _, dur = await probe(path)
        job.stage = "Splitting >2 GB"
        await status.set(f"{prefix}✂️ File is {human(size)} (>2 GB) — splitting losslessly into parts…", force=True)
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=TMP_ROOT, prefix="split_") as split_tmp:
            parts = await split_file_lossless(path, dur, Path(split_tmp))
            for idx, part in enumerate(parts, 1):
                p_prefix = f"{prefix}[Part {idx}/{len(parts)}] "
                p_cap = f"{item['title'][:940]} (Part {idx}/{len(parts)})"
                await _send_one_file(part, p_cap, item["title"], item["uploader"], job, req, status, p_prefix)
    else:
        await _send_one_file(path, item["title"], item["title"], item["uploader"], job, req, status, prefix)

    if not CFG["keep_files"]:
        path.unlink(missing_ok=True)


# ---------- requests (a link the user sent) and jobs (a button they tapped) ----------
class Request:
    def __init__(self, chat, msg_id, url, title, urls, section, scraped: scraper.ScrapedMedia | None = None):
        self.chat, self.msg_id, self.url, self.title, self.urls, self.section = chat, msg_id, url, title, urls, section
        self.scraped = scraped
        self.made = time.time()


REQUESTS: dict[str, Request] = {}
JOBS: dict[str, Job] = {}
BG_TASKS: set[asyncio.Task] = set()
RECENT_TAPS: dict[tuple[str, str], float] = {}

PARALLEL = max(1, int(CFG["parallel"]))
DL_SLOTS = asyncio.Semaphore(PARALLEL)
UL_SLOTS = asyncio.Semaphore(max(1, min(2, PARALLEL)))


def spawn_bg(coro) -> asyncio.Task:
    task = asyncio.create_task(coro)
    BG_TASKS.add(task)

    def _done(t: asyncio.Task):
        BG_TASKS.discard(t)
        if not t.cancelled() and (exc := t.exception()):
            log.error("Background task failed: %s", exc, exc_info=exc)

    task.add_done_callback(_done)
    return task


async def run_job(jid: str, job: Job, rid: str, req: Request, choice: str, status: Status) -> None:
    sent, failed = 0, []
    n = len(req.urls)
    done = ""
    is_error = False
    log.info("Job %s started (%s, %d item(s))", jid, choice, n)
    try:
        for i, url in enumerate(req.urls, 1):
            prefix = f"[{i}/{n}] " if n > 1 else ""
            try:
                job.stage = "Queued for download"
                async with DL_SLOTS:
                    if req.scraped is not None:
                        item = await download_scraped(job, req.scraped, choice, req.section, status, prefix)
                    else:
                        item = await download(job, url, choice, req.section, status, prefix)
                job.stage = "Queued for upload"
                async with UL_SLOTS:
                    await send(item, job, req, status, prefix)
                sent += 1
            except Failure as e:
                if n == 1:
                    raise
                failed.append(f"{i}: {str(e).splitlines()[0][:150]}")
        if n == 1:
            await status.delete()  # the video itself is the answer
            log.info("Job %s completed (%s)", jid, choice)
            return
        done = f"✅ Sent {sent} of {n}." + ("".join(f"\n❌ {f}" for f in failed[:10]) if failed else "")
        log.info("Job %s completed playlist: %d/%d sent", jid, sent, n)
    except asyncio.CancelledError:
        done = "✖ Cancelled." + (f" {sent} of {n} were sent." if n > 1 else "")
        log.info("Job %s cancelled", jid)
    except Failure as e:
        done = f"❌ {e}"
        is_error = True
        log.warning("Job %s failed: %s", jid, e)
    except Exception as e:  # never leave a job stuck on "Downloading"
        done = f"❌ Something went wrong: {e}"
        is_error = True
        log.exception("Job %s crashed", jid)
    finally:
        JOBS.pop(jid, None)

    if is_error and rid in REQUESTS:
        btns = [Button.inline("🔄 Retry", f"q:{rid}:{choice}".encode())]
        if req.scraped is None and n == 1:
            btns.append(Button.inline("🔎 Try Scraper", f"sc:{rid}".encode()))
        status.buttons = [btns]
    else:
        status.buttons = None
    await status.set(done, force=True, final=True)


async def start_job(rid: str, req: Request, choice: str, *, edit_msg=None) -> None:
    jid = secrets.token_hex(4)
    head = f"{choice_label(choice, req)} · {req.title[:80]}"
    cancel_btn = [Button.inline("✖ Cancel", f"x:{jid}".encode())]
    if edit_msg is not None:
        await edit_msg.edit(f"{head}\n⏳ Queued…", buttons=cancel_btn)
        msg = edit_msg
    else:
        msg = await client.send_message(req.chat, f"{head}\n⏳ Queued…", reply_to=req.msg_id, buttons=cancel_btn)
    status = Status(msg, head, buttons=cancel_btn)
    job = JOBS[jid] = Job(req.title, choice)
    job.task = asyncio.create_task(run_job(jid, job, rid, req, choice, status))


def pick_quick_scraped(media: scraper.ScrapedMedia, q: str) -> str:
    if q in AUDIO_CHOICES:
        return q
    if q == "best" or not q.isdigit():
        return "s0"
    target = int(q)
    for idx, v in enumerate(media.variants):
        if v.height and v.height <= target:
            return f"s{idx}"
    return "s0"


def choice_label(choice: str, req: Request | None = None) -> str:
    if choice in ("mp3", "m4a", "opus", "flac", "wav", "best"):
        return {
            "mp3": "🎵 MP3", "m4a": "🎵 M4A", "opus": "🎵 OPUS",
            "flac": "🎵 FLAC", "wav": "🎵 WAV", "best": "🎬 Best",
        }[choice]
    if choice.startswith("s") and choice[1:].isdigit() and req and req.scraped:
        idx = int(choice[1:])
        if 0 <= idx < len(req.scraped.variants):
            v = req.scraped.variants[idx]
            return f"🔓 {v.label}" if v.encryption == "aes-128" else f"🎬 {v.label}"
    return f"🎬 {choice}p"


async def show_scraped_choices(msg, rid: str, req: Request, media: scraper.ScrapedMedia) -> None:
    b = lambda text, choice: Button.inline(text, f"q:{rid}:{choice}".encode())
    cut = f"\n✂️ Only {req.section[0]}–{req.section[1]}" if req.section else ""
    scale = 1.0
    if req.section and media.duration:
        scale = max(0.0, min(1.0, (secs(req.section[1]) - secs(req.section[0])) / media.duration))

    video_btns = []
    any_over = False
    for idx, v in enumerate(media.variants[:6]):
        est = v.size_est * scale
        over = est > LIMIT
        any_over = any_over or over
        text = v.label + (f" · {human(est)}" if est else "") + (" ⚠️" if over else "")
        video_btns.append(b(text, f"s{idx}"))

    rows = [video_btns[i:i + 2] for i in range(0, len(video_btns), 2)]
    rows.append([b("🎵 MP3", "mp3"), b("🎵 M4A", "m4a"), b("🎵 OPUS", "opus"), b("🎵 FLAC", "flac")])
    enc = "🔓 AES-128" if media.encryption == "aes-128" else ""
    length = clock(media.duration) if media.duration else ""
    meta = " · ".join(x for x in (media.host, length, enc) if x)
    warn = "\n⚠️ = over Telegram's 2 GB limit" if any_over else ""
    await msg.edit(f"🎬 {req.title}\n{meta}{cut}{warn}", buttons=rows)


async def show_choices(msg, rid: str, req: Request, info: dict) -> None:
    b = lambda text, choice: Button.inline(text, f"q:{rid}:{choice}".encode())
    cut = f"\n✂️ Only {req.section[0]}–{req.section[1]}" if req.section else ""
    if info.get("_type") == "playlist":
        rows = [[b(f"All {len(req.urls)} · 1080p", "1080"), b("720p", "720")], [b("480p", "480"), b("🎵 MP3", "mp3")]]
        return await msg.edit(f"📃 {req.title}\n{len(req.urls)} videos · each one is sent as it's done", buttons=rows)
    heights = sorted(
        {f["height"] for f in info.get("formats") or [] if f.get("vcodec") not in (None, "none") and f.get("height")},
        reverse=True,
    )
    sizes, audio = sizes_of(info, heights)
    scale = 1.0
    if req.section and info.get("duration"):  # a section is only part of the video
        scale = max(0.0, min(1.0, (secs(req.section[1]) - secs(req.section[0])) / info["duration"]))
    label = lambda h: (
        f"{h}p"
        + (f" · {human(sizes[h] * scale)}" if h in sizes else "")
        + (" ⚠️" if sizes.get(h, 0) * scale > LIMIT else "")
    )
    video = [b(label(h), str(h)) for h in heights[:6]] or [b("🎬 Download", "best")]
    rows = [video[i:i + 2] for i in range(0, len(video), 2)]
    rows.append([b("🎵 MP3" + (f" · {human(audio * scale)}" if audio else ""), "mp3"), b("🎵 M4A", "m4a"), b("🎵 OPUS", "opus"), b("🎵 FLAC", "flac")])
    if "list=" in req.url:
        rows.append([Button.inline("📃 Whole playlist", f"pl:{rid}".encode())])
    who = info.get("uploader") or info.get("channel") or info.get("extractor_key") or ""
    length = clock(info["duration"]) if info.get("duration") else ""
    warn = "\n⚠️ = over Telegram's 2 GB limit" if any(v * scale > LIMIT for v in sizes.values()) else ""
    await msg.edit(f"🎬 {req.title}\n{' · '.join(x for x in (who, length) if x)}{cut}{warn}", buttons=rows)


async def open_link(chat, reply_to, url: str, section, playlist: bool = False, msg=None, force_scrape: bool = False) -> None:
    msg = msg or await client.send_message(chat, "🔎 Reading the link…", reply_to=reply_to)
    use_scraper = force_scrape or scraper.direct_kind(url) in ("hls", "dash")
    ytdlp_err: Failure | None = None
    info: dict | None = None

    if not use_scraper:
        try:
            info = await read_info(url, playlist)
        except Failure as e:
            ytdlp_err = e
            use_scraper = not playlist
        except Exception as e:
            log.exception("Unexpected error reading %s", url)
            return await msg.edit(f"❌ Could not read this link: {e}")

    if use_scraper:
        if ytdlp_err:
            try:
                await msg.edit("🔎 Trying Tako scraper (HLS / AES-128)…")
            except errors.RPCError:
                pass
        media = await scraper.scrape_url(url, _cookies if _has_cookies else "", force_browser=force_scrape)
        if media:
            if media.encryption == "drm":
                return await msg.edit("❌ DRM-protected stream (Widevine / PlayReady / FairPlay) — it can't be downloaded.")
            now = time.time()
            for k in [k for k, v in REQUESTS.items() if now - v.made > 86400]:
                REQUESTS.pop(k, None)
            rid = secrets.token_hex(4)
            req = Request(chat, reply_to, url, media.title or url, [url], section, scraped=media)
            REQUESTS[rid] = req
            qq = str(CFG.get("quick_quality") or "")
            if qq:
                return await start_job(rid, req, pick_quick_scraped(media, qq), edit_msg=msg)
            return await show_scraped_choices(msg, rid, req, media)
        if ytdlp_err:
            return await msg.edit(f"❌ {ytdlp_err}")
        return await msg.edit("❌ No downloadable video or HLS stream found on this page.")

    assert info is not None
    if info.get("is_live"):
        return await msg.edit("❌ This is a live stream. It can be downloaded once it has ended.")
    if info.get("_type") == "playlist":
        urls = [e["url"] for e in info.get("entries") or [] if isinstance(e.get("url"), str) and e["url"].startswith("http")]
        if not urls:
            return await msg.edit("❌ This playlist is empty, or its videos can't be listed.")
        section = None
    else:
        urls = [info.get("webpage_url") or url]
    # Forget links older than a day.
    now = time.time()
    for k in [k for k, v in REQUESTS.items() if now - v.made > 86400]:
        REQUESTS.pop(k, None)
    rid = secrets.token_hex(4)
    req = Request(chat, reply_to, url, info.get("title") or url, urls, section)
    REQUESTS[rid] = req
    qq = str(CFG.get("quick_quality") or "")
    if qq and info.get("_type") != "playlist":
        return await start_job(rid, req, qq, edit_msg=msg)
    await show_choices(msg, rid, req, info)


HELP = """Send me a link (YouTube, TikTok, Instagram, X, Reddit, Vimeo, ~1,800+ yt-dlp sites, direct .m3u8 streams, or any web page with an embedded/AES-128 HLS video).
I download it on your PC and send the video back here, up to 2 GB (or auto-split into lossless parts if larger).

• Tap a quality. Sizes are estimates; ⚠️ means over 2 GB.
• AES-128 encrypted HLS streams are decrypted automatically (🔓).
• Only part of a video: put the times after the link, e.g.
  https://youtu.be/… 1:30-2:45
• Playlists: send the playlist link, or tap “Whole playlist”.
• /settings configures Quick Mode, Auto-Split, Subtitles, SponsorBlock & more from your phone.
• /scrape <link> forces Tako's browser scraper (for JS players / embedded streams).
• /status shows active jobs and free disk space.
• /cancel cancels all active downloads.
• /update updates yt-dlp (do this when YouTube suddenly fails).

1080p is the safe pick for iPhone: 1440p and 4K come as VP9/AV1, which older iPhones may not play."""


QUICK_CYCLE = ["", "1080", "720", "best", "mp3"]
QUICK_LABELS = {"": "Ask every time", "1080": "Auto 1080p", "720": "Auto 720p", "best": "Auto Best", "mp3": "Auto MP3"}


def settings_view() -> tuple[str, list]:
    qq = str(CFG.get("quick_quality") or "")
    on = lambda k, default=False: "ON" if CFG.get(k, default) else "OFF"
    text = (
        "⚙️ **Bot Settings** (saved live to `bot/config.json`)\n\n"
        f"• Quick Mode: **{QUICK_LABELS.get(qq, qq)}**\n"
        f"• Auto-Split >2 GB: **{on('auto_split', True)}**\n"
        f"• Keep Files on PC: **{on('keep_files', True)}**\n"
        f"• Subtitles: **{on('subtitles')}** (`{CFG.get('subtitle_langs', 'en.*')}`)\n"
        f"• Embed Cover Art: **{on('embed_thumbnail')}**\n"
        f"• SponsorBlock: **{on('sponsorblock')}**"
    )
    rows = [
        [Button.inline(f"⚡ Quick Mode: {QUICK_LABELS.get(qq, qq)}", b"set:quick_quality")],
        [
            Button.inline(f"✂️ Auto-Split: {on('auto_split', True)}", b"set:auto_split"),
            Button.inline(f"💾 Keep Files: {on('keep_files', True)}", b"set:keep_files"),
        ],
        [
            Button.inline(f"💬 Subtitles: {on('subtitles')}", b"set:subtitles"),
            Button.inline(f"🖼 Cover Art: {on('embed_thumbnail')}", b"set:embed_thumbnail"),
        ],
        [Button.inline(f"⏭ SponsorBlock: {on('sponsorblock')}", b"set:sponsorblock")],
    ]
    return text, rows


def format_status() -> str:
    up = clock(time.monotonic() - STARTED_AT)
    try:
        free = human(shutil.disk_usage(OUT).free) if OUT.exists() else "unknown"
    except OSError:
        free = "unknown"
    lines = [f"🟢 Running · uptime {up} · {free} free in {OUT.name}"]
    if not JOBS:
        lines.append("No active jobs.")
    else:
        lines.append(f"Active jobs ({len(JOBS)}):")
        for jid, job in list(JOBS.items()):
            lines.append(f"• {choice_label(job.choice)} · {job.title[:45]} — {job.stage}")
    return "\n".join(lines)


def build_client() -> TelegramClient:
    c = TelegramClient(
        str(HERE / "grabmoji-bot"), int(CFG["api_id"]), CFG["api_hash"],
        connection_retries=-1, retry_delay=2, auto_reconnect=True, flood_sleep_threshold=60,
    )

    @c.on(events.NewMessage(incoming=True))
    async def on_message(ev):
        if ev.sender_id not in ALLOWED:
            if not ALLOWED:  # first run: tell the owner which ID to put in config.json
                await ev.reply(
                    f"This bot is private. Your Telegram user ID is {ev.sender_id}.\n"
                    'Add it to "allowed_users" in bot\\config.json on the PC, then restart the bot.'
                )
            return
        text = (ev.raw_text or "").strip()
        cmd = text.split()[0].split("@")[0].lower() if text.startswith("/") else ""
        if cmd in ("/start", "/help"):
            return await ev.reply(HELP, link_preview=False)
        if cmd == "/settings":
            s_text, s_btns = settings_view()
            return await ev.reply(s_text, buttons=s_btns)
        if cmd == "/status":
            return await ev.reply(format_status())
        if cmd == "/cancel":
            if not JOBS:
                return await ev.reply("Nothing is running right now.")
            count = len(JOBS)
            for job in list(JOBS.values()):
                await job.cancel()
            return await ev.reply(f"Cancelling {count} job(s)…")
        if cmd == "/update":
            if JOBS:
                return await ev.reply("Wait for active downloads to finish (or /cancel them) before updating yt-dlp.")
            msg = await ev.reply("Updating yt-dlp…")
            try:
                code, out, err = await run(YTDLP, "-U", timeout=300)
            except FileNotFoundError:
                return await msg.edit(f"❌ yt-dlp wasn't found — run {INSTALL_CMD} on the machine.")
            except asyncio.TimeoutError:
                return await msg.edit("❌ Update timed out.")
            lines = [l.strip() for l in (out + b"\n" + err).decode("utf-8", "replace").splitlines() if l.strip()]
            tail = "\n".join(lines[-3:]) or ("Up to date" if code == 0 else "Update failed")
            return await msg.edit(
                tail + ("" if code == 0 else f"\n\nIf it keeps failing, {UPGRADE_HINT} on the host machine.")
            )

        force_scrape = cmd == "/scrape"
        urls = list(dict.fromkeys(u.rstrip(").,>]}!?;:'\"") for u in URL.findall(text)))
        if not urls:
            if force_scrape:
                return await ev.reply("Usage: /scrape <link>")
            return await ev.reply("Send me a link to a video. /help shows what I can do.")
        m = SECTION.search(URL.sub(" ", text))
        section = (m.group(1), m.group(2)) if m and len(urls) == 1 and secs(m.group(2)) > secs(m.group(1)) else None
        for url in urls[:5]:
            spawn_bg(open_link(ev.chat_id, ev.id, url, section, force_scrape=force_scrape))
        if len(urls) > 5:
            await ev.reply(f"Opening the first 5 of {len(urls)} links.")

    @c.on(events.CallbackQuery())
    async def on_button(ev):
        if ev.sender_id not in ALLOWED:
            return await ev.answer("This bot is private.")
        try:
            kind, rid, *rest = ev.data.decode("utf-8").split(":")
        except (UnicodeDecodeError, ValueError):
            return await ev.answer("Invalid button.")
        if kind == "set":
            if rid == "quick_quality":
                cur = str(CFG.get("quick_quality") or "")
                nxt = QUICK_CYCLE[(QUICK_CYCLE.index(cur) + 1) % len(QUICK_CYCLE)] if cur in QUICK_CYCLE else ""
                CFG["quick_quality"] = nxt
            elif rid in ("auto_split", "keep_files", "subtitles", "embed_thumbnail", "sponsorblock"):
                CFG[rid] = not bool(CFG.get(rid, False))
            else:
                return await ev.answer("Unknown setting.")
            try:
                save_config()
            except OSError as e:
                log.warning("Could not save config.json: %s", e)
            s_text, s_btns = settings_view()
            await ev.answer("Saved")
            try:
                await ev.edit(s_text, buttons=s_btns)
            except errors.MessageNotModifiedError:
                pass
            return
        if kind == "x":
            job = JOBS.get(rid)
            await ev.answer("Cancelling…" if job else "Already finished.")
            if job:
                await job.cancel()
            return
        req = REQUESTS.get(rid)
        if not req:
            return await ev.answer("This link has expired. Send it again.", alert=True)
        if kind == "pl":
            await ev.answer()
            msg = await ev.get_message()
            spawn_bg(open_link(req.chat, req.msg_id, req.url, None, playlist=True, msg=msg))
            return
        if kind == "sc":
            await ev.answer("Trying Tako scraper…")
            msg = await ev.get_message()
            spawn_bg(open_link(req.chat, req.msg_id, req.url, req.section, msg=msg, force_scrape=True))
            return
        if kind == "q" and rest:
            choice = rest[0]
            now = time.monotonic()
            tap_key = (rid, choice)
            if now - RECENT_TAPS.get(tap_key, 0.0) < 2.5:
                return await ev.answer("Already added to the queue.")
            RECENT_TAPS[tap_key] = now
            if len(RECENT_TAPS) > 200:
                for k in [k for k, t in RECENT_TAPS.items() if now - t > 10]:
                    RECENT_TAPS.pop(k, None)
            await ev.answer("Added to the queue")
            await start_job(rid, req, choice)

    return c


client: TelegramClient | None = None
lock = None


async def shutdown() -> None:
    tasks = [j.task for j in list(JOBS.values()) if j.task and not j.task.done()] + list(BG_TASKS)
    if tasks:
        log.info("Shutting down: cancelling %d active task(s)…", len(tasks))
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    await UPLOAD_POOL.close()
    if client and client.is_connected():
        await client.disconnect()


async def main() -> None:
    global client, lock
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # the console's code page can't show every title
    setup_logging()
    if not NATIVE_PATH.exists():
        sys.exit(f"Missing {NATIVE_PATH}. Install the native helper first: {INSTALL_CMD}")
    missing = [k for k in ("api_id", "api_hash", "bot_token") if not CFG[k]]
    if missing:
        sys.exit(f'Fill in {", ".join(missing)} in {CFG_PATH} first (see README.md, "Telegram bot").')
    # One copy at a time: a second one would answer every message too (and an old one keeps the old settings).
    lock = open(HERE / "bot.lock", "a+")
    try:
        if IS_WIN:
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit("The bot is already running in another window. Close that one first (to restart it).")

    OUT.mkdir(parents=True, exist_ok=True)
    # Clean any leftover partial download dirs from a previous crash/hard kill.
    if TMP_ROOT.exists():
        shutil.rmtree(TMP_ROOT, ignore_errors=True)
    if _cookies and not _has_cookies:
        log.warning("cookies_file is set to %s, but the file does not exist — running without cookies.", _cookies)

    client = build_client()
    while True:
        try:
            await client.start(bot_token=CFG["bot_token"])
            break
        except (ConnectionError, OSError, asyncio.TimeoutError) as e:
            log.warning("Could not connect to Telegram (%s) — retrying in 5s…", e)
            await asyncio.sleep(5)
    try:
        await client(functions.bots.SetBotCommandsRequest(
            scope=BotCommandScopeDefault(),
            lang_code="",
            commands=[
                BotCommand("help", "Show how to use the bot"),
                BotCommand("settings", "Configure Quick Mode, Auto-Split, Subtitles & more"),
                BotCommand("scrape", "Force Tako browser scraper on a link"),
                BotCommand("status", "Show active downloads and disk space"),
                BotCommand("cancel", "Cancel all active downloads"),
                BotCommand("update", "Update yt-dlp"),
            ],
        ))
    except errors.RPCError as e:
        log.debug("Could not register bot commands: %s", e)

    me = await client.get_me()
    log.info("Tako bot is running as @%s. Files go to %s", me.username, OUT)
    log.info(
        "Parallel downloads: %d | Fragments: %d | Upload connections: %d",
        PARALLEL, CONCURRENT_FRAGMENTS, UPLOAD_CONNECTIONS,
    )
    log.info("Allowed users: %s", ", ".join(map(str, sorted(ALLOWED))) or "none yet — message the bot to see your ID")
    log.info("Close this window or press Ctrl+C to stop the bot.")
    try:
        await client.run_until_disconnected()
    finally:
        await shutdown()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass

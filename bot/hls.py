"""Tako HLS (.m3u8) parser, AES-128 decryptor, and resilient downloader.

Python port of Tako's hls.js + offscreen.js:
- Parses master & media playlists, separate audio tracks, #EXT-X-MAP (fMP4), #EXT-X-BYTERANGE.
- Decrypts AES-128-CBC segments (including key rotation, explicit IV or media-sequence IV,
  and multi-KEY fallback lines where AES-128 sits alongside DRM alternatives).
- Rejects DRM-protected streams (Widevine / PlayReady / FairPlay / SAMPLE-AES) clearly.
- Downloads segments in parallel with adaptive per-host throttling, stall timeouts,
  exponential backoff, automatic playlist refresh on expired tokens, and bounded-memory
  in-order disk streaming.
- Remuxes to MP4 (or extracts MP3/M4A / cuts sections) with FFmpeg for universal playback.
"""
from __future__ import annotations

import asyncio
import http.cookiejar
import logging
import os
import random
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable
from urllib.parse import urljoin, urlparse

import aiohttp
from cryptography.hazmat.primitives import padding as sym_padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

log = logging.getLogger("grabmoji.hls")

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

MAX_PARALLEL = 4      # requests at once per host (shrinks when host pushes back)
MAX_TRIES = 8         # per segment: waits of 1, 2, 4, 8, 16, 30, 30 s
STALL_SECS = 45.0     # no bytes for this long = dead connection
AHEAD = 48            # max segments workers may run ahead of the disk writer

DRM_KEYFORMAT = re.compile(r"streamingkeydelivery|widevine|playready|edef8ba9|9a04f079", re.I)
ATTR_RE = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)')
RANK = {"none": 0, "aes-128": 1, "drm": 2}


class HlsError(Exception):
    """User-facing HLS or direct download error."""

    def __init__(self, message: str, status: int = 0, *, retry_after: float = 0.0, bad_data: bool = False):
        super().__init__(message)
        self.status = status
        self.retry_after = retry_after
        self.bad_data = bad_data


@dataclass
class KeyInfo:
    url: str = ""
    iv: str | None = None
    seq: int = 0
    drm: bool = False


@dataclass
class Segment:
    url: str
    byte_range: tuple[int, int] | None = None
    key: KeyInfo | None = None
    init_map: Segment | None = None
    seq: int = 0
    is_map: bool = False


@dataclass
class Variant:
    url: str
    bandwidth: int = 0
    resolution: str = ""
    height: int = 0
    audio_group: str | None = None
    separate_audio: bool = False
    audio_url: str | None = None
    encryption: str = "none"
    duration: float = 0.0


@dataclass
class AudioTrack:
    group: str
    name: str
    url: str
    default: bool = False


@dataclass
class Playlist:
    master: bool = False
    variants: list[Variant] = field(default_factory=list)
    audio: list[AudioTrack] = field(default_factory=list)
    iframes_only: bool = False
    segments: list[Segment] = field(default_factory=list)
    init: Segment | None = None
    encryption: str = "none"   # 'none' | 'aes-128' | 'drm'
    encrypted: bool = False    # True only for DRM
    live: bool = True
    duration: float = 0.0


# ---------- Playlist parsing (exact port of hls.js) ----------
def parse_attrs(s: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for m in ATTR_RE.finditer(s):
        out[m.group(1)] = m.group(2).strip('"')
    return out


def parse_range(spec: str, prev_end: int) -> tuple[int, int]:
    parts = spec.split("@", 1)
    length = int(parts[0])
    start = int(parts[1]) if len(parts) > 1 and parts[1].strip().isdigit() else prev_end + 1
    return start, start + length - 1


def key_kind(a: dict[str, str]) -> str:
    method = a.get("METHOD", "")
    if not method or method == "NONE":
        return "none"
    keyformat = a.get("KEYFORMAT") or "identity"
    uri = a.get("URI", "")
    if method == "AES-128" and keyformat == "identity" and uri and not uri.lower().startswith("skd:"):
        return "aes-128"
    return "drm"


def download_parts(pl: Playlist) -> list[Segment]:
    parts: list[Segment] = []
    last_map: Segment | None = None
    for s in pl.segments:
        if s.init_map and s.init_map is not last_map:
            parts.append(s.init_map)
            last_map = s.init_map
        parts.append(s)
    return parts


def parse_playlist(text: str, base_url: str) -> Playlist:
    text = text.lstrip("\ufeff")
    if not text.lstrip().startswith("#EXTM3U"):
        raise HlsError("Not an HLS playlist", status=-1)
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    pl = Playlist()

    current_map: Segment | None = None
    pending_inf: dict[str, str] | None = None
    pending_range: str | None = None
    seg_dur = 0.0
    last_end = -1
    key: KeyInfo | None = None
    key_alt = False
    seq = 0

    def note(kind: str) -> None:
        if RANK[kind] > RANK[pl.encryption]:
            pl.encryption = kind

    for line in lines:
        if not line.startswith("#EXT-X-KEY:"):
            key_alt = False
        if line.startswith("#EXT-X-STREAM-INF:"):
            pl.master = True
            pending_inf = parse_attrs(line[18:])
        elif line.startswith("#EXT-X-MEDIA:"):
            a = parse_attrs(line[13:])
            if a.get("TYPE") == "AUDIO" and a.get("URI"):
                pl.audio.append(AudioTrack(
                    group=a.get("GROUP-ID", ""),
                    name=a.get("NAME", ""),
                    url=urljoin(base_url, a["URI"]),
                    default=a.get("DEFAULT", "").upper() == "YES",
                ))
        elif line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                seq = int(line[22:].strip())
            except ValueError:
                seq = 0
        elif line.startswith("#EXT-X-SESSION-KEY:"):
            note(key_kind(parse_attrs(line[19:])))
        elif line.startswith("#EXT-X-KEY:"):
            a = parse_attrs(line[11:])
            kind = key_kind(a)
            if kind == "aes-128":
                key = KeyInfo(url=urljoin(base_url, a["URI"]), iv=a.get("IV") or None)
            elif kind == "none":
                key = None
            elif not (key and key.url and key_alt and DRM_KEYFORMAT.search(a.get("KEYFORMAT", ""))):
                key = KeyInfo(drm=True)
            key_alt = True
        elif line.startswith("#EXT-X-MAP:"):
            a = parse_attrs(line[11:])
            if a.get("URI"):
                br = parse_range(a["BYTERANGE"], -1) if a.get("BYTERANGE") else None
                k = KeyInfo(url=key.url, iv=key.iv, seq=seq, drm=key.drm) if key else None
                current_map = Segment(url=urljoin(base_url, a["URI"]), byte_range=br, key=k, seq=seq, is_map=True)
                if pl.init is None:
                    pl.init = current_map
        elif line == "#EXT-X-I-FRAMES-ONLY":
            pl.iframes_only = True
        elif line.startswith("#EXTINF:"):
            try:
                seg_dur = float(line[8:].split(",", 1)[0])
            except ValueError:
                seg_dur = 0.0
        elif line.startswith("#EXT-X-BYTERANGE:"):
            pending_range = line[17:].strip()
        elif line == "#EXT-X-ENDLIST" or line.upper() == "#EXT-X-PLAYLIST-TYPE:VOD":
            pl.live = False
        elif not line.startswith("#"):
            if pending_inf is not None:
                res = pending_inf.get("RESOLUTION", "")
                h = 0
                if "x" in res.lower():
                    try:
                        h = int(res.lower().split("x", 1)[1])
                    except ValueError:
                        h = 0
                try:
                    bw = int(pending_inf.get("BANDWIDTH") or 0)
                except ValueError:
                    bw = 0
                pl.variants.append(Variant(
                    url=urljoin(base_url, line),
                    bandwidth=bw,
                    resolution=res,
                    height=h,
                    audio_group=pending_inf.get("AUDIO") or None,
                    encryption=pl.encryption,
                ))
                pending_inf = None
            else:
                k = KeyInfo(url=key.url, iv=key.iv, seq=seq, drm=key.drm) if key else None
                br = None
                if pending_range:
                    br = parse_range(pending_range, last_end)
                    last_end = br[1]
                    pending_range = None
                pl.segments.append(Segment(url=urljoin(base_url, line), byte_range=br, key=k, init_map=current_map, seq=seq))
                pl.duration += seg_dur
                seg_dur = 0.0
                seq += 1

    for part in download_parts(pl):
        note("none" if not part.key else ("drm" if part.key.drm else "aes-128"))
    pl.encrypted = pl.encryption == "drm"

    for v in pl.variants:
        if v.audio_group:
            tracks = [a for a in pl.audio if a.group == v.audio_group]
            if tracks:
                v.separate_audio = True
                chosen = next((a for a in tracks if a.default), tracks[0])
                v.audio_url = chosen.url

    pl.variants.sort(key=lambda v: (v.height, v.bandwidth), reverse=True)
    return pl


# ---------- AES-128-CBC decryption ----------
def segment_iv(key: KeyInfo) -> bytes:
    if key.iv:
        hex_str = re.sub(r"^0x", "", key.iv, flags=re.I).zfill(32)[-32:]
        return bytes.fromhex(hex_str)
    return int(key.seq).to_bytes(16, "big")


def decrypt_aes128(data: bytes, raw_key: bytes, iv: bytes) -> bytes:
    if len(raw_key) != 16:
        raise HlsError(f"Decryption key is {len(raw_key)} bytes, expected 16", bad_data=True)
    if not data or len(data) % 16 != 0:
        raise HlsError("Encrypted segment has invalid block size", bad_data=True)
    try:
        cipher = Cipher(algorithms.AES(raw_key), modes.CBC(iv))
        decryptor = cipher.decryptor()
        padded = decryptor.update(data) + decryptor.finalize()
        unpadder = sym_padding.PKCS7(128).unpadder()
        return unpadder.update(padded) + unpadder.finalize()
    except ValueError as e:
        raise HlsError(f"Decryption failed ({e})", bad_data=True)


# ---------- HTTP / Cookies / Per-host adaptive pool ----------
def build_headers(referer: str = "", origin: str = "") -> dict[str, str]:
    h = {"User-Agent": BROWSER_UA, "Accept": "*/*"}
    if referer:
        h["Referer"] = referer
        if not origin:
            p = urlparse(referer)
            if p.scheme and p.netloc:
                origin = f"{p.scheme}://{p.netloc}"
    if origin:
        h["Origin"] = origin
    return h


def load_cookie_jar(cookies_file: str) -> aiohttp.CookieJar:
    jar = aiohttp.CookieJar(unsafe=True)
    if not cookies_file or not Path(cookies_file).is_file():
        return jar
    try:
        moz = http.cookiejar.MozillaCookieJar()
        moz.load(cookies_file, ignore_discard=True, ignore_expires=True)
        for c in moz:
            domain = c.domain.lstrip(".")
            if not domain:
                continue
            scheme = "https" if c.secure else "http"
            jar.update_cookies({c.name: c.value}, response_url=aiohttp.client.URL(f"{scheme}://{domain}{c.path or '/'}"))
    except Exception as e:
        log.warning("Could not load cookies from %s: %s", cookies_file, e)
    return jar


def make_session(referer: str = "", origin: str = "", cookies_file: str = "") -> aiohttp.ClientSession:
    connector = aiohttp.TCPConnector(limit=32, limit_per_host=8, ttl_dns_cache=300)
    timeout = aiohttp.ClientTimeout(total=None, connect=20, sock_connect=20, sock_read=STALL_SECS)
    return aiohttp.ClientSession(
        headers=build_headers(referer, origin),
        cookie_jar=load_cookie_jar(cookies_file),
        connector=connector,
        timeout=timeout,
    )


class HostPool:
    """Adaptive per-host concurrency limiter (port of offscreen.js poolFor)."""

    def __init__(self, max_parallel: int = MAX_PARALLEL):
        self.max_parallel = max(1, max_parallel)
        self.limit = self.max_parallel
        self.active = 0
        self.streak = 0
        self.pause_until = 0.0
        self._cond = asyncio.Condition()

    async def acquire(self) -> None:
        async with self._cond:
            while True:
                wait = self.pause_until - time.monotonic()
                if wait > 0:
                    await asyncio.sleep(wait)
                    continue
                if self.active < self.limit:
                    self.active += 1
                    return
                await self._cond.wait()

    async def release(self) -> None:
        async with self._cond:
            self.active = max(0, self.active - 1)
            self._cond.notify_all()

    async def slow_down(self, pause_secs: float = 0.0) -> None:
        async with self._cond:
            self.limit = max(1, self.limit - 1)
            self.streak = 0
            if pause_secs > 0:
                self.pause_until = max(self.pause_until, time.monotonic() + pause_secs)

    async def ok(self) -> None:
        async with self._cond:
            self.streak += 1
            if self.streak >= 20 and self.limit < self.max_parallel:
                self.limit += 1
                self.streak = 0
                self._cond.notify_all()


async def _fetch_bytes(session: aiohttp.ClientSession, url: str, byte_range: tuple[int, int] | None = None) -> bytes:
    headers = {"Range": f"bytes={byte_range[0]}-{byte_range[1]}"} if byte_range else {}
    try:
        async with session.get(url, headers=headers, allow_redirects=True) as r:
            if r.status >= 400:
                ra = 0.0
                try:
                    ra = float(r.headers.get("Retry-After", "0"))
                except ValueError:
                    ra = 0.0
                raise HlsError(f"HTTP {r.status}", status=r.status, retry_after=ra)
            ct = (r.headers.get("Content-Type") or "").lower()
            if ct.startswith("text/html"):
                raise HlsError("got a web page instead of video data", status=r.status)
            expected = 0 if r.headers.get("Content-Encoding") else int(r.headers.get("Content-Length") or 0)
            chunks: list[bytes] = []
            got = 0
            async for chunk in r.content.iter_chunked(65536):
                chunks.append(chunk)
                got += len(chunk)
            if not got:
                raise HlsError("empty response")
            if expected and got != expected:
                raise HlsError(f"cut off ({got} of {expected} bytes)")
            data = b"".join(chunks)
            if byte_range and r.status == 200:
                data = data[byte_range[0]:byte_range[1] + 1]
            return data
    except HlsError:
        raise
    except asyncio.TimeoutError:
        raise HlsError("connection stalled")
    except aiohttp.ClientError as e:
        raise HlsError(f"network error ({e})")


async def fetch_playlist(session: aiohttp.ClientSession, url: str) -> tuple[Playlist, str]:
    last_exc: Exception | None = None
    for attempt in range(1, 4):
        try:
            async with session.get(url, allow_redirects=True) as r:
                if r.status >= 400:
                    raise HlsError(f"HTTP {r.status}", status=r.status)
                text = await r.text(errors="replace")
                final_url = str(r.url)
                return parse_playlist(text, final_url), final_url
        except HlsError as e:
            if e.status == -1 or attempt >= 3:
                raise
            last_exc = e
        except (asyncio.TimeoutError, aiohttp.ClientError) as e:
            last_exc = HlsError(f"could not load playlist ({e})")
            if attempt >= 3:
                raise last_exc
        await asyncio.sleep(2 ** attempt)
    raise last_exc or HlsError("could not load playlist")


class OrderedDiskWriter:
    """Writes completed segments to disk strictly in order so memory stays bounded."""

    def __init__(self, out_path: Path):
        self.out_path = out_path
        self.fh = open(out_path, "wb")
        self.pending: dict[int, bytes | None] = {}
        self.next_idx = 0
        self.written_bytes = 0

    def add(self, idx: int, data: bytes | None) -> None:
        self.pending[idx] = data
        while self.next_idx in self.pending:
            chunk = self.pending.pop(self.next_idx)
            self.next_idx += 1
            if chunk:
                self.fh.write(chunk)
                self.written_bytes += len(chunk)

    def close(self) -> None:
        if not self.fh.closed:
            self.fh.flush()
            self.fh.close()


ProgressCb = Callable[[int, int, int, str], Awaitable[None]]  # (done, total, bytes_so_far, note)


async def _download_media_stream(
    session: aiohttp.ClientSession,
    playlist_url: str,
    out_file: Path,
    *,
    parallel: int = MAX_PARALLEL,
    on_progress: ProgressCb | None = None,
) -> tuple[bool, int]:
    """Download a single HLS media playlist (decrypting AES-128) to `out_file`.
    Returns (is_fmp4, skipped_count).
    """
    pl, _ = await fetch_playlist(session, playlist_url)
    if pl.master:
        if not pl.variants:
            raise HlsError("Master playlist has no variants", status=-1)
        pl, _ = await fetch_playlist(session, pl.variants[0].url)
    if pl.encrypted:
        raise HlsError("DRM-protected stream (Widevine / PlayReady / FairPlay) — it can't be downloaded", status=-1)
    parts = download_parts(pl)
    if not parts:
        raise HlsError("The playlist has no segments", status=-1)

    total = len(parts)
    max_skip = max(2, total // 100)
    pools: dict[str, HostPool] = {}
    key_tasks: dict[str, asyncio.Task[bytes]] = {}
    done = 0
    skipped = 0
    note = ""

    def pool_for(u: str) -> HostPool:
        host = urlparse(u).hostname or ""
        if host not in pools:
            pools[host] = HostPool(parallel)
        return pools[host]

    async def get_key(key_url: str) -> bytes:
        task = key_tasks.get(key_url)
        if task is None or task.cancelled() or (task.done() and task.exception() is not None):
            async def _load() -> bytes:
                raw = await _fetch_bytes(session, key_url)
                if len(raw) != 16:
                    raise HlsError(f"Decryption key is {len(raw)} bytes, expected 16", bad_data=True)
                return raw

            task = asyncio.create_task(_load())
            key_tasks[key_url] = task
        return await task

    last_refresh = time.monotonic()
    refresh_lock = asyncio.Lock()

    async def refresh_links() -> None:
        nonlocal last_refresh
        async with refresh_lock:
            if time.monotonic() - last_refresh < 20.0:
                return
            try:
                fresh, _ = await fetch_playlist(session, playlist_url)
                by_seq = {s.seq: s for s in fresh.segments}
                maps: dict[int, Segment] = {}
                for p in parts:
                    if p.is_map:
                        continue
                    f = by_seq.get(p.seq)
                    if not f:
                        continue
                    if p.init_map and f.init_map and id(p.init_map) not in maps:
                        maps[id(p.init_map)] = f.init_map
                    p.url, p.key, p.byte_range = f.url, f.key, f.byte_range
                for p in parts:
                    if p.is_map and id(p) in maps:
                        f = maps[id(p)]
                        p.url, p.key, p.byte_range = f.url, f.key, f.byte_range
            except Exception:
                pass
            finally:
                last_refresh = time.monotonic()

    async def get_segment(idx: int) -> bytes | None:
        nonlocal skipped, note
        bad_data = 0
        for attempt in range(1, MAX_TRIES + 2):
            part = parts[idx]
            pool = pool_for(part.url)
            await pool.acquire()
            try:
                raw = await _fetch_bytes(session, part.url, part.byte_range)
                if part.key and not part.key.drm:
                    k_bytes = await get_key(part.key.url)
                    iv = segment_iv(part.key)
                    data = await asyncio.to_thread(decrypt_aes128, raw, k_bytes, iv)
                else:
                    data = raw
                await pool.ok()
                return data
            except HlsError as e:
                failure = e
            finally:
                await pool.release()

            if failure.bad_data:
                bad_data += 1
                if bad_data >= 3:
                    raise HlsError(f"Segment {idx + 1} of {total} couldn't be decrypted — the key doesn't match.")
            s = failure.status
            tries = 3 if (done == 0 and s in (401, 403)) else (4 if s in (404, 410) else MAX_TRIES)
            if attempt >= tries:
                if part.is_map or done == 0 or skipped >= max_skip:
                    raise HlsError(f"Segment {idx + 1} of {total} kept failing ({failure}) — host stopped serving this video.", status=s)
                skipped += 1
                note = f"skipped {skipped} segment{'s' if skipped > 1 else ''}"
                return None

            wait = min(failure.retry_after, 120.0) if failure.retry_after else min(30.0, 2 ** (attempt - 1)) + random.random() * 0.5
            await pool.slow_down(wait if s in (429, 503) else 0.0)
            if s in (401, 403, 404, 410) and attempt >= 2:
                await refresh_links()
            note = f"retrying ({failure})…"
            if on_progress:
                await on_progress(done, total, writer.written_bytes, note)
            await asyncio.sleep(wait)
        return None

    writer = OrderedDiskWriter(out_file)
    next_i = 0

    async def worker() -> None:
        nonlocal next_i, done, note
        while True:
            while next_i < total and next_i - writer.next_idx >= AHEAD:
                await asyncio.sleep(0.15)
            if next_i >= total:
                return
            i = next_i
            next_i += 1
            seg_data = await get_segment(i)
            writer.add(i, seg_data)
            done += 1
            if "skipped" not in note:
                note = ""
            if on_progress:
                await on_progress(done, total, writer.written_bytes, note)

    try:
        if on_progress:
            await on_progress(0, total, 0, "AES-128" if pl.encryption == "aes-128" else "")
        async with asyncio.TaskGroup() as tg:
            for _ in range(min(parallel, total)):
                tg.create_task(worker())
    except* HlsError as eg:
        raise eg.exceptions[0]
    except* Exception as eg:
        raise eg.exceptions[0]
    finally:
        for t in key_tasks.values():
            if not t.done():
                t.cancel()
        writer.close()

    return bool(pl.init), skipped


async def _run_ffmpeg(ffmpeg: str, args: list[str], env: dict[str, str], kill_tree_fn) -> tuple[int, bytes]:
    proc = await asyncio.create_subprocess_exec(
        ffmpeg, *args, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE, env=env,
        start_new_session=(os.name != "nt"),
    )
    try:
        _, err = await proc.communicate()
    except BaseException:
        if kill_tree_fn:
            await kill_tree_fn(proc)
        else:
            proc.kill()
        raise
    return proc.returncode, err


AUDIO_CHOICES = ("mp3", "m4a", "opus", "flac", "wav")


async def remux_to_output(
    ffmpeg: str,
    video_raw: Path,
    audio_raw: Path | None,
    out_path: Path,
    *,
    choice: str,
    section: tuple[str, str] | None,
    is_ts: bool,
    env: dict[str, str],
    kill_tree_fn,
) -> Path:
    """Remux raw HLS (.ts/.fmp4) or direct file into final MP4/MP3/M4A/OPUS/FLAC/WAV via FFmpeg."""
    if not ffmpeg or not Path(ffmpeg).exists():
        # No FFmpeg available: move raw file directly
        shutil.move(str(video_raw), str(out_path))
        return out_path

    trim_args = ["-ss", section[0], "-to", section[1]] if section else []
    inputs = ["-i", str(video_raw)]
    if audio_raw:
        inputs += ["-i", str(audio_raw)]

    if choice == "mp3":
        args = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, "-vn", "-c:a", "libmp3lame", "-q:a", "0", str(out_path)]
    elif choice == "m4a":
        args = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out_path)]
    elif choice == "opus":
        args = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, "-vn", "-c:a", "libopus", "-b:a", "160k", str(out_path)]
    elif choice == "flac":
        args = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, "-vn", "-c:a", "flac", str(out_path)]
    elif choice == "wav":
        args = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, "-vn", "-c:a", "pcm_s16le", str(out_path)]
    else:
        map_args = ["-map", "0:v:0", "-map", "1:a:0"] if audio_raw else ["-map", "0:v?", "-map", "0:a?"]
        bsf = ["-bsf:a", "aac_adtstoasc"] if is_ts else []
        args = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, *map_args, "-c", "copy", *bsf, "-movflags", "+faststart", str(out_path)]

    code, err = await _run_ffmpeg(ffmpeg, args, env, kill_tree_fn)
    if code != 0 and is_ts and choice not in AUDIO_CHOICES:
        # Retry without aac_adtstoasc (e.g. if audio is MP3/AC3 inside MPEG-TS)
        map_args = ["-map", "0:v:0", "-map", "1:a:0"] if audio_raw else ["-map", "0:v?", "-map", "0:a?"]
        args_retry = ["-hide_banner", "-loglevel", "error", "-y", *inputs, *trim_args, *map_args, "-c", "copy", "-movflags", "+faststart", str(out_path)]
        code, err = await _run_ffmpeg(ffmpeg, args_retry, env, kill_tree_fn)
    if code != 0 or not out_path.exists():
        msg = err.decode("utf-8", "replace").strip().splitlines()
        raise HlsError(f"FFmpeg remux failed: {msg[-1] if msg else f'exit {code}'}")
    return out_path


async def download_hls(
    playlist_url: str,
    out_path: Path,
    tmpdir: Path,
    *,
    audio_url: str | None = None,
    referer: str = "",
    origin: str = "",
    cookies_file: str = "",
    ffmpeg: str = "",
    choice: str = "best",
    section: tuple[str, str] | None = None,
    parallel: int = MAX_PARALLEL,
    on_progress: ProgressCb | None = None,
    on_stage: Callable[[str], Awaitable[None]] | None = None,
    env: dict[str, str] | None = None,
    kill_tree_fn=None,
) -> Path:
    """Full Tako HLS download: fetch, AES-128 decrypt, optional separate audio, and FFmpeg remux."""
    env = env or os.environ.copy()
    raw_video = tmpdir / "video.raw"
    raw_audio = tmpdir / "audio.raw" if audio_url else None

    async with make_session(referer, origin, cookies_file) as session:
        is_fmp4, _ = await _download_media_stream(
            session, playlist_url, raw_video, parallel=parallel, on_progress=on_progress
        )
        if audio_url and raw_audio:
            if on_stage:
                await on_stage("⬇️ Downloading separate audio track…")
            await _download_media_stream(session, audio_url, raw_audio, parallel=parallel)

    if on_stage:
        await on_stage("⚙️ Converting audio…" if choice in AUDIO_CHOICES else "⚙️ Remuxing to MP4…")

    return await remux_to_output(
        ffmpeg, raw_video, raw_audio, out_path,
        choice=choice, section=section, is_ts=not is_fmp4,
        env=env, kill_tree_fn=kill_tree_fn,
    )


async def download_direct_file(
    url: str,
    out_path: Path,
    tmpdir: Path,
    *,
    referer: str = "",
    origin: str = "",
    cookies_file: str = "",
    ffmpeg: str = "",
    choice: str = "best",
    section: tuple[str, str] | None = None,
    on_progress: Callable[[int, int], Awaitable[None]] | None = None,
    on_stage: Callable[[str], Awaitable[None]] | None = None,
    env: dict[str, str] | None = None,
    kill_tree_fn=None,
) -> Path:
    """Download a direct video/audio file with Range-resume (port of offscreen.js runFile)."""
    env = env or os.environ.copy()
    raw_file = tmpdir / ("direct" + (Path(urlparse(url).path).suffix or ".mp4"))
    got = 0
    total_bytes = 0
    restarts = 0

    async with make_session(referer, origin, cookies_file) as session:
        attempt = 0
        while True:
            attempt += 1
            headers = {"Range": f"bytes={got}-"} if got else {}
            try:
                async with session.get(url, headers=headers, allow_redirects=True) as r:
                    if r.status == 416 and got:
                        if total_bytes and got >= total_bytes:
                            break
                        restarts += 1
                        if restarts > 3:
                            raise HlsError("Server dropped the connection and doesn't support resuming", status=-1)
                        got = 0
                        continue
                    if r.status >= 400:
                        if r.status in (404, 410):
                            raise HlsError(f"File is gone from server (HTTP {r.status})", status=r.status)
                        raise HlsError(f"HTTP {r.status}", status=r.status)
                    ct = (r.headers.get("Content-Type") or "").lower()
                    if ct.startswith("text/html"):
                        raise HlsError("got a web page instead of the video", status=-1)
                    cr = r.headers.get("Content-Range") or ""
                    if got and r.status == 206:
                        m_start = re.search(r"bytes\s+(\d+)-", cr, re.I)
                        if not m_start or int(m_start.group(1)) != got:
                            restarts += 1
                            if restarts > 3:
                                raise HlsError("Server dropped the connection and doesn't support resuming", status=-1)
                            got = 0
                            continue
                        mode = "ab"
                    else:
                        mode = "wb"
                        if got:
                            restarts += 1
                            if restarts > 3:
                                raise HlsError("Server dropped the connection and doesn't support resuming", status=-1)
                            got = 0
                    if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
                        total_bytes = int(cr.rsplit("/", 1)[1])
                    elif r.status == 200 and not r.headers.get("Content-Encoding"):
                        total_bytes = int(r.headers.get("Content-Length") or 0) or total_bytes

                    with open(raw_file, mode) as fh:
                        async for chunk in r.content.iter_chunked(131072):
                            fh.write(chunk)
                            got += len(chunk)
                            attempt = 0
                            if on_progress:
                                await on_progress(got, total_bytes)
                    if total_bytes and got < total_bytes:
                        raise HlsError(f"connection closed early ({got} of {total_bytes} bytes)")
                    if not got:
                        raise HlsError("empty response")
                    break
            except HlsError as e:
                if e.status in (-1, 404, 410) or attempt >= MAX_TRIES:
                    raise
                await asyncio.sleep(min(30.0, 2 ** max(0, attempt - 1)))
            except (asyncio.TimeoutError, aiohttp.ClientError) as e:
                if attempt >= MAX_TRIES:
                    raise HlsError(f"Download kept failing ({e})")
                await asyncio.sleep(min(30.0, 2 ** max(0, attempt - 1)))

    if choice in AUDIO_CHOICES or section or out_path.suffix.lower() != raw_file.suffix.lower():
        if on_stage:
            await on_stage("⚙️ Converting audio…" if choice in AUDIO_CHOICES else "⚙️ Remuxing to MP4…")
        return await remux_to_output(
            ffmpeg, raw_file, None, out_path,
            choice=choice, section=section, is_ts=raw_file.suffix.lower() == ".ts",
            env=env, kill_tree_fn=kill_tree_fn,
        )
    shutil.move(str(raw_file), str(out_path))
    return out_path

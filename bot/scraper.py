"""Tako page & network scraper for the Telegram bot (Windows, macOS, and Linux).

When yt-dlp doesn't support a site (or when a direct .m3u8 / .mpd / video URL is sent),
this module finds playable HLS (.m3u8, including AES-128 encrypted), MPEG-DASH (.mpd),
and direct video streams using two stages:
  1. Fast HTML/iframe scrape (lightweight HTTP fetch with browser headers + cookies).
  2. Headless Chromium/Chrome/Edge/Brave CDP network sniffer (loads JS players and captures
     live .m3u8 / .mpd / .mp4 requests with their exact Referer/Origin).
"""
from __future__ import annotations

import asyncio
import html
import http.cookiejar
import json
import logging
import os
import re
import shutil
import signal
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlparse

import aiohttp

import hls

log = logging.getLogger("grabmoji.scraper")

IS_WIN = os.name == "nt"
TASKKILL = r"C:\Windows\System32\taskkill.exe"
CDP_SLOTS = asyncio.Semaphore(2)  # cap concurrent headless browsers to protect RAM/CPU

MEDIA_EXT_RE = re.compile(r"\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|mp3|m4a|opus|flac|wav)/?(?:[?#]|$)", re.I)
_URL_CHAR = r"""(?:\\/|[^\s"'<>\\`])"""
HLS_URL_RE = re.compile(rf"""https?:\\?/\\?/{_URL_CHAR}+?\.m3u8{_URL_CHAR}*""", re.I)
DASH_URL_RE = re.compile(rf"""https?:\\?/\\?/{_URL_CHAR}+?\.mpd{_URL_CHAR}*""", re.I)
VIDEO_URL_RE = re.compile(rf"""https?:\\?/\\?/{_URL_CHAR}+?\.(?:mp4|m4v|webm|mov){_URL_CHAR}*""", re.I)
TAG_SRC_RE = re.compile(r"""<(?:video|source|audio)\b[^>]*\bsrc=["']([^"']+)["']""", re.I)
OG_VIDEO_RE = re.compile(
    r"""<meta\b[^>]*(?:property=["']og:video(?::url|:secure_url)?["']|name=["']twitter:player:stream["'])[^>]*content=["']([^"']+)["']""",
    re.I,
)
OG_VIDEO_REV_RE = re.compile(
    r"""<meta\b[^>]*content=["']([^"']+)["'][^>]*(?:property=["']og:video(?::url|:secure_url)?["']|name=["']twitter:player:stream["'])""",
    re.I,
)
IFRAME_RE = re.compile(r"""<iframe\b[^>]*\bsrc=["']([^"']+)["']""", re.I)
TITLE_RE = re.compile(r"""<title[^>]*>(.*?)</title>""", re.I | re.S)
OG_TITLE_RE = re.compile(r"""<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']""", re.I)
SEGMENT_NOISE_RE = re.compile(r"(?:^|[/._-])(?:seg|segment|frag|fragment|chunk|part|media)[_-]?\d+\.(?:m4s|mp4|ts|aac)", re.I)
ISO_DUR_RE = re.compile(
    r"^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?"
    r"(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$",
    re.I,
)


@dataclass
class ScrapedVariant:
    label: str
    height: int
    url: str
    kind: str  # "hls" | "dash" | "file"
    audio_url: str | None = None
    bandwidth: int = 0
    size_est: float = 0.0
    encryption: str = "none"  # "none" | "aes-128" | "drm"
    referer: str = ""
    origin: str = ""


@dataclass
class ScrapedMedia:
    title: str
    page_url: str
    variants: list[ScrapedVariant] = field(default_factory=list)
    duration: float = 0.0
    encryption: str = "none"  # "none" | "aes-128" | "drm"
    live: bool = False
    host: str = ""


def find_browser() -> str | None:
    """Locate an installed Chromium-based browser on Windows, macOS, or Linux for headless CDP sniffing."""
    if IS_WIN:
        candidates = [
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("LocalAppData", "")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "BraveSoftware" / "Brave-Browser" / "Application" / "brave.exe",
        ]
        for p in candidates:
            if p.is_file():
                return str(p)
        return None

    if sys.platform == "darwin":
        mac_apps = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
        for app in mac_apps:
            if Path(app).is_file():
                return app

    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"):
        found = shutil.which(name)
        if found:
            return found
    return None


def direct_kind(url: str) -> str | None:
    p = urlparse(url)
    path = p.path.lower().rstrip("/")
    query = p.query.lower()
    if path.endswith(".m3u8") or ".m3u8" in query:
        return "hls"
    if path.endswith(".mpd") or ".mpd" in query:
        return "dash"
    if re.search(r"\.(mp4|m4v|webm|mov|mkv|mp3|m4a|opus|flac|wav)$", path):
        return "file"
    return None


def parse_iso_duration(s: str | None) -> float:
    if not s:
        return 0.0
    m = ISO_DUR_RE.match(s.strip())
    if not m:
        return 0.0
    y, mo, w, d, h, mi, sec = (float(v) if v else 0.0 for v in m.groups())
    return y * 31536000 + mo * 2592000 + w * 604800 + d * 86400 + h * 3600 + mi * 60 + sec


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def parse_mpd_info(xml_text: str) -> dict:
    """Parse an MPEG-DASH .mpd XML string for heights, duration, live status, DRM, and size estimates."""
    clean = xml_text.lstrip("\ufeff").strip()
    root = ET.fromstring(clean)
    if _local_tag(root.tag) != "MPD":
        raise ValueError("Not a DASH manifest")

    live = (root.attrib.get("type") or "static").lower() == "dynamic"
    duration = parse_iso_duration(root.attrib.get("mediaPresentationDuration"))
    period_sum = 0.0

    def node_has_drm(elem: ET.Element) -> bool:
        for ch in elem:
            if _local_tag(ch.tag) == "ContentProtection":
                if (ch.attrib.get("value") or "").strip().lower() != "none":
                    return True
        return False

    mpd_drm = node_has_drm(root)
    videos: list[tuple[int, int, str, bool]] = []  # (height, bw, codecs, drm)
    audios: list[tuple[int, bool]] = []            # (bw, drm)
    saw_clear_v = saw_drm_v = saw_clear_a = saw_drm_a = False

    for period in [c for c in root if _local_tag(c.tag) == "Period"]:
        period_sum += parse_iso_duration(period.attrib.get("duration"))
        p_drm = mpd_drm or node_has_drm(period)
        for aset in [c for c in period if _local_tag(c.tag) == "AdaptationSet"]:
            if any(_local_tag(r.tag) == "Role" and (r.attrib.get("value") or "").lower() == "trickmode" for r in aset):
                continue
            as_drm = p_drm or node_has_drm(aset)
            as_mime = (aset.attrib.get("mimeType") or "").lower()
            as_ct = (aset.attrib.get("contentType") or "").lower()
            as_codecs = aset.attrib.get("codecs") or ""
            as_h = int(aset.attrib.get("height") or 0)
            for rep in [c for c in aset if _local_tag(c.tag) == "Representation"]:
                drm = as_drm or node_has_drm(rep)
                mime = (rep.attrib.get("mimeType") or as_mime).lower()
                codecs = rep.attrib.get("codecs") or as_codecs
                h = int(rep.attrib.get("height") or as_h or 0)
                bw = int(rep.attrib.get("bandwidth") or 0)
                if as_ct in ("text", "image") or mime.startswith(("text/", "image/")):
                    continue
                is_audio = as_ct == "audio" or mime.startswith("audio/") or (
                    not mime.startswith("video/") and as_ct != "video" and not h
                    and bool(rep.attrib.get("audioSamplingRate") or aset.attrib.get("audioSamplingRate"))
                )
                if is_audio:
                    if drm:
                        saw_drm_a = True
                    else:
                        saw_clear_a = True
                    audios.append((bw, drm))
                elif as_ct == "video" or mime.startswith("video/") or h > 0:
                    if drm:
                        saw_drm_v = True
                    else:
                        saw_clear_v = True
                    videos.append((h, bw, codecs, drm))

    if not duration and period_sum:
        duration = period_sum

    has_any = bool(videos or audios)
    encrypted = (
        ((bool(videos) and not saw_clear_v and saw_drm_v) or (not videos and not saw_clear_a and saw_drm_a))
        if has_any else mpd_drm
    )
    usable_v = videos if encrypted else [v for v in videos if not v[3]]
    usable_a = audios if encrypted else [a for a in audios if not a[1]]
    heights = sorted({v[0] for v in usable_v if v[0] > 0}, reverse=True)
    audio_bw = max((a[0] for a in usable_a), default=0)
    sizes: dict[int, float] = {}
    if duration:
        for h in heights:
            matching = [v for v in usable_v if v[0] == h]
            h264 = [v for v in matching if v[2].lower().startswith("avc1")]
            pool = h264 or matching
            best_bw = max((v[1] for v in pool), default=0)
            if best_bw:
                sizes[h] = ((best_bw + audio_bw) / 8.0) * duration
    return {
        "live": live,
        "duration": duration,
        "encrypted": encrypted,
        "encryption": "drm" if encrypted else "none",
        "heights": heights,
        "sizes": sizes,
    }


def _clean_url(raw: str, base_url: str) -> str:
    u = html.unescape(raw.strip()).replace(r"\/", "/")
    if u.startswith("//"):
        u = f"{urlparse(base_url).scheme or 'https'}:{u}"
    return urljoin(base_url, u)


def _extract_title(page_html: str, fallback: str) -> str:
    for rx in (OG_TITLE_RE, TITLE_RE):
        m = rx.search(page_html)
        if m:
            t = re.sub(r"\s+", " ", html.unescape(m.group(1))).strip()
            if t:
                return t
    return fallback


def _extract_candidates(page_html: str, base_url: str) -> tuple[list[tuple[str, str]], list[str]]:
    """Return ([(url, kind), ...], [iframe_urls])."""
    found: list[tuple[str, str]] = []
    seen: set[str] = set()

    def add(raw: str, kind: str) -> None:
        u = _clean_url(raw, base_url)
        if not u.startswith(("http://", "https://")) or u in seen:
            return
        if SEGMENT_NOISE_RE.search(urlparse(u).path):
            return
        seen.add(u)
        found.append((u, kind))

    for m in HLS_URL_RE.finditer(page_html):
        add(m.group(0), "hls")
    for m in DASH_URL_RE.finditer(page_html):
        add(m.group(0), "dash")
    for rx in (OG_VIDEO_RE, OG_VIDEO_REV_RE, TAG_SRC_RE):
        for m in rx.finditer(page_html):
            u = _clean_url(m.group(1), base_url)
            low = u.lower()
            add(u, "hls" if ".m3u8" in low else ("dash" if ".mpd" in low else "file"))
    for m in VIDEO_URL_RE.finditer(page_html):
        add(m.group(0), "file")

    iframes: list[str] = []
    for m in IFRAME_RE.finditer(page_html):
        u = _clean_url(m.group(1), base_url)
        if u.startswith(("http://", "https://")) and u not in iframes:
            iframes.append(u)
    return found, iframes


async def _stage1_html_scrape(
    url: str, cookies_file: str
) -> tuple[str, list[tuple[str, str, str, str]]]:
    """Fast HTTP HTML scrape (+ 1 level of player iframes)."""
    results: list[tuple[str, str, str, str]] = []
    seen: set[str] = set()
    title = urlparse(url).hostname or url

    async with hls.make_session(cookies_file=cookies_file) as session:
        try:
            async with session.get(url, allow_redirects=True, timeout=aiohttp.ClientTimeout(total=15)) as r:
                ct = (r.headers.get("Content-Type") or "").lower()
                final_url = str(r.url)
                if "mpegurl" in ct:
                    return title, [(final_url, "hls", url, "")]
                if "dash+xml" in ct:
                    return title, [(final_url, "dash", url, "")]
                if ct.startswith(("video/", "audio/")):
                    return title, [(final_url, "file", url, "")]
                if r.status >= 400 or ("html" not in ct and "text" not in ct):
                    return title, []
                body = (await r.text(errors="replace"))[:1_500_000]
        except Exception as e:
            log.debug("Stage 1 fetch failed for %s: %s", url, e)
            return title, []

        title = _extract_title(body, title)
        cands, iframes = _extract_candidates(body, final_url)
        p = urlparse(final_url)
        origin = f"{p.scheme}://{p.netloc}"
        for u, k in cands:
            if u not in seen:
                seen.add(u)
                results.append((u, k, final_url, origin))

        if not any(k in ("hls", "dash") for _, k, _, _ in results):
            for iframe_url in iframes[:3]:
                try:
                    async with session.get(
                        iframe_url, headers={"Referer": final_url},
                        allow_redirects=True, timeout=aiohttp.ClientTimeout(total=10),
                    ) as ir:
                        if ir.status >= 400:
                            continue
                        ibody = (await ir.text(errors="replace"))[:1_000_000]
                        ifinal = str(ir.url)
                        ip = urlparse(ifinal)
                        iorigin = f"{ip.scheme}://{ip.netloc}"
                        icands, _ = _extract_candidates(ibody, ifinal)
                        for u, k in icands:
                            if u not in seen:
                                seen.add(u)
                                results.append((u, k, ifinal, iorigin))
                except Exception:
                    continue

    return title, results


async def _kill_browser(proc) -> None:
    if proc and proc.returncode is None:
        if IS_WIN:
            try:
                k = await asyncio.create_subprocess_exec(
                    TASKKILL, "/PID", str(proc.pid), "/T", "/F",
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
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


async def _stage2_cdp_sniff(
    url: str, cookies_file: str, timeout: float = 18.0
) -> tuple[str, list[tuple[str, str, str, str]]]:
    """Launch headless Chromium via CDP to sniff JS-loaded .m3u8 / .mpd / video streams."""
    browser = find_browser()
    if not browser:
        log.debug("No Chromium browser found for CDP sniffing")
        return urlparse(url).hostname or url, []

    async with CDP_SLOTS:
        return await _run_cdp_sniff(browser, url, cookies_file, timeout)


async def _run_cdp_sniff(
    browser: str, url: str, cookies_file: str, timeout: float
) -> tuple[str, list[tuple[str, str, str, str]]]:
    profile_dir = tempfile.mkdtemp(prefix="grabmoji_cdp_")
    proc = None
    stderr_drain: asyncio.Task | None = None
    captured: list[tuple[str, str, str, str]] = []
    seen: set[str] = set()
    req_headers: dict[str, dict[str, str]] = {}
    title = urlparse(url).hostname or url

    try:
        proc = await asyncio.create_subprocess_exec(
            browser,
            "--headless=new",
            "--disable-gpu",
            "--disable-extensions",
            "--no-first-run",
            "--no-default-browser-check",
            "--mute-audio",
            "--autoplay-policy=no-user-gesture-required",
            "--remote-debugging-port=0",
            f"--user-data-dir={profile_dir}",
            "about:blank",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=not IS_WIN,
        )

        ws_browser_url = ""
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            line = await asyncio.wait_for(proc.stderr.readline(), timeout=max(0.5, deadline - time.monotonic()))
            if not line:
                break
            m = re.search(r"DevTools listening on (ws://\S+)", line.decode("utf-8", "replace"))
            if m:
                ws_browser_url = m.group(1).strip()
                break
        if not ws_browser_url:
            return title, []

        async def _drain():
            try:
                while await proc.stderr.read(4096):
                    pass
            except Exception:
                pass

        stderr_drain = asyncio.create_task(_drain())

        port = urlparse(ws_browser_url).port
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout + 5)) as session:
            async with session.get(f"http://127.0.0.1:{port}/json/list") as r:
                targets = await r.json()
            page_ws = next((t["webSocketDebuggerUrl"] for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")), None)
            if not page_ws:
                return title, []

            async with session.ws_connect(page_ws, max_msg_size=16 * 1024 * 1024) as ws:
                msg_id = 0

                async def cdp(method: str, params: dict | None = None, session_id: str | None = None) -> int:
                    nonlocal msg_id
                    msg_id += 1
                    payload: dict = {"id": msg_id, "method": method, "params": params or {}}
                    if session_id:
                        payload["sessionId"] = session_id
                    await ws.send_json(payload)
                    return msg_id

                await cdp("Network.enable")
                await cdp("Page.enable")
                await cdp("Target.setAutoAttach", {
                    "autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True,
                })
                await cdp("Network.setUserAgentOverride", {"userAgent": hls.BROWSER_UA})

                if cookies_file and Path(cookies_file).is_file():
                    try:
                        moz = http.cookiejar.MozillaCookieJar()
                        moz.load(cookies_file, ignore_discard=True, ignore_expires=True)
                        for c in moz:
                            await cdp("Network.setCookie", {
                                "name": c.name, "value": c.value, "domain": c.domain,
                                "path": c.path or "/", "secure": bool(c.secure),
                            })
                    except Exception as e:
                        log.debug("CDP cookie load skipped: %s", e)

                await cdp("Page.navigate", {"url": url})

                start = time.monotonic()
                found_at: float | None = None
                clicked_play = False
                title_req_id: int | None = None

                while True:
                    now = time.monotonic()
                    if now - start > timeout:
                        break
                    if found_at and now - found_at > 2.5:
                        break
                    try:
                        raw = await asyncio.wait_for(ws.receive(), timeout=0.6)
                    except asyncio.TimeoutError:
                        if not clicked_play and now - start > 4.0:
                            clicked_play = True
                            await cdp("Runtime.evaluate", {
                                "expression": (
                                    "(() => {"
                                    "  document.querySelectorAll('video').forEach(v => { try { v.muted = true; v.play(); } catch {} });"
                                    "  const btn = document.querySelector('[aria-label*=\"play\" i], .vjs-big-play-button, .jw-icon-display, .plyr__control--overlaid, button[class*=\"play\" i]');"
                                    "  if (btn) try { btn.click(); } catch {}"
                                    "})()"
                                )
                            })
                        continue

                    if raw.type != aiohttp.WSMsgType.TEXT:
                        if raw.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
                        continue
                    data = json.loads(raw.data)
                    if title_req_id and data.get("id") == title_req_id:
                        val = (((data.get("result") or {}).get("result") or {}).get("value") or "").strip()
                        if val:
                            title = val
                        continue

                    method = data.get("method")
                    params = data.get("params") or {}
                    if method == "Target.attachedToTarget":
                        child_sid = params.get("sessionId")
                        if child_sid:
                            await cdp("Network.enable", session_id=child_sid)
                    elif method == "Page.loadEventFired":
                        title_req_id = await cdp("Runtime.evaluate", {"expression": "document.title", "returnByValue": True})
                    elif method == "Network.requestWillBeSent":
                        rid = params.get("requestId", "")
                        req = params.get("request") or {}
                        rurl = req.get("url", "")
                        hdrs = {k.lower(): v for k, v in (req.get("headers") or {}).items()}
                        if rid:
                            if len(req_headers) > 2000:
                                req_headers.clear()
                            req_headers[rid] = hdrs
                        low_u = rurl.lower()
                        if rurl.startswith(("http://", "https://")) and rurl not in seen:
                            if ".m3u8" in low_u:
                                seen.add(rurl)
                                captured.append((rurl, "hls", hdrs.get("referer") or url, hdrs.get("origin") or ""))
                                found_at = found_at or time.monotonic()
                            elif ".mpd" in low_u:
                                seen.add(rurl)
                                captured.append((rurl, "dash", hdrs.get("referer") or url, hdrs.get("origin") or ""))
                                found_at = found_at or time.monotonic()
                    elif method == "Network.responseReceived":
                        rid = params.get("requestId", "")
                        resp = params.get("response") or {}
                        rurl = resp.get("url", "")
                        ct = (resp.get("mimeType") or "").lower()
                        status = int(resp.get("status") or 0)
                        if status >= 400:
                            if rurl in seen:
                                captured = [c for c in captured if c[0] != rurl]
                                if not captured:
                                    found_at = None
                            continue
                        if not rurl.startswith(("http://", "https://")) or rurl in seen:
                            continue
                        hdrs = req_headers.get(rid, {})
                        rpath = urlparse(rurl).path.lower()
                        if "mpegurl" in ct or ".m3u8" in rpath:
                            seen.add(rurl)
                            captured.append((rurl, "hls", hdrs.get("referer") or url, hdrs.get("origin") or ""))
                            found_at = found_at or time.monotonic()
                        elif "dash+xml" in ct or ".mpd" in rpath:
                            seen.add(rurl)
                            captured.append((rurl, "dash", hdrs.get("referer") or url, hdrs.get("origin") or ""))
                            found_at = found_at or time.monotonic()
                        elif ct in ("video/mp4", "video/webm", "video/quicktime", "video/x-matroska") and not SEGMENT_NOISE_RE.search(rpath):
                            seen.add(rurl)
                            captured.append((rurl, "file", hdrs.get("referer") or url, hdrs.get("origin") or ""))
                            found_at = found_at or time.monotonic()
    except Exception as e:
        log.debug("Stage 2 CDP sniff failed for %s: %s", url, e)
    finally:
        if stderr_drain and not stderr_drain.done():
            stderr_drain.cancel()
        await _kill_browser(proc)
        shutil.rmtree(profile_dir, ignore_errors=True)

    return title, captured


async def _probe_candidates(
    page_url: str,
    title: str,
    candidates: list[tuple[str, str, str, str]],
    cookies_file: str,
) -> ScrapedMedia | None:
    """Probe discovered HLS/DASH/file URLs and build a ScrapedMedia with quality variants."""
    hls_cands = [c for c in candidates if c[1] == "hls"]
    dash_cands = [c for c in candidates if c[1] == "dash"]
    file_cands = [c for c in candidates if c[1] == "file"]
    variants: list[ScrapedVariant] = []
    duration = 0.0
    encryption = "none"
    live = False
    has_master = False

    # Probe HLS candidates (prefer master playlists)
    for media_url, _, referer, origin in hls_cands[:6]:
        try:
            async with hls.make_session(referer, origin, cookies_file) as session:
                pl, final_url = await hls.fetch_playlist(session, media_url)
                if pl.iframes_only:
                    continue
                if pl.master and pl.variants:
                    has_master = True
                    top_enc = pl.encryption
                    top_dur = 0.0
                    top_live = False
                    try:
                        sub_pl, _ = await hls.fetch_playlist(session, pl.variants[0].url)
                        top_enc = sub_pl.encryption
                        top_dur = sub_pl.duration
                        top_live = sub_pl.live
                    except Exception:
                        pass
                    duration = max(duration, top_dur)
                    live = top_live
                    if hls.RANK[top_enc] > hls.RANK[encryption]:
                        encryption = top_enc
                    for v in pl.variants:
                        est = (v.bandwidth / 8.0) * top_dur if (v.bandwidth and top_dur) else 0.0
                        lbl = f"{v.height}p" if v.height else (f"{v.bandwidth // 1000}k" if v.bandwidth else "HLS")
                        variants.append(ScrapedVariant(
                            label=lbl, height=v.height, url=v.url, kind="hls",
                            audio_url=v.audio_url, bandwidth=v.bandwidth, size_est=est,
                            encryption=top_enc, referer=referer, origin=origin,
                        ))
                    break
                elif pl.segments:
                    if has_master:
                        continue
                    duration = max(duration, pl.duration)
                    live = pl.live
                    if hls.RANK[pl.encryption] > hls.RANK[encryption]:
                        encryption = pl.encryption
                    variants.append(ScrapedVariant(
                        label="HLS", height=0, url=final_url, kind="hls",
                        encryption=pl.encryption, referer=referer, origin=origin,
                    ))
        except Exception as e:
            log.debug("Failed probing HLS %s: %s", media_url, e)

    # Probe DASH (.mpd) candidates if no HLS variants found
    if not variants and dash_cands:
        for media_url, _, referer, origin in dash_cands[:4]:
            try:
                async with hls.make_session(referer, origin, cookies_file) as session:
                    async with session.get(media_url, allow_redirects=True, timeout=aiohttp.ClientTimeout(total=12)) as r:
                        if r.status >= 400:
                            continue
                        final_url = str(r.url)
                        mpd = parse_mpd_info(await r.text(errors="replace"))
                        duration = max(duration, mpd["duration"])
                        live = mpd["live"]
                        if hls.RANK[mpd["encryption"]] > hls.RANK[encryption]:
                            encryption = mpd["encryption"]
                        heights = mpd["heights"] or [0]
                        for h in heights:
                            lbl = f"DASH {h}p" if h else "DASH"
                            variants.append(ScrapedVariant(
                                label=lbl, height=h, url=final_url, kind="dash",
                                size_est=mpd["sizes"].get(h, 0.0),
                                encryption=mpd["encryption"], referer=referer, origin=origin,
                            ))
                        break
            except Exception as e:
                log.debug("Failed probing DASH %s: %s", media_url, e)

    # If no HLS/DASH variants found, add direct video files
    if not variants and file_cands:
        for media_url, _, referer, origin in file_cands[:4]:
            size = 0.0
            ok = False
            try:
                async with hls.make_session(referer, origin, cookies_file) as session:
                    async with session.head(media_url, allow_redirects=True, timeout=aiohttp.ClientTimeout(total=8)) as r:
                        ct = (r.headers.get("Content-Type") or "").lower()
                        if r.status < 400 and not ct.startswith("text/html"):
                            size = float(r.headers.get("Content-Length") or 0)
                            ok = True
                    if not ok:
                        async with session.get(
                            media_url, headers={"Range": "bytes=0-0"}, allow_redirects=True,
                            timeout=aiohttp.ClientTimeout(total=8),
                        ) as r:
                            ct = (r.headers.get("Content-Type") or "").lower()
                            if r.status < 400 and not ct.startswith("text/html"):
                                cr = r.headers.get("Content-Range") or ""
                                if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
                                    size = float(cr.rsplit("/", 1)[1])
                                elif r.status == 200:
                                    size = float(r.headers.get("Content-Length") or 0)
                                ok = True
            except Exception:
                ok = True
            if not ok:
                continue
            ext = Path(urlparse(media_url).path.rstrip("/")).suffix.lstrip(".").upper() or "MP4"
            variants.append(ScrapedVariant(
                label=ext, height=0, url=media_url, kind="file",
                size_est=size, referer=referer, origin=origin,
            ))

    if not variants:
        return None

    dedup: dict[tuple[int, str], ScrapedVariant] = {}
    for v in sorted(variants, key=lambda x: (x.height, x.bandwidth), reverse=True):
        key = (v.height, v.label)
        if key not in dedup:
            dedup[key] = v

    return ScrapedMedia(
        title=title,
        page_url=page_url,
        variants=list(dedup.values()),
        duration=duration,
        encryption=encryption,
        live=live,
        host=urlparse(page_url).hostname or "",
    )


async def scrape_url(url: str, cookies_file: str = "", *, force_browser: bool = False) -> ScrapedMedia | None:
    """Discover downloadable HLS (including AES-128), MPEG-DASH, or direct video streams from a URL."""
    dk = direct_kind(url)
    if dk:
        title = Path(urlparse(url).path).stem or urlparse(url).hostname or "Video"
        return await _probe_candidates(url, title, [(url, dk, url, "")], cookies_file)

    title = urlparse(url).hostname or url
    candidates: list[tuple[str, str, str, str]] = []

    if not force_browser:
        title, candidates = await _stage1_html_scrape(url, cookies_file)
        if candidates:
            media = await _probe_candidates(url, title, candidates, cookies_file)
            if media:
                return media

    b_title, b_cands = await _stage2_cdp_sniff(url, cookies_file)
    if b_title:
        title = b_title
    if b_cands:
        return await _probe_candidates(url, title, b_cands, cookies_file)
    return None

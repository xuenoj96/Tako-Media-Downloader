"""GrabmOJi page & network scraper for the Telegram bot.

When yt-dlp doesn't support a site (or when a direct .m3u8 / video URL is sent),
this module finds playable HLS (.m3u8, including AES-128 encrypted) and direct
video streams using two stages:
  1. Fast HTML/iframe scrape (lightweight HTTP fetch with browser headers + cookies).
  2. Headless Chrome/Edge CDP network sniffer (loads JS players like HLS.js / Video.js /
     JWPlayer and captures the live .m3u8 / .mp4 requests with their exact Referer/Origin).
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
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlparse

import aiohttp

import hls

log = logging.getLogger("grabmoji.scraper")

TASKKILL = r"C:\Windows\System32\taskkill.exe"
CDP_SLOTS = asyncio.Semaphore(2)  # cap concurrent headless browsers to protect RAM/CPU

MEDIA_EXT_RE = re.compile(r"\.(m3u8|mp4|m4v|webm|mov|mkv|mp3|m4a)/?(?:[?#]|$)", re.I)
HLS_URL_RE = re.compile(r"""https?:\\?/\\?/[^\s"'<>\\`]+?\.m3u8(?:[^\s"'<>\\`]*)""", re.I)
VIDEO_URL_RE = re.compile(r"""https?:\\?/\\?/[^\s"'<>\\`]+?\.(?:mp4|m4v|webm|mov)(?:[^\s"'<>\\`]*)""", re.I)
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


@dataclass
class ScrapedVariant:
    label: str
    height: int
    url: str
    kind: str  # "hls" | "file"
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
    """Locate an installed Chromium-based browser on Windows for headless CDP sniffing."""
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


def direct_kind(url: str) -> str | None:
    p = urlparse(url)
    path = p.path.lower().rstrip("/")
    if path.endswith(".m3u8") or ".m3u8" in p.query.lower():
        return "hls"
    if re.search(r"\.(mp4|m4v|webm|mov|mkv|mp3|m4a)$", path):
        return "file"
    return None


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
    for rx in (OG_VIDEO_RE, OG_VIDEO_REV_RE, TAG_SRC_RE):
        for m in rx.finditer(page_html):
            u = _clean_url(m.group(1), base_url)
            add(u, "hls" if ".m3u8" in u.lower() else "file")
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
    """Fast HTTP HTML scrape (+ 1 level of player iframes).
    Returns (title, [(media_url, kind, referer, origin)]).
    """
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
                if ct.startswith(("video/", "audio/")):
                    return title, [(final_url, "file", url, "")]
                if r.status >= 400 or "html" not in ct and "text" not in ct:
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

        # Check up to 3 embedded player iframes if no HLS found yet
        if not any(k == "hls" for _, k, _, _ in results):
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
        try:
            k = await asyncio.create_subprocess_exec(
                TASKKILL, "/PID", str(proc.pid), "/T", "/F",
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(k.wait(), timeout=10)
        except Exception:
            try:
                proc.kill()
            except ProcessLookupError:
                pass


async def _stage2_cdp_sniff(
    url: str, cookies_file: str, timeout: float = 18.0
) -> tuple[str, list[tuple[str, str, str, str]]]:
    """Launch headless Chrome/Edge via CDP to sniff JS-loaded .m3u8 / video streams (including cross-origin iframes)."""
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

        # Keep draining Chrome's stderr so the OS pipe buffer can never fill and stall the browser.
        async def _drain():
            try:
                while await proc.stderr.read(4096):
                    pass
            except Exception:
                pass

        stderr_drain = asyncio.create_task(_drain())

        # Discover the page target WebSocket via DevTools JSON endpoint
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

                # Inject cookies from cookies_file if provided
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
                        # After 4 s without a stream, try nudging lazy video players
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
                        if rurl.startswith(("http://", "https://")) and ".m3u8" in rurl.lower() and rurl not in seen:
                            seen.add(rurl)
                            captured.append((rurl, "hls", hdrs.get("referer") or url, hdrs.get("origin") or ""))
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
                        if "mpegurl" in ct or ".m3u8" in urlparse(rurl).path.lower():
                            seen.add(rurl)
                            captured.append((rurl, "hls", hdrs.get("referer") or url, hdrs.get("origin") or ""))
                            found_at = found_at or time.monotonic()
                        elif ct in ("video/mp4", "video/webm", "video/quicktime", "video/x-matroska") and not SEGMENT_NOISE_RE.search(urlparse(rurl).path):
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
    """Probe discovered HLS/file URLs and build a ScrapedMedia with quality variants."""
    hls_cands = [c for c in candidates if c[1] == "hls"]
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
                    # Probe the top variant briefly to learn duration & actual encryption (AES-128 vs DRM)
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
                    break  # Found a full master playlist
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

    # If no HLS variants found, add direct video files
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
                        # Many video CDNs reject HEAD (405/403) but allow a 1-byte Range GET.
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
                ok = True  # network hiccup during probe: still offer the candidate
            if not ok:
                continue
            ext = Path(urlparse(media_url).path.rstrip("/")).suffix.lstrip(".").upper() or "MP4"
            variants.append(ScrapedVariant(
                label=ext, height=0, url=media_url, kind="file",
                size_est=size, referer=referer, origin=origin,
            ))

    if not variants:
        return None

    # Deduplicate variants by (height, label) keeping highest bandwidth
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
    """Discover downloadable HLS (including AES-128) or direct video streams from a URL."""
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

    # Stage 2: headless Chrome/Edge CDP network sniffer
    b_title, b_cands = await _stage2_cdp_sniff(url, cookies_file)
    if b_title:
        title = b_title
    if b_cands:
        return await _probe_candidates(url, title, b_cands, cookies_file)
    return None

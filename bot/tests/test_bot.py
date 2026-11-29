"""Automated unit tests for the Tako Telegram bot (hls.py, scraper.py, and bot.py)."""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

from cryptography.hazmat.primitives import padding as sym_padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

BOT_DIR = Path(__file__).resolve().parent.parent
if str(BOT_DIR) not in sys.path:
    sys.path.insert(0, str(BOT_DIR))

import hls  # noqa: E402
import scraper  # noqa: E402
import bot  # noqa: E402

BASE_URL = "https://cdn.example.com/streams/master.m3u8"


class TestHlsModule(unittest.TestCase):
    def test_parse_master_and_media_playlists(self) -> None:
        master_txt = "\n".join([
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud"',
            "v1080.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
            "v720.m3u8",
        ])
        pl = hls.parse_playlist(master_txt, BASE_URL)
        self.assertTrue(pl.master)
        self.assertEqual([v.height for v in pl.variants], [1080, 720])
        self.assertTrue(pl.variants[0].separate_audio)
        self.assertEqual(pl.variants[0].audio_url, "https://cdn.example.com/streams/audio/en.m3u8")
        self.assertFalse(pl.variants[1].separate_audio)

    def test_aes128_roundtrip_and_iv(self) -> None:
        raw_key = os.urandom(16)
        key_info = hls.KeyInfo(url="https://cdn.example.com/key.bin", iv=None, seq=7)
        iv = hls.segment_iv(key_info)
        self.assertEqual(len(iv), 16)
        self.assertEqual(iv[-1], 7)

        payload = b"Tako MPEG-TS video segment payload!" * 50
        padder = sym_padding.PKCS7(128).padder()
        padded = padder.update(payload) + padder.finalize()
        encryptor = Cipher(algorithms.AES(raw_key), modes.CBC(iv)).encryptor()
        encrypted = encryptor.update(padded) + encryptor.finalize()

        decrypted = hls.decrypt_aes128(encrypted, raw_key, iv)
        self.assertEqual(decrypted, payload)

    def test_drm_playlist_marked_encrypted(self) -> None:
        drm_txt = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://asset"\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n'
        pl = hls.parse_playlist(drm_txt, BASE_URL)
        self.assertEqual(pl.encryption, "drm")
        self.assertTrue(pl.encrypted)

    def test_ordered_disk_writer_preserves_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "joined.bin"
            writer = hls.OrderedDiskWriter(out)
            writer.add(2, b"CCC")
            writer.add(0, b"AAA")
            writer.add(1, None)  # skipped segment
            writer.add(3, b"DDD")
            writer.close()
            self.assertEqual(out.read_bytes(), b"AAACCCDDD")

    def test_host_pool_throttles_and_recovers(self) -> None:
        async def run_check() -> None:
            pool = hls.HostPool(max_parallel=3)
            await pool.slow_down()
            self.assertEqual(pool.limit, 2)
            for _ in range(20):
                await pool.ok()
            self.assertEqual(pool.limit, 3)

        asyncio.run(run_check())


class TestScraperModule(unittest.TestCase):
    def test_direct_kind_detects_hls_dash_and_files(self) -> None:
        self.assertEqual(scraper.direct_kind("https://cdn.example.com/live/index.m3u8?token=1"), "hls")
        self.assertEqual(scraper.direct_kind("https://cdn.example.com/dash/manifest.mpd"), "dash")
        self.assertEqual(scraper.direct_kind("https://cdn.example.com/audio/song.opus"), "file")
        self.assertIsNone(scraper.direct_kind("https://example.com/watch/12345"))

    def test_parse_mpd_info_clear_and_drm(self) -> None:
        mpd_clear = """<?xml version="1.0"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M40S">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <Representation id="1" height="1080" bandwidth="3200000" codecs="avc1.640028" />
              <Representation id="2" height="720" bandwidth="1600000" codecs="avc1.4d401f" />
            </AdaptationSet>
            <AdaptationSet contentType="audio" mimeType="audio/mp4">
              <Representation id="a" bandwidth="128000" codecs="mp4a.40.2" />
            </AdaptationSet>
          </Period>
        </MPD>"""
        info = scraper.parse_mpd_info(mpd_clear)
        self.assertFalse(info["live"])
        self.assertFalse(info["encrypted"])
        self.assertEqual(info["duration"], 100.0)
        self.assertEqual(info["heights"], [1080, 720])
        self.assertAlmostEqual(info["sizes"][1080], ((3200000 + 128000) / 8.0) * 100.0)

        mpd_drm = """<MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4">
          <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
          <Representation id="1" height="1080" bandwidth="4000000"/>
        </AdaptationSet></Period></MPD>"""
        drm_info = scraper.parse_mpd_info(mpd_drm)
        self.assertTrue(drm_info["live"])
        self.assertTrue(drm_info["encrypted"])
        self.assertEqual(drm_info["encryption"], "drm")

    def test_extract_candidates_and_title(self) -> None:
        html_doc = """
        <html><head><title>Sample &amp; Clip</title>
        <meta property="og:video" content="https://cdn.example.com/fallback.mp4">
        </head><body>
        <script>const dash = "https:\\/\\/cdn.example.com\\/stream\\/manifest.mpd?sig=1";</script>
        <script>const hls = "https://cdn.example.com/stream/master.m3u8";</script>
        <video src="/media/seg-001.m4s"></video>
        <iframe src="/embed/player"></iframe>
        </body></html>
        """
        self.assertEqual(scraper._extract_title(html_doc, "fallback"), "Sample & Clip")
        cands, iframes = scraper._extract_candidates(html_doc, "https://site.example.com/watch")
        kinds = dict(cands)
        self.assertEqual(kinds.get("https://cdn.example.com/stream/master.m3u8"), "hls")
        self.assertEqual(kinds.get("https://cdn.example.com/stream/manifest.mpd?sig=1"), "dash")
        self.assertEqual(kinds.get("https://cdn.example.com/fallback.mp4"), "file")
        # Segment noise is excluded
        self.assertNotIn("https://site.example.com/media/seg-001.m4s", kinds)
        self.assertEqual(iframes, ["https://site.example.com/embed/player"])


class TestBotHelpers(unittest.TestCase):
    def test_formatting_and_time_helpers(self) -> None:
        self.assertEqual(bot.human(500 * 1024), "500 KB")
        self.assertEqual(bot.clock(3665), "1:01:05")
        self.assertEqual(bot.secs("1:02:05"), 3725)
        self.assertEqual(bot.safe_name('bad:name*?"<>|'), "bad_name______")

    def test_format_and_option_args_audio_and_video(self) -> None:
        self.assertIn("opus", bot.format_args("opus"))
        self.assertIn("flac", bot.format_args("flac"))
        self.assertIn("wav", bot.format_args("wav"))
        v1080 = bot.format_args("1080")
        self.assertTrue(any("height<=1080" in a for a in v1080))

        old_thumb = bot.CFG["embed_thumbnail"]
        try:
            bot.CFG["embed_thumbnail"] = True
            wav_opts = bot.option_args("wav", None)
            self.assertNotIn("--embed-thumbnail", wav_opts)
            self.assertIn("--embed-metadata", wav_opts)
            mp3_opts = bot.option_args("mp3", ("0:10", "0:40"))
            self.assertIn("--embed-thumbnail", mp3_opts)
            self.assertIn("*0:10-0:40", mp3_opts)
        finally:
            bot.CFG["embed_thumbnail"] = old_thumb


if __name__ == "__main__":
    unittest.main()

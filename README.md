<p align="center"><img src="icons/icon128.png" alt="Tako icon: a smiling coral octopus" width="112"></p>

<h1 align="center">Tako Media Downloader</h1>

<p align="center">Download videos and audio from almost any website, right from your browser.<br>Free, open source, and everything runs on your own machine.</p>

<p align="center">
  <a href="QUICKSTART.md"><b>Quick start</b></a> ·
  <a href="#install">Install</a> ·
  <a href="#how-to-use-it">How to use it</a> ·
  <a href="#telegram-bot-optional">Telegram bot</a> ·
  <a href="#if-something-goes-wrong">Help</a>
</p>

> **New here?** The **[Quick start](QUICKSTART.md)** gets you going in 4 steps, with no tech words.

Works on **Windows, macOS, and Linux** with **Chrome, Edge, Brave, Chromium, Vivaldi, and Firefox**.

---

## Why Tako?

- **No ads, no tracking.** Tako runs locally on your machine. Nothing is sent to anyone else's servers.
- **Works on lots of sites.** YouTube and ~1,800 sites through [yt-dlp](https://github.com/yt-dlp/yt-dlp), plus a built-in scraper for direct videos, HLS (`.m3u8`, including AES-128), and MPEG-DASH (`.mpd`) streams.
- **Authenticated downloads.** Forwards your site cookies to `yt-dlp` when needed (with one-click cookie retry on age-gated/members-only pages, and `cookies.txt` export for the Telegram bot).
- **Gets your phone videos too.** An optional Telegram bot downloads links you send from your phone and sends the video back (up to 2 GB, with lossless auto-split above 2 GB).
- **Open source.** Read every line, run the test suite locally, and package Chromium or Firefox builds yourself.

## What it can do

- Choose video container (**MP4, WEBM, MKV**) and quality, with estimated file sizes upfront
- Extract audio only (**MP3, M4A, OPUS, FLAC, WAV**) on both `yt-dlp` and Scraper streams
- Download just part of a video (from `1:20` to `2:05`, say)
- Pick specific videos or ranges (`1-10, 15`) from playlists & YouTube channel tabs, and skip videos already in your download history
- Pause/resume downloads & the download queue, or retry failed jobs in one click
- Embed subtitles, cover art, title/artist/chapter metadata, and cut sponsor/intro segments via SponsorBlock
- Download from a right-click menu, `Alt + Shift + D`, or a persistent side panel / Firefox sidebar

> Videos protected by DRM (Netflix, Disney+, Prime Video and similar) can't be downloaded.
>
> **Please use it responsibly.** Only download media you have the right to: your own uploads, free-to-use videos, or videos a site lets you save.

---

## Install

Pick the download for your operating system on [Releases](../../releases):

| Operating System | Browser Download |
| --- | --- |
| **Windows** | `Tako-Media-Downloader-v1.3.0-windows-chrome.zip` (Chrome, Edge, Brave, Chromium, Vivaldi) |
| **macOS** | `Tako-Media-Downloader-v1.3.0-macos-chrome.zip` (Chrome, Edge, Brave, Chromium, Vivaldi) |
| **Linux** | `Tako-Media-Downloader-v1.3.0-linux-chrome.zip` (Chrome, Chromium, Brave, Edge, Vivaldi) |
| **Firefox (any OS)** | `Tako-Media-Downloader-v1.3.0-firefox.xpi` (install alongside your OS zip's native helper) |

You need to do the setup below only once.

### Windows

1. **Install the tools Tako uses** in PowerShell:
   ```powershell
   winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
   ```
2. **Set up the native helper** from inside the Tako folder:
   ```powershell
   powershell -ExecutionPolicy Bypass -File "native\install.ps1"
   ```

### macOS

1. **Install the tools Tako uses** in Terminal (with [Homebrew](https://brew.sh)):
   ```bash
   brew install deno yt-dlp ffmpeg
   ```
2. **Set up the native helper** from inside the Tako folder:
   ```bash
   chmod +x native/install.sh
   ./native/install.sh
   ```

### Linux

1. **Install `ffmpeg`, `yt-dlp`, and `deno`:**
   - **Arch / Manjaro:**
     ```bash
     sudo pacman -S deno yt-dlp ffmpeg
     ```
   - **Ubuntu / Debian** *(official latest `yt-dlp` & `deno` so YouTube stays working)*:
     ```bash
     sudo apt update && sudo apt install -y ffmpeg curl unzip
     sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
     curl -fsSL https://deno.land/install.sh | sh
     ```
   - **Fedora:**
     ```bash
     sudo dnf install -y ffmpeg yt-dlp curl unzip
     curl -fsSL https://deno.land/install.sh | sh
     ```
2. **Set up the native helper** from inside the Tako folder (make sure `~/.deno/bin` is on your `PATH` if you used the Deno installer):
   ```bash
   export PATH="$HOME/.deno/bin:$PATH"
   chmod +x native/install.sh
   ./native/install.sh
   ```

*(If you move the Tako folder later, run the installer script again.)*

### Add Tako to your browser

- **Chrome / Edge / Brave / Chromium / Vivaldi:**
  1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
  2. Turn on **Developer mode**.
  3. Click **Load unpacked** and pick the Tako folder.
  4. Pin **Tako** in the toolbar.
- **Firefox (128+):**
  - Build the Firefox archive with `deno run --allow-read --allow-write scripts/package.ts` (creates `release/Tako-Media-Downloader-v1.3.0-firefox.xpi`), or temporarily load `manifest.firefox.json` (renamed/copied to `manifest.json`) via `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**.

---

## How to use it

### Download a video

1. Open a page with a video.
2. Click the **Tako** icon, or press **Alt + Shift + D**.
3. Pick a format and quality, then click **Download**.
4. When it says **✓ Saved**, the file is in your Downloads folder.

**No video showing?** Play the video for a few seconds, then open Tako again.

### More options

- **Rename:** click the ✏️ pencil before downloading.
- **Playlists & channels:** click **Pick videos…** on any playlist card to choose ranges (`1-10, 15`), toggle individual items, or filter to **New only** (not yet in history).
- **The ▾ arrow** next to Download has: *Pick videos / range*, *Save as*, *Download audio only (MP3)*, *Download with my cookies*, *Download a section*, *Preview*, and *Copy URL*.
- **Queue controls:** when multiple downloads are queued, pause or resume the queue at the top of the panel; individual browser downloads can also be paused/resumed, and failed jobs have one-click **Retry**.
- **Side panel / sidebar:** the ▣ button keeps Tako open beside your tabs.
- **Paste a link:** the 🔗 button downloads any video or playlist URL you paste.

### Two ways to find videos

For sites other than YouTube, you can switch at the bottom of the panel. Tako remembers your choice for each site.

| Mode | What it does | Use it when |
| --- | --- | --- |
| **Scraper** | Finds video files, HLS (`.m3u8`), and DASH (`.mpd`) streams on the page and downloads with your browser session | The site requires a browser session or custom player |
| **yt-dlp** | Lets `yt-dlp` read the page (~1,800 sites), forwarding your site cookies if enabled | Well-known video sites, playlists, or 4K/MKV/SponsorBlock |

YouTube always uses `yt-dlp`.

---

## Telegram bot (optional)

Send a video link to your own Telegram bot from your phone. Your computer downloads it (`yt-dlp` + HLS/AES-128/DASH scraper fallback) and sends the file back, up to 2 GB (auto-splitting larger videos losslessly).

**Set it up (once, after installing the native helper above):**

- **Windows (PowerShell):**
  ```powershell
  winget install Python.Python.3.12
  powershell -ExecutionPolicy Bypass -File "bot\setup.ps1"
  ```
- **macOS / Linux:**
  ```bash
  chmod +x bot/setup.sh bot/start-bot.sh
  ./bot/setup.sh
  ```

Then:
1. Message [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot`, and copy the **bot token**.
2. Go to [my.telegram.org](https://my.telegram.org) → **API development tools**, create an app, and copy **api_id** and **api_hash**.
3. Put those three values into `bot/config.json`.
4. Start the bot (`bot\start-bot.bat` on Windows, `./bot/start-bot.sh` on macOS/Linux) and message it once to see your Telegram user ID. Add that ID to `"allowed_users"` in `bot/config.json` and restart.
5. Need cookies for logged-in sites on the bot? Open **Settings** ⚙️ in the Tako browser extension, click **Export this site's cookies.txt**, and set `"cookies_file"` in `bot/config.json`.

---

## Development & Tests

```bash
# Typecheck and run all Deno tests (HLS, DASH, media helpers, native host)
deno check native/host.ts scripts/package.ts
deno test

# Run Python bot unit tests
python -m unittest discover -s bot/tests -v

# Build separate Windows, macOS, Linux Chrome (.zip) and Firefox (.xpi) archives into release/
deno run --allow-read --allow-write scripts/package.ts
```

---

## If something goes wrong

| Problem | Fix |
| --- | --- |
| "Helper not installed" | Re-run `native\install.ps1` (Windows) or `./native/install.sh` (macOS/Linux), then reload Tako |
| YouTube stops working | Settings ⚙️ → **Update yt-dlp** |
| Age-restricted / members-only video fails | Click **Retry with cookies** right on the card, or enable **YouTube cookies** in Settings ⚙️ |
| "FFmpeg isn't where it was" | FFmpeg moved after an update — re-run the native installer script and reload Tako |

---

## What's in the folder

```text
manifest.json, manifest.firefox.json  Chromium & Firefox MV3 manifests
background.js, media.js               media detection, queue, cookies, native messaging
popup.html, .js, .css                 panel & side-panel UI, playlist picker, settings
offscreen.html, .js, hls.js, dash.js  HLS (AES-128) & MPEG-DASH parsing and resilient downloading
native/                               cross-platform yt-dlp & FFmpeg helper (host.ts, install.ps1, install.sh)
bot/                                  Telegram bot + headless scraper (Windows, macOS, Linux)
scripts/package.ts                    builds Chromium & Firefox release archives
tests/, bot/tests/                    automated Deno & Python test suites
```

---

## License

Copyright (C) 2026 xuenoj96

Tako Media Downloader is free software under the [GNU General Public License v3.0](LICENSE). You can use, change and share it. If you share a changed version, you must share its source code under the same license. It comes with no warranty.

Tako doesn't include yt-dlp, FFmpeg or Deno. It uses the copies you install, which have their own licenses.

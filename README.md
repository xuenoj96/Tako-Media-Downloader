# GrabmOJi

A Windows Chrome/Chromium media downloader extension powered by `yt-dlp` and an in-browser stream scraper, with an optional self-hosted Telegram bot for sending videos straight to your phone.

> **Supported browsers:** Chrome, Edge, Brave, Chromium, Vivaldi (Windows)
>
> ⚡ **Just want to install and use it?** Skip the details and read the **[2-Minute Quick Start (no tech jargon)](QUICKSTART.md)**.

<p align="center">
  <img src="docs/media/01-download.gif" alt="Opening GrabmOJi on a page with a video and downloading it" width="860">
</p>

<p align="center">
  🎬 <a href="docs/media/grabmoji-walkthrough.mp4"><b>Watch the full walkthrough video</b></a> (1&nbsp;min 46&nbsp;s, MP4)
  &nbsp;·&nbsp; <a href="#why-grabmoji">Why GrabmOJi?</a>
  &nbsp;·&nbsp; <a href="#installation">Install</a>
  &nbsp;·&nbsp; <a href="#usage">How to use it</a>
  &nbsp;·&nbsp; <a href="#telegram-bot-optional">Telegram bot</a>
  &nbsp;·&nbsp; <a href="#troubleshooting">Troubleshooting</a>
  &nbsp;·&nbsp; <a href="#license">License</a>
</p>

---

## Why GrabmOJi?

Most browser video downloaders are closed-source, ad-filled, or break on HLS streams and YouTube. GrabmOJi is built differently:

- **100% open-source & local** — No ads, no tracking, and no third-party servers. Everything runs directly on your PC *(and because the Chrome Web Store bans YouTube downloaders, distributing via GitHub keeps it unrestricted and auditable)*.
- **Dual engine** — Combines **`yt-dlp`** (~1,800 sites) with an **in-browser Scraper** that captures live streams, decrypts AES-128 HLS segments, and remuxes `.ts` → `.mp4` using your browser cookies.
- **2 GB Telegram bot** — Optional self-hosted bot using Telegram **MTProto (`Telethon`)** to bypass the 50 MB Bot API limit and send videos straight to your phone.

---

## Features

- **YouTube via `yt-dlp`** — Automatic detection for videos and playlists, with format/quality selection, size estimates, subtitles, cover art, and SponsorBlock.
- **Two modes for other sites** (remembered per site):
  - **Scraper** — Detects `<video>` tags, media links, and network streams loaded while playing. Downloads using your browser cookies, assembles HLS (`.m3u8`) streams, decrypts AES-128 segments, and remuxes `.ts` into `.mp4`.
  - **`yt-dlp`** — Hands the page URL (and site cookies, if enabled) to `yt-dlp` (~1,800 supported sites).
- **Flexible downloads** — Rename before saving, download audio-only, clip a specific section (`From` / `To`), preview, copy stream URLs, queue multiple downloads, or right-click any page/link/video to download.
- **Side Panel & Popup** — Open via the toolbar icon, `Alt+Shift+D`, or dock it in the browser side panel.
- **Telegram Bot (`bot/`)** — Send a link to your private bot from your phone; your PC downloads it and sends the video back (up to **2 GB** via Telegram MTProto / Telethon).

> **Note:** DRM-protected streams (e.g. Netflix, Disney+, Prime Video) cannot be downloaded.
>
> **Use it responsibly:** only download videos you have the right to download, such as your own uploads, freely licensed content, or videos the site allows you to save. Respect copyright and each site's terms of service.

---

## Installation

### 1. Install dependencies
Open PowerShell and install Deno, `yt-dlp`, and FFmpeg:

```powershell
winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
```

### 2. Register the native helper
From a normal PowerShell window inside the repo folder, run:

```powershell
powershell -ExecutionPolicy Bypass -File "native\install.ps1"
```

- Re-run `native\install.ps1` if you move the GrabmOJi folder.
- To uninstall the helper later: `powershell -ExecutionPolicy Bypass -File "native\install.ps1" -Uninstall`

### 3. Load the extension
1. Open `chrome://extensions` (or your Chromium browser's extensions page: `edge://extensions`, `brave://extensions`, …).
2. Enable **Developer mode** (a switch in the top-right corner; in Edge it's in the left sidebar).
3. Click **Load unpacked** and select the `GrabmOJi` folder.
4. Click the puzzle-piece icon in the toolbar and **pin GrabmOJi** so its icon is always visible.

> **Getting a new version:** download or `git pull` the new files into the same folder, then click the ↻ reload button on GrabmOJi's card in the extensions page.

---

## Usage

### Download a video

1. Open any page with a video.
2. Click the **GrabmOJi** toolbar icon or press **`Alt+Shift+D`**.
3. GrabmOJi lists the videos it found. Pick a format and quality in the grey box (it shows the file size), then press **Download**.
4. Progress shows right in the panel. When it says **✓ Saved**, the file is in your Downloads folder. **Show file** shows it in its folder.

<p align="center"><img src="docs/media/01-download.gif" alt="Downloading a video with GrabmOJi" width="860"></p>

> Nothing found? Start playing the video for a moment, then open the panel again (or click **Scan the page again**).

### Rename, download a section, preview

- **Rename:** click the ✏️ pencil, type a new name, press Enter.
- The **arrow ▾** next to Download has more options:
  - *Save as…* — choose where to save it
  - *Download with yt-dlp*
  - *Audio only (MP3)* — on YouTube and yt-dlp sites
  - *Download a section* — set **From** and **To** (e.g. `1:20` to `2:05`) to save only that part
  - *Preview* — play it inside the panel before downloading
  - *Copy URL*, *Remove from list*

<p align="center"><img src="docs/media/02-options.gif" alt="Renaming, the arrow menu, download a section, and preview" width="860"></p>

### Several videos on one page

Pages with two or more videos get a **Download all** button. Up to 3 downloads run at once (change it in Settings); the rest wait as *Queued*. The 🕘 clock icon shows your download history.

<p align="center"><img src="docs/media/03-download-all.gif" alt="Download all and the download history" width="860"></p>

### Two modes: Scraper and yt-dlp

For websites other than YouTube, switch modes at the bottom of the panel. GrabmOJi remembers your choice for each site.

| Mode | How it works | Best for |
| --- | --- | --- |
| **Scraper** | Finds the video files in the page and downloads them in the browser, with your login cookies. Handles HLS streams and AES-128 encryption. | Sites where you're logged in, unusual players |
| **yt-dlp** | Hands the page to `yt-dlp` (about 1,800 supported sites). | Big video sites, best quality, audio-only |

**YouTube always uses yt-dlp.** Open a video or playlist and its card appears.

<p align="center"><img src="docs/media/05-modes.gif" alt="Switching between Scraper and yt-dlp mode" width="860"></p>

### Settings

Click the ⚙️ gear icon for preferred format and quality, a subfolder inside Downloads, downloads at the same time, *Ask where to save*, `.ts` → `.mp4` conversion, and the default mode. For yt-dlp there are also cookies (needed for age-restricted or members-only videos), whole playlists, subtitles and their languages, cover art, SponsorBlock, the helper status, and **Update yt-dlp**.

<p align="center"><img src="docs/media/04-settings.gif" alt="The Settings view" width="860"></p>

### More ways to open it

- **Right-click** a video, a link, or the page → **"Download … with GrabmOJi"**.
- **Side panel:** the ▣ button at the bottom-right docks GrabmOJi to the side of the browser, where it follows the tab you're on.
- **Paste a URL:** the 🔗 button lets you paste any video or playlist link.

---

## Telegram Bot (Optional)

Send a video link to your own Telegram bot from your phone—your PC downloads it and sends the file back to the chat (up to 2 GB).

### Setup
1. **Install Python 3.12+** and create the bot environment:
   ```powershell
   winget install Python.Python.3.12
   powershell -ExecutionPolicy Bypass -File "bot\setup.ps1"
   ```
   *(Requires `native\install.ps1` to be run first.)*

2. **Create a bot token**: Message [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot`, and copy the bot token.
3. **Get API credentials**: Sign in at [my.telegram.org](https://my.telegram.org), open **API development tools**, create an app, and copy `api_id` and `api_hash`.
4. **Configure & authorize**:
   - Open `bot\config.json` (created from `bot\config.example.json`) and fill in `api_id`, `api_hash`, and `bot_token`.
   - Run `bot\start-bot.bat` and send a message to your bot on Telegram.
   - The bot will reply with your Telegram user ID. Add it to `"allowed_users"` in `bot\config.json` (e.g. `[123456789]`) and restart the bot.

### Bot Usage
- Send any link and tap a quality button.
- Send `<link> 1:30-2:45` to download only a specific section.
- Use `/settings` in chat to toggle Quick Mode, Auto-Split (for files over 2 GB), Subtitles, SponsorBlock, and more.
- Use `/update` to update `yt-dlp`.

> **Keep private:** Never share `bot\config.json` or `bot\grabmoji-bot.session`—both are git-ignored by default.

---

## Troubleshooting

| Issue | Fix |
| --- | --- |
| `"helper not installed"` | Run `native\install.ps1` from a normal PowerShell window, then reload the extension. |
| YouTube downloads fail | Click **Update yt-dlp** in the extension card/Settings (or run `winget upgrade yt-dlp.yt-dlp`). |
| `"FFmpeg isn't where it was"` | FFmpeg moved after a `winget` update—re-run `native\install.ps1` and reload the extension. |
| Site refuses download | Reload the page, play the video briefly, and try again—or switch to **yt-dlp** mode. |

---

## Project Structure

```text
GrabmOJi/
├── manifest.json         # Extension manifest (MV3)
├── background.js         # Service worker: media detection, queue, native messaging
├── popup.html / .js/.css # Extension popup & side panel UI
├── offscreen.html / .js  # Offscreen document for HLS/stream downloading & decryption
├── hls.js                # HLS playlist & AES-128 segment handling
├── icons/                # Extension icons
├── docs/media/           # GIFs and the walkthrough video used in this README
├── native/
│   ├── install.ps1       # Registers the Deno native messaging host
│   └── host.ts           # Native messaging bridge to yt-dlp & FFmpeg
└── bot/
    ├── bot.py            # Telethon MTProto Telegram bot
    ├── scraper.py        # Headless page & stream scraper for the bot
    ├── hls.py            # Async HLS downloader for the bot
    ├── config.example.json
    ├── setup.ps1
    └── start-bot.bat
```

---

## License

Copyright (C) 2026 xuenoj96

GrabmOJi is free software, released under the [GNU General Public License v3.0](LICENSE) (GPL-3.0). You can use, change and share it freely. If you share a changed version, you must release its source code under GPL-3.0 too, so it stays open. It comes with no warranty.

GrabmOJi doesn't include yt-dlp, FFmpeg or Deno. It runs the copies you install, and they keep their own licenses.

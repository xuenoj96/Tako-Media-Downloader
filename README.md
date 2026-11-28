# GrabmOJi

A Windows Chrome/Chromium media downloader extension powered by `yt-dlp` and an in-browser stream scraper, with an optional self-hosted Telegram bot for sending videos straight to your phone.

> **Supported browsers:** Chrome, Edge, Brave, Chromium, Vivaldi (Windows)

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
1. Open `chrome://extensions` (or your Chromium browser's extensions page).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `GrabmOJi` folder.

---

## Usage

- Click the **GrabmOJi** toolbar icon or press **`Alt+Shift+D`** (you can also pin it to the **Side Panel**).
- Pick a format and quality, optionally rename the file, and click **Download**.
- Use the **arrow menu** next to Download for:
  - *Save as*
  - *Audio only*
  - *Download with yt-dlp*
  - *Download a section* (`From` / `To`)
  - *Preview* / *Copy URL*
- Right-click any video, link, or page for **"Download ... with GrabmOJi"**.
- Click the **Settings** (gear) icon to configure default format/quality, Downloads subfolder, max concurrent downloads, `.ts` → `.mp4` remuxing, cookies, playlists, subtitles, cover art, SponsorBlock, and `yt-dlp` updates.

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

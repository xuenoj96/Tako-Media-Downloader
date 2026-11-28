<p align="center"><img src="icons/icon128.png" alt="Tako icon: a smiling coral octopus" width="112"></p>

<h1 align="center">Tako Media Downloader</h1>

<p align="center">Download videos from almost any website, right from your browser.<br>Free, open source, and everything runs on your own PC.</p>

<p align="center">
  <a href="QUICKSTART.md"><b>Quick start</b></a> ·
  <a href="#install">Install</a> ·
  <a href="#how-to-use-it">How to use it</a> ·
  <a href="#telegram-bot-optional">Telegram bot</a> ·
  <a href="#if-something-goes-wrong">Help</a>
</p>

> **New here?** The **[Quick start](QUICKSTART.md)** gets you going in 4 steps, with no tech words.

Works on Windows with Chrome, Edge, Brave, Chromium and Vivaldi.

<p align="center">
  <img src="docs/screenshots/panel-light.png" alt="Tako panel in light mode" width="400">&nbsp;&nbsp;
  <img src="docs/screenshots/panel-dark.png" alt="Tako panel in dark mode" width="400">
</p>

---

## Why Tako?

- **No ads, no tracking.** Tako runs on your PC. Nothing is sent to anyone else's servers.
- **Works on lots of sites.** YouTube and about 1,800 other sites through [yt-dlp](https://github.com/yt-dlp/yt-dlp), plus a built-in finder for videos on any other page.
- **Gets your phone videos too.** An optional Telegram bot downloads links you send from your phone and sends the video back (up to 2 GB).
- **Open source.** You can read every line. It isn't on the Chrome Web Store, because the store doesn't allow YouTube downloaders.

## What it can do

- Download a video in the format and quality you choose, and see the file size first
- Download audio only (MP3)
- Download just part of a video (from 1:20 to 2:05, say)
- Rename the file before saving
- Download every video on a page at once
- Download from a right-click menu, a keyboard shortcut, or a side panel

> Videos protected by DRM (Netflix, Disney+, Prime Video and similar) can't be downloaded.
>
> **Please use it responsibly.** Only download videos you have the right to: your own uploads, free-to-use videos, or videos a site lets you save.

---

## Install

You need to do this only once.

**1. Install the tools Tako uses.** Open PowerShell and run:

```powershell
winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
```

**2. Set up the helper.** In PowerShell, go to the Tako folder and run:

```powershell
powershell -ExecutionPolicy Bypass -File "native\install.ps1"
```

If you move the Tako folder later, run this again.

**3. Add Tako to your browser.**

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
2. Turn on **Developer mode** (top right; in Edge it's on the left).
3. Click **Load unpacked** and pick the Tako folder.
4. Click the puzzle-piece icon in the toolbar and **pin Tako**.

**Updating:** put the new files in the same folder, then click ↻ on Tako's card in the extensions page.

---

## How to use it

### Download a video

1. Open a page with a video.
2. Click the **Tako** icon, or press **Alt + Shift + D**.
3. Pick a format and quality, then click **Download**.
4. When it says **✓ Saved**, the video is in your Downloads folder.

**No video showing?** Play the video for a few seconds, then open Tako again.

### More options

- **Rename:** click the ✏️ pencil before downloading.
- **The ▾ arrow** next to Download has: *Save as*, *Audio only (MP3)* (for YouTube and yt-dlp sites), *Download a section*, *Preview*, and *Copy URL*.
- **Several videos on a page:** click **Download all**. Three run at a time; the rest wait their turn.
- **History:** the 🕘 clock shows what you've downloaded.
- **Right-click** a video or link and choose **Download … with Tako**.
- **Side panel:** the ▣ button keeps Tako open at the side of the browser.
- **Paste a link:** the 🔗 button downloads any video link you paste.

### Two ways to find videos

For sites other than YouTube, you can switch at the bottom of the panel. Tako remembers your choice for each site.

| Mode | What it does | Use it when |
| --- | --- | --- |
| **Scraper** | Finds the video files on the page and downloads them in your browser, logged in as you | The site needs you to be logged in |
| **yt-dlp** | Lets yt-dlp read the page (about 1,800 sites) | It's a well-known video site, or you want the best quality |

YouTube always uses yt-dlp.

### Settings

Click the ⚙️ gear to choose your favorite format and quality, a folder inside Downloads, how many downloads run at once, subtitles, and more. If YouTube stops working, click **Update yt-dlp** here.

---

## Telegram bot (optional)

Send a video link to your own Telegram bot from your phone. Your PC downloads it and the bot sends the video back, up to 2 GB.

**Set it up (once):**

1. Install Python, then set up the bot (do the [Install](#install) steps first):
   ```powershell
   winget install Python.Python.3.12
   powershell -ExecutionPolicy Bypass -File "bot\setup.ps1"
   ```
2. In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the **bot token** it gives you.
3. Go to [my.telegram.org](https://my.telegram.org), open **API development tools**, create an app, and copy the **api_id** and **api_hash**.
4. Put those three into `bot\config.json`.
5. Start `bot\start-bot.bat` and send your bot a message. It replies with your user ID. Put that ID in `"allowed_users"` in `bot\config.json` (like `[123456789]`) and restart the bot. Now only you can use it.

**Using it:** send a link and tap a quality. Send `link 1:30-2:45` to get just that part. `/settings` changes options and `/update` updates yt-dlp. Your PC must be on with the bot window open.

> **Keep `bot\config.json` and `bot\grabmoji-bot.session` private.** Anyone with them can use your bot. They're never uploaded to GitHub.

---

## If something goes wrong

| Problem | Fix |
| --- | --- |
| "Helper not installed" | Run `native\install.ps1` again, then click ↻ on Tako in the extensions page |
| YouTube stops working | Settings ⚙️ → **Update yt-dlp** |
| "FFmpeg isn't where it was" | FFmpeg was updated. Run `native\install.ps1` again and click ↻ |
| A site won't download | Reload the page, play the video for a moment, and try again, or switch to **yt-dlp** mode |

---

## What's in the folder

```text
manifest.json, background.js   the extension's brain: finds videos, runs downloads
popup.html, .js, .css          the Tako panel
offscreen.html, .js, hls.js    downloads streams and decrypts them
icons/                         the Tako icon
native/                        the helper that runs yt-dlp and FFmpeg
bot/                           the Telegram bot
docs/demo/                     scripts that can record demo GIFs (optional)
```

---

## License

Copyright (C) 2026 xuenoj96

Tako Media Downloader is free software under the [GNU General Public License v3.0](LICENSE). You can use, change and share it. If you share a changed version, you must share its source code under the same license. It comes with no warranty.

Tako doesn't include yt-dlp, FFmpeg or Deno. It uses the copies you install, which have their own licenses.

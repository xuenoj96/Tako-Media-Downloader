Tako Media Downloader (Windows, macOS & Linux) - Chrome, Edge, Brave, Chromium, Vivaldi & Firefox
================================================================================

WHAT IT DOES
  YouTube        always downloads with yt-dlp: open a video, playlist, or channel tab and its card appears.
  Other sites    two modes, switched at the bottom of the panel and remembered per site:
                 - Scraper: finds video files, HLS (.m3u8, including AES-128), and MPEG-DASH (.mpd)
                   streams on the page using your browser cookies.
                 - yt-dlp: hands the page to yt-dlp (~1,800 sites), forwarding your site cookies.
  DRM-protected streams (Netflix, Disney+, Prime Video, ...) can't be downloaded.

INSTALL (once)
  Windows:
    1. winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
    2. powershell -ExecutionPolicy Bypass -File "native\install.ps1"
  macOS:
    1. brew install deno yt-dlp ffmpeg
    2. chmod +x native/install.sh && ./native/install.sh
  Linux:
    1. Install deno, yt-dlp, and ffmpeg (e.g. pacman -S deno yt-dlp ffmpeg, or apt/dnf + deno.land/install.sh)
    2. export PATH="$HOME/.deno/bin:$PATH" && chmod +x native/install.sh && ./native/install.sh
  Browser:
    - Chromium browsers: chrome://extensions -> Developer mode -> Load unpacked -> pick this folder.
    - Firefox 128+: load Tako-Media-Downloader-v1.3.0-firefox.xpi (after installing your OS helper above).
  To remove the helper: install.ps1 -Uninstall (Windows) or ./native/install.sh --uninstall (macOS/Linux).

USING IT
  Click the toolbar icon (or press Alt+Shift+D). Pick a format (MP4, WEBM, MKV, MP3, M4A, OPUS, FLAC, WAV)
  and quality with size estimates, rename with the pencil, and press Download.
  Playlists include "Pick videos..." to select ranges (e.g. 1-10, 15) or skip videos already in history.
  Queue bar pauses/resumes waiting downloads; failed jobs have one-click Retry (and Retry with cookies).

SETTINGS (gear icon)
  Preferred format & quality, Downloads subfolder, concurrent downloads, skip duplicates in history,
  Save as, .ts -> .mp4 remuxing, cookies (including YouTube & one-click cookies.txt export for the bot),
  playlists, subtitles, cover art, metadata/chapters, SponsorBlock presets, helper status & Update yt-dlp.

TELEGRAM BOT (get videos on your phone)
  Windows:  winget install Python.Python.3.12 && powershell -ExecutionPolicy Bypass -File "bot\setup.ps1"
            Start with bot\start-bot.bat
  Unix:     chmod +x bot/setup.sh bot/start-bot.sh && ./bot/setup.sh
            Start with ./bot/start-bot.sh
  Fill in api_id, api_hash, bot_token, and allowed_users in bot/config.json (see README.md).

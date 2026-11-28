Tako Media Downloader - download videos in Chrome (and Edge, Brave, Chromium, Vivaldi)
================================================================================

WHAT IT DOES
  YouTube        always downloads with yt-dlp: open a video (or a playlist) and its card appears.
  Other sites    two modes, switched at the bottom of the panel and remembered per site:
                 - Scraper: finds the video files in the page (<video> tags, links, the files and
                   streams it loads while playing) and downloads them in Chrome with your cookies.
                   HLS streams (.m3u8) are assembled, AES-128 encrypted ones decrypted, and .ts
                   results turned into .mp4.
                 - yt-dlp: hands the page to yt-dlp (about 1,800 sites), with that site's cookies.
  DRM-protected streams (Netflix, Disney+, Prime Video, ...) can't be downloaded.

INSTALL (once)
  1. Install the tools:   winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
  2. Register the helper from a normal PowerShell window (Start menu, not from another app):
       powershell -ExecutionPolicy Bypass -File "native\install.ps1"
  3. Open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick this folder.
  Run install.ps1 again after moving this folder. To remove the helper: install.ps1 -Uninstall

USING IT
  Click the toolbar icon (or press Alt+Shift+D). Pick a format and quality in the grey box (with a
  size estimate), rename with the pencil, press Download. The arrow next to Download has: Save as,
  audio only, Download with yt-dlp, Download a section (From/To), Preview, Copy URL.
  Right-click a video, a link or the page for "Download ... with Tako".
  Pages with several videos get a "Download all" button. At most 3 downloads run at once (Settings);
  the rest wait as "Queued".

SETTINGS (gear icon)
  Preferred format and quality, a subfolder inside Downloads, downloads at the same time, Save as,
  .ts -> .mp4, default mode for other sites, and for yt-dlp: cookies (also for YouTube if you want
  age-restricted or members-only videos), whole playlists, subtitles and their languages, cover art,
  SponsorBlock (cuts sponsor segments out of YouTube videos), helper status and "Update yt-dlp".

IF SOMETHING GOES WRONG
  "helper not installed"        run native\install.ps1 from a normal PowerShell window, reload.
  YouTube suddenly fails        click "Update yt-dlp" on the card or in Settings  (or: winget upgrade yt-dlp.yt-dlp)
  "FFmpeg isn't where it was"   FFmpeg was updated by winget and moved: run native\install.ps1 again, reload.
  A site refuses the download   reload the page, play the video for a moment, try again, or use
                                "Download with yt-dlp" from the arrow menu.

TELEGRAM BOT (get videos on your phone)
  Send a link to your own Telegram bot from your iPhone: this PC downloads it with yt-dlp and the bot
  sends the file back, up to 2 GB. Uses the same yt-dlp/FFmpeg as the extension (install the helper first).
  The PC must be on and the bot window open. Sites that only work in Scraper mode don't work here.
  Set up (once):
    1. Python:  winget install Python.Python.3.12   then:  powershell -ExecutionPolicy Bypass -File "bot\setup.ps1"
    2. In Telegram, message @BotFather, send /newbot, pick a name. It gives you the bot token.
    3. On my.telegram.org sign in with your phone number, open "API development tools", create an app
       (any name). It shows api_id and api_hash.
    4. Put the three into bot\config.json, start bot\start-bot.bat, and message your bot. It answers with
       your user ID: put it in "allowed_users" (e.g. [123456789]) and restart the bot. Nobody else can use it.
  Using it: send a link, tap a quality. "link 1:30-2:45" downloads only that part. /update updates yt-dlp.
  Other settings in bot\config.json: subfolder (inside Downloads), keep_files (false = delete from the PC
  once sent), parallel (downloads at once), subtitles + subtitle_langs, embed_thumbnail, sponsorblock,
  cookies_file (a cookies.txt export, for members-only or age-restricted videos of your own account).
  Keep bot\config.json and bot\grabmoji-bot.session private: they let anyone run your bot.

FILES
  manifest.json, background.js   the extension's brain (finding videos, running downloads)
  popup.html/.js/.css            the panel
  offscreen.html/.js, hls.js     stream downloading and decryption
  native\                        the yt-dlp helper (host.ts, run by Deno through host.bat)
  bot\                           the Telegram bot (bot.py, setup.ps1, start-bot.bat, config.json)

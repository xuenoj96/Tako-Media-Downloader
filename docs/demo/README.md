# Demo recordings

Optional: these scripts record demo GIFs and a walkthrough video of Tako into `docs/media`. The README doesn't use them right now. They're here if you want to make some.

```powershell
powershell -ExecutionPolicy Bypass -File docs\demo\run.ps1
```

Each scene takes 15–30 seconds, and the whole run takes about 3 minutes. To redo only some scenes, name them: `run.ps1 02-options 04-settings`. This updates only those GIFs. The walkthrough video is rebuilt only on a full run.

## How it works

1. **Demo clips:** `run.ps1` makes three short clips from FFmpeg test patterns. The recordings never show anyone else's video.
2. **Demo site:** `server.ts` serves a small fake site (`site/watch.html`, `site/gallery.html`) on `127.0.0.1:8765`. Downloads are slowed to 2.5 MB/s so the progress bar is visible.
3. **Recording:** `record.ts` starts Brave headless, with a fresh profile in this folder and Tako loaded. It opens the page and the panel (`popup.html?tab=<id>`), then clicks through each scene. It saves the browser's screencast frames plus a timeline of cursor moves, clicks and captions. Downloads go to a sandbox folder here, never to your real Downloads.
4. **Composing:** `compose.ts` draws each frame: a browser frame (`site/stage.html`), the page, the panel dropping down from the toolbar icon, the cursor, click ripples and captions. It pipes them into FFmpeg, which makes a GIF and an MP4 per scene plus `tako-walkthrough.mp4`.

The scenes and captions are at the bottom of `record.ts`. Brave is used because Chrome no longer loads unpacked extensions from the command line. Your own Brave profile isn't touched.

Recorded frames, clips and outputs are git-ignored. Only the scripts are committed.

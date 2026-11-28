# Tako quick start

<img src="icons/icon48.png" alt="" width="48" align="right">

Follow these 4 steps in order. It takes about 2 minutes.

---

## Step 1: Download Tako

1. On the GitHub page, click **Releases** on the right (or [go to Releases](../../releases)).
2. Under the newest release, open **Assets** and download the `.zip` file.
3. Right-click the `.zip` file → **Extract All…** and put it somewhere safe, like `Documents\Tako`.

> ⚠️ Don't move or delete this folder later. Your browser needs it to stay where it is.

---

## Step 2: Install the tools Tako needs

1. Press the **Windows key**, type **PowerShell**, and open **Windows PowerShell**.
2. Paste this line and press **Enter**:

   ```powershell
   winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
   ```

3. If it asks `[Y/N]`, type **Y** and press **Enter**.
4. Wait until it finishes. "Already installed" is fine.

---

## Step 3: Set up the helper

In the **same PowerShell window**:

1. Type `cd ` (with a space), **drag your Tako folder** into the window, and press **Enter**.
2. Paste this line and press **Enter**:

   ```powershell
   powershell -ExecutionPolicy Bypass -File "native\install.ps1"
   ```

3. When it says **Helper installed**, you can close PowerShell.

---

## Step 4: Add Tako to your browser

1. Open a new tab and go to `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
2. Turn on **Developer mode** (top right; in Edge it's on the left).
3. Click **Load unpacked** and choose your Tako folder (the one with `manifest.json` inside).
4. Click the **puzzle piece** at the top right and **pin** Tako, so its octopus icon is always there.

---

## Using Tako

1. Open a page with a video.
2. Click the **octopus icon** (or press **Alt + Shift + D**).
3. Click **Download**. The video goes to your **Downloads** folder.

---

## Moving the Tako folder later

1. Move the folder to its new place.
2. Do **Step 3** again from the new place.
3. In `chrome://extensions`, click **Remove** on Tako, then **Load unpacked** and pick the folder in its new place.

---

## Quick fixes

| Problem | Fix |
| --- | --- |
| "Helper not installed" | Do **Step 3** again, then click **↻** on Tako in `chrome://extensions` |
| No video found | Play the video for a few seconds, then open Tako again. Still nothing? Switch between **Scraper** and **yt-dlp** at the bottom of the panel |
| YouTube stops working | Open Tako → ⚙️ **Settings** → **Update yt-dlp** |

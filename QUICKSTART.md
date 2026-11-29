# Tako quick start

<img src="icons/icon48.png" alt="" width="48" align="right">

Follow these 4 steps in order. It takes about 2 minutes.

---

## Step 1: Download Tako for your OS

1. On the GitHub page, click **Releases** on the right (or [go to Releases](../../releases)).
2. Under **Assets**, download the file that matches your system:
   - **Windows (Chrome / Edge / Brave):** `Tako-Media-Downloader-v1.3.0-windows-chrome.zip`
   - **macOS (Chrome / Edge / Brave):** `Tako-Media-Downloader-v1.3.0-macos-chrome.zip`
   - **Linux (Chrome / Chromium / Brave):** `Tako-Media-Downloader-v1.3.0-linux-chrome.zip`
   - **Firefox:** also grab `Tako-Media-Downloader-v1.3.0-firefox.xpi`
3. Extract the `.zip` file somewhere permanent, like `Documents/Tako`.

> ⚠️ Don't move or delete this folder later. Your browser needs it to stay where it is.

---

## Step 2: Install the tools Tako needs

- **Windows (PowerShell):**
  ```powershell
  winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
  ```
- **macOS (Terminal with Homebrew):**
  ```bash
  brew install deno yt-dlp ffmpeg
  ```
- **Linux (Terminal):**
  - **Arch:** `sudo pacman -S deno yt-dlp ffmpeg`
  - **Ubuntu / Debian:**
    ```bash
    sudo apt update && sudo apt install -y ffmpeg curl unzip
    sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
    curl -fsSL https://deno.land/install.sh | sh
    ```
  - **Fedora:** `sudo dnf install -y ffmpeg yt-dlp curl unzip && curl -fsSL https://deno.land/install.sh | sh`

---

## Step 3: Set up the helper

From inside your Tako folder:

- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File "native\install.ps1"
  ```
- **macOS (Terminal):**
  ```bash
  chmod +x native/install.sh
  ./native/install.sh
  ```
- **Linux (Terminal):**
  ```bash
  export PATH="$HOME/.deno/bin:$PATH"
  chmod +x native/install.sh
  ./native/install.sh
  ```

When it says **Helper installed**, you can close the terminal window.

---

## Step 4: Add Tako to your browser

- **Chrome / Edge / Brave / Vivaldi:**
  1. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
  2. Turn on **Developer mode**.
  3. Click **Load unpacked** and choose your Tako folder (the one with `manifest.json` inside).
  4. Click the **puzzle piece** in the toolbar and **pin** Tako.
- **Firefox (128+):**
  - Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and pick the built `release/Tako-Media-Downloader-v1.3.0-firefox.xpi` (or copy `manifest.firefox.json` to `manifest.json` and pick it).

---

## Using Tako

1. Open a page with a video or playlist.
2. Click the **octopus icon** (or press **Alt + Shift + D**).
3. Pick your format/quality (or **Pick videos…** on a playlist) and click **Download**. Files go to your **Downloads** folder.

---

## Quick fixes

| Problem | Fix |
| --- | --- |
| "Helper not installed" | Run **Step 3** again, then reload Tako in your extensions page |
| No video found | Play the video for a few seconds, then open Tako again. Still nothing? Switch between **Scraper** and **yt-dlp** at the bottom of the panel |
| Age-restricted / members-only video | Click **Retry with cookies** on the card, or turn on **YouTube cookies** in ⚙️ **Settings** |
| YouTube stops working | Open Tako → ⚙️ **Settings** → **Update yt-dlp** |

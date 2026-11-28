# ⚡ GrabmOJi — 2-Minute Quick Start (No Tech Jargon)

Just want to download videos? Follow these **4 steps** in order. Don't skip any step.

---

## Step 1: Download and unzip GrabmOJi

1. Click **Releases** on the right side of the GitHub page (or [go to Releases](../../releases)).
2. Download **`GrabmOJi-v1.0.1.zip`** (the `.zip` file under *Assets*).
3. Right-click the `.zip` file → **Extract All…** and put it somewhere safe (for example: `Documents\GrabmOJi`).

> ⚠️ **Important:** Do **not** delete or move this folder later—your browser needs it to stay where it is.

---

## Step 2: Install the 3 required tools (1 command)

1. Press the **Windows key** on your keyboard, type **`PowerShell`**, and click **Windows PowerShell**.
2. Copy and paste this exact line into PowerShell and press **Enter**:

   ```powershell
   winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
   ```

3. If it asks you to agree (`[Y/N]`), type **`Y`** and press **Enter**.
4. Wait until it says everything is installed. *(If you see a message saying one is already installed, that's fine!)*

---

## Step 3: Run the setup script

Keep that **same PowerShell window** open:

1. Type `cd ` (with a space after `cd`), **drag and drop** your unzipped `GrabmOJi` folder into the PowerShell window, and press **Enter**.
2. Copy and paste this line and press **Enter**:

   ```powershell
   powershell -ExecutionPolicy Bypass -File "native\install.ps1"
   ```

3. Wait until it says **`Helper installed for ...`**. You can close PowerShell now.

---

## Step 4: Add GrabmOJi to your browser

1. Open a new tab in **Chrome** (or **Edge** / **Brave**) and go to:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
2. Turn **ON** the **Developer mode** switch *(top-right corner in Chrome/Brave, or left sidebar in Edge)*.
3. Click **Load unpacked**.
4. Select your unzipped **`GrabmOJi`** folder *(if you see another `GrabmOJi` folder inside it, pick the one that contains `manifest.json`)*.
5. Click the **puzzle piece icon** at the top-right of your browser and click the **pin** next to **GrabmOJi** so you can always see it.

---

## How to use it

1. Open any page with a video (YouTube, etc.).
2. Click the **GrabmOJi** icon in your toolbar (or press **`Alt + Shift + D`**).
3. Click **Download**. Your video is saved in your **Downloads** folder!

---

## Want to move the GrabmOJi folder later?

If you unzipped GrabmOJi into your **Downloads** folder, set everything up, and now want to move it somewhere safer (like **Documents**), do these 3 steps:

1. **Move the folder** from `Downloads` to the new place (for example, `Documents\GrabmOJi`).
2. **Re-run the setup script** from the new location:
   - Open **Windows PowerShell** (Windows key → type `PowerShell`).
   - Type `cd ` (with a space), **drag and drop** the moved `GrabmOJi` folder into PowerShell, and press **Enter**.
   - Paste this and press **Enter**:
     ```powershell
     powershell -ExecutionPolicy Bypass -File "native\install.ps1"
     ```
3. **Point your browser to the new folder:**
   - Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
   - Click **Remove** on the old GrabmOJi card.
   - Click **Load unpacked** and pick the `GrabmOJi` folder in its **new** location.
   - Pin the icon again if needed.

---

## Quick fixes if something goes wrong

| Problem | Fix |
| --- | --- |
| **"Helper not installed"** | Do **Step 3** again, then go to `chrome://extensions` and click the **↻** reload button on GrabmOJi. |
| **No video found on a page** | Press **Play** on the video for 2–3 seconds, then open GrabmOJi again. Still nothing? Switch between **Scraper** and **yt-dlp** at the bottom of the GrabmOJi popup. |
| **YouTube stops working** | Open GrabmOJi → click the **⚙️ Settings** gear → click **Update yt-dlp**. |
| **Moved the GrabmOJi folder** | Follow **Want to move the GrabmOJi folder later?** right above (re-run `native\install.ps1` + **Remove** and **Load unpacked** from the new folder). |

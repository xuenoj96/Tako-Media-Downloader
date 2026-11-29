// Cross-platform release packager for Tako Media Downloader (pure Deno, no external zip binary required).
// Builds separate OS downloads so users can pick the exact archive for their operating system:
//   - release/Tako-Media-Downloader-v<ver>-windows-chrome.zip  (Windows: Chrome, Edge, Brave, Chromium, Vivaldi)
//   - release/Tako-Media-Downloader-v<ver>-macos-chrome.zip    (macOS:   Chrome, Edge, Brave, Chromium, Vivaldi)
//   - release/Tako-Media-Downloader-v<ver>-linux-chrome.zip    (Linux:   Chrome, Edge, Brave, Chromium, Vivaldi)
//   - release/Tako-Media-Downloader-v<ver>-firefox.xpi         (Firefox add-on for Windows, macOS & Linux)
//
// Run: deno run --allow-read --allow-write scripts/package.ts

const ROOT = new URL("../", import.meta.url);

// ---------- CRC32 & pure-Web-Streams ZIP writer ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

type ZipEntry = { name: string; data: Uint8Array; executable?: boolean };

async function buildZip(entries: ZipEntry[]): Promise<Uint8Array> {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = new TextEncoder().encode(e.name.replace(/\\/g, "/"));
    const crc = crc32(e.data);
    const compressed = e.data.length > 64 ? await deflateRaw(e.data) : e.data;
    const useDeflate = compressed.length < e.data.length;
    const body = useDeflate ? compressed : e.data;
    const method = useDeflate ? 8 : 0;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x599d, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true); // Unix creator so chmod +x bits are preserved on macOS/Linux
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x599d, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, ((e.executable ? 0o100755 : 0o100644) << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    localParts.push(local, body);
    centralParts.push(central);
    offset += local.length + body.length;
  }

  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

const enc = (s: string) => new TextEncoder().encode(s);

async function readEntry(srcRelPath: string, zipName = srcRelPath): Promise<ZipEntry> {
  const raw = await Deno.readFile(new URL(srcRelPath, ROOT));
  if (srcRelPath.endsWith(".sh")) {
    const lf = new TextDecoder().decode(raw).replace(/\r\n/g, "\n");
    return { name: zipName, data: enc(lf), executable: true };
  }
  return { name: zipName, data: raw };
}

// OS-specific Quick Start guides so each download only shows instructions for that OS.
function quickstartFor(os: "windows" | "macos" | "linux"): ZipEntry {
  if (os === "windows") {
    return {
      name: "QUICKSTART.md",
      data: enc(`# Tako Quick Start (Windows — Chrome, Edge, Brave, Vivaldi)

1. **Extract this zip** somewhere permanent, like \`Documents\\Tako\`.
2. **Install required tools** in PowerShell:
   \`\`\`powershell
   winget install DenoLand.Deno yt-dlp.yt-dlp Gyan.FFmpeg
   \`\`\`
3. **Register the native helper** in PowerShell (from inside this folder):
   \`\`\`powershell
   powershell -ExecutionPolicy Bypass -File "native\\install.ps1"
   \`\`\`
4. **Load in your browser:**
   - Open \`chrome://extensions\` (or \`edge://extensions\`, \`brave://extensions\`).
   - Turn on **Developer mode**.
   - Click **Load unpacked** and pick this folder.
   - Pin **Tako** in the toolbar and press **Alt + Shift + D** on any video page!
`),
    };
  }
  if (os === "macos") {
    return {
      name: "QUICKSTART.md",
      data: enc(`# Tako Quick Start (macOS — Chrome, Edge, Brave, Vivaldi)

1. **Extract this zip** somewhere permanent, like \`~/Documents/Tako\`.
2. **Install required tools** in Terminal (using Homebrew):
   \`\`\`bash
   brew install deno yt-dlp ffmpeg
   \`\`\`
3. **Register the native helper** in Terminal (from inside this folder):
   \`\`\`bash
   chmod +x native/install.sh
   ./native/install.sh
   \`\`\`
4. **Load in your browser:**
   - Open \`chrome://extensions\` (or \`brave://extensions\`, \`edge://extensions\`).
   - Turn on **Developer mode** (top right).
   - Click **Load unpacked** and pick this folder.
   - Pin **Tako** in the toolbar and press **Option + Shift + D** on any video page!
`),
    };
  }
  return {
    name: "QUICKSTART.md",
    data: enc(`# Tako Quick Start (Linux — Chrome, Chromium, Brave, Edge, Vivaldi)

1. **Extract this zip** somewhere permanent, like \`~/Tako\`.
2. **Install \`ffmpeg\`, \`yt-dlp\`, and \`deno\`:**
   - **Arch / Manjaro:** \`sudo pacman -S deno yt-dlp ffmpeg\`
   - **Ubuntu / Debian:**
     \`\`\`bash
     sudo apt update && sudo apt install -y ffmpeg curl unzip
     sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
     curl -fsSL https://deno.land/install.sh | sh
     \`\`\`
   - **Fedora:** \`sudo dnf install -y ffmpeg yt-dlp curl unzip && curl -fsSL https://deno.land/install.sh | sh\`
3. **Register the native helper** in Terminal (from inside this folder):
   \`\`\`bash
   export PATH="$HOME/.deno/bin:$PATH"
   chmod +x native/install.sh
   ./native/install.sh
   \`\`\`
4. **Load in your browser:**
   - Open \`chrome://extensions\` (or \`brave://extensions\`, \`edge://extensions\`).
   - Turn on **Developer mode** (top right).
   - Click **Load unpacked** and pick this folder.
   - Pin **Tako** in the toolbar and press **Alt + Shift + D** on any video page!
`),
  };
}

const WEBEXT_FILES = [
  "background.js",
  "dash.js",
  "hls.js",
  "media.js",
  "offscreen.html",
  "offscreen.js",
  "popup.css",
  "popup.html",
  "popup.js",
  "icons/icon-small.svg",
  "icons/icon.svg",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "icons/icon128.png",
];

const SHARED_DOC_AND_BOT_CORE = [
  "LICENSE",
  "README.md",
  "README.txt",
  "native/host.ts",
  "bot/bot.py",
  "bot/hls.py",
  "bot/scraper.py",
  "bot/config.example.json",
  "bot/requirements.txt",
];

async function main() {
  const chromeManifest = JSON.parse(await Deno.readTextFile(new URL("manifest.json", ROOT)));
  const firefoxManifest = JSON.parse(await Deno.readTextFile(new URL("manifest.firefox.json", ROOT)));
  if (chromeManifest.version !== firefoxManifest.version) {
    throw new Error(`Version mismatch: manifest.json (${chromeManifest.version}) vs manifest.firefox.json (${firefoxManifest.version})`);
  }
  const ver = chromeManifest.version;
  const outDir = new URL("release/", ROOT);
  await Deno.remove(outDir, { recursive: true }).catch(() => {});
  await Deno.mkdir(outDir, { recursive: true });

  const chromeManifestEntry = await readEntry("manifest.json");
  const webEntries = await Promise.all(WEBEXT_FILES.map(f => readEntry(f)));
  const coreEntries = await Promise.all(SHARED_DOC_AND_BOT_CORE.map(f => readEntry(f)));

  // 1. Windows (Chrome / Edge / Brave / Chromium / Vivaldi)
  const windowsZip = await buildZip([
    chromeManifestEntry,
    ...webEntries,
    ...coreEntries,
    quickstartFor("windows"),
    await readEntry("native/install.ps1"),
    await readEntry("bot/setup.ps1"),
    await readEntry("bot/start-bot.bat"),
  ]);

  // 2. macOS (Chrome / Edge / Brave / Chromium / Vivaldi)
  const macosZip = await buildZip([
    chromeManifestEntry,
    ...webEntries,
    ...coreEntries,
    quickstartFor("macos"),
    await readEntry("native/install-macos.sh", "native/install.sh"),
    await readEntry("bot/setup.sh"),
    await readEntry("bot/start-bot.sh"),
  ]);

  // 3. Linux (Chrome / Chromium / Brave / Edge / Vivaldi)
  const linuxZip = await buildZip([
    chromeManifestEntry,
    ...webEntries,
    ...coreEntries,
    quickstartFor("linux"),
    await readEntry("native/install-linux.sh", "native/install.sh"),
    await readEntry("bot/setup.sh"),
    await readEntry("bot/start-bot.sh"),
  ]);

  // 4. Firefox Add-on (.xpi)
  const firefoxXpi = await buildZip([
    { name: "manifest.json", data: await Deno.readFile(new URL("manifest.firefox.json", ROOT)) },
    ...webEntries,
  ]);

  const outputs: [string, Uint8Array][] = [
    [`Tako-Media-Downloader-v${ver}-windows-chrome.zip`, windowsZip],
    [`Tako-Media-Downloader-v${ver}-macos-chrome.zip`, macosZip],
    [`Tako-Media-Downloader-v${ver}-linux-chrome.zip`, linuxZip],
    [`Tako-Media-Downloader-v${ver}-firefox.xpi`, firefoxXpi],
  ];

  console.log(`Built separate OS release archives for v${ver}:`);
  for (const [file, bytes] of outputs) {
    await Deno.writeFile(new URL(file, outDir), bytes);
    console.log(`  - release/${file} (${(bytes.length / 1024).toFixed(1)} KB)`);
  }
}

if (import.meta.main) {
  await main();
}

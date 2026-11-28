# Rebuilds the README's GIFs and walkthrough video (docs\media) by driving GrabmOJi in a
# throwaway, invisible Brave profile on a local demo page. Your own browser profile is not touched.
#
# Needs: Brave, and the GrabmOJi helper installed (native\install.ps1), which provides Deno and FFmpeg.
# Run from a normal PowerShell window:   powershell -ExecutionPolicy Bypass -File docs\demo\run.ps1
# Record only some scenes:                ... -File docs\demo\run.ps1 01-download 03-download-all
$ErrorActionPreference = 'Stop'
$demo = $PSScriptRoot
$repo = (Resolve-Path "$demo\..\..").Path
$cfgPath = "$repo\native\config.json"
if (-not (Test-Path $cfgPath)) { throw "Install the helper first: powershell -ExecutionPolicy Bypass -File native\install.ps1" }
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
$deno, $ffmpeg = $cfg.deno, $cfg.ffmpeg
if (-not (Test-Path 'C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe')) {
    throw "Brave is needed (Chrome no longer loads unpacked extensions from the command line): winget install Brave.Brave"
}

# 1. Demo clips: made from FFmpeg test patterns, so there's no third-party video in the recordings.
$media = "$demo\site\media"
New-Item -ItemType Directory -Force $media | Out-Null
Copy-Item "$env:WINDIR\Fonts\segoeuib.ttf" "$demo\font.ttf" -Force
Copy-Item "$repo\icons\icon32.png" "$demo\site\_icon.png" -Force
$clips = @(
    @{ name = 'sunset-drift'; title = 'Sunset Drift'; tone = 330; src = 'gradients=s=1280x720:r=30:c0=0xff7a59:c1=0x6a3df0:c2=0x1fb6ff:nb_colors=3:speed=0.02' },
    @{ name = 'fractal-dive'; title = 'Fractal Dive'; tone = 392; src = 'mandelbrot=s=1280x720:r=30' },
    @{ name = 'tiny-worlds';  title = 'Tiny Worlds';  tone = 262; src = 'life=s=320x180:r=15:mold=10:ratio=0.2:death_color=#14213d:life_color=#fca311,scale=1280:720:flags=neighbor,fps=30' }
)
Push-Location $media
try {
    foreach ($c in $clips) {
        if (Test-Path "$($c.name).mp4") { continue }
        Write-Host "Making demo clip $($c.name)..."
        $text = "drawtext=text='$($c.title)':fontfile=../../font.ttf:fontcolor=white:fontsize=64:x=(w-text_w)/2:y=h-140:shadowcolor=black@0.6:shadowx=3:shadowy=3,format=yuv420p"
        & $ffmpeg -hide_banner -loglevel error -y -f lavfi -i $c.src -f lavfi -i "sine=f=$($c.tone):sample_rate=44100,volume=0.08" -t 24 -vf $text `
            -c:v libx264 -preset medium -b:v 3500k -c:a aac -b:a 96k -shortest -movflags +faststart "$($c.name).mp4"
        & $ffmpeg -hide_banner -loglevel error -y -ss 4 -i "$($c.name).mp4" -frames:v 1 -vf scale=640:-2 "$($c.name).jpg"
    }
} finally { Pop-Location }

# 2. Local demo site on http://127.0.0.1:8765, then record and compose.
$env:EXT_DIR = $repo
$env:FFMPEG = $ffmpeg
$server = Start-Process $deno -ArgumentList 'run', '--allow-net=127.0.0.1:8765', '--allow-read=.', '--allow-env=RATE', 'server.ts' `
    -WorkingDirectory $demo -WindowStyle Hidden -PassThru
try {
    Start-Sleep -Seconds 2
    & $deno run -A "$demo\record.ts" @args
    if ($LASTEXITCODE) { throw "Recording failed." }
    & $deno run -A "$demo\compose.ts" @args
    if ($LASTEXITCODE) { throw "Composing failed." }
} finally {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}

# 3. Into the README's media folder.
New-Item -ItemType Directory -Force "$repo\docs\media" | Out-Null
Copy-Item "$demo\out\*.gif" "$repo\docs\media\" -Force
if (-not $args.Count -and (Test-Path "$demo\out\grabmoji-walkthrough.mp4")) { Copy-Item "$demo\out\grabmoji-walkthrough.mp4" "$repo\docs\media\" -Force }
Write-Host "Done: docs\media updated. Look at the GIFs before committing."

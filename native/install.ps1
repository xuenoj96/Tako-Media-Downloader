# Registers the yt-dlp helper for the current user across Chromium browsers and Firefox.
#   Install:   powershell -ExecutionPolicy Bypass -File install.ps1
#   Uninstall: powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$name      = 'com.grabmoji.ytdlp'
$extId     = 'diejdekojeebkeaopjabnhjgopcfmfnk'   # fixed by the "key" in ../manifest.json (same ID in every Chromium browser)
$firefoxId = 'tako@grabmoji.com'                  # browser_specific_settings.gecko.id in ../manifest.firefox.json
$here      = $PSScriptRoot
$browsers  = [ordered]@{
    'Chrome'   = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts'
    'Edge'     = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts'
    'Brave'    = 'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'
    'Chromium' = 'HKCU:\Software\Chromium\NativeMessagingHosts'
    'Vivaldi'  = 'HKCU:\Software\Vivaldi\NativeMessagingHosts'
}
$firefoxKey = 'HKCU:\Software\Mozilla\NativeMessagingHosts'

$legacy = 'com.mediagrabber.ytdlp'   # the helper's name in an older version
foreach ($key in $browsers.Values) { Remove-Item "$key\$legacy" -ErrorAction SilentlyContinue }
Remove-Item "$firefoxKey\$legacy" -ErrorAction SilentlyContinue
Remove-Item "$here\$legacy.json" -ErrorAction SilentlyContinue

if ($Uninstall) {
    foreach ($key in $browsers.Values) { Remove-Item "$key\$name" -ErrorAction SilentlyContinue }
    Remove-Item "$firefoxKey\$name" -ErrorAction SilentlyContinue
    Remove-Item "$here\$name.json", "$here\$name.firefox.json", "$here\host.bat", "$here\config.json" -ErrorAction SilentlyContinue
    Remove-Item "$here\cookies" -Recurse -ErrorAction SilentlyContinue
    Write-Host 'Helper removed.'
    return
}

function Find-Tool($cmd, $hint) {
    $c = Get-Command $cmd -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $c) { throw "$cmd not found. Install it with: winget install $hint" }
    # WinGet puts symbolic links on PATH; resolve those to the real program so the browser's PATH doesn't matter.
    # Only symbolic links: a *hard* link's "targets" are other names for the same file, and for Deno one of them
    # is node_compat_bin\node.exe, which makes Deno behave like Node.js and breaks the helper.
    $path = $c.Source
    for ($i = 0; $i -lt 8; $i++) {
        $item = Get-Item -LiteralPath $path -Force
        if ($item.LinkType -ne 'SymbolicLink' -or -not $item.Target) { break }
        $t = [string]($item.Target | Select-Object -First 1)
        $path = if ([IO.Path]::IsPathRooted($t)) { $t } else { Join-Path (Split-Path $path) $t }
    }
    $leaf = Split-Path $path -Leaf
    if ($leaf -ne "$cmd.exe") { throw "$cmd resolved to '$path', which isn't $cmd.exe - please report this." }
    $path
}
$deno   = Find-Tool 'deno'   'DenoLand.Deno'
$ytdlp  = Find-Tool 'yt-dlp' 'yt-dlp.yt-dlp'
$ffmpeg = Find-Tool 'ffmpeg' 'Gyan.FFmpeg'

# The real Downloads folder, even if it was moved to another drive.
$outDir = $null
try { $outDir = (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path } catch {}
if (-not $outDir -or -not (Test-Path $outDir)) { $outDir = Join-Path $env:USERPROFILE 'Downloads' }

$utf8 = New-Object System.Text.UTF8Encoding($false)   # UTF-8 without BOM
[IO.File]::WriteAllText("$here\config.json",
    (@{ ytdlp = $ytdlp; ffmpeg = $ffmpeg; deno = $deno; outDir = $outDir } | ConvertTo-Json), $utf8)

# Deno may only read this folder and the download folder (to avoid overwriting files with the same name),
# write browser cookies to .\cookies while yt-dlp runs, write in the download folder (only to remove a
# half-written file when a conversion is cancelled or fails), and run yt-dlp, ffmpeg,
# taskkill (for Cancel) and Explorer (for "show file").
# chcp 65001 lets the batch file hold paths with any characters (e.g. accented user names); its output is
# discarded because stdout carries the messages to the browser.
$run = "$ytdlp,$ffmpeg,C:\Windows\System32\taskkill.exe,C:\Windows\explorer.exe"
[IO.File]::WriteAllText("$here\host.bat",
    "@echo off`r`nchcp 65001 >nul`r`n`"$deno`" run --quiet --no-config --no-prompt --allow-read=`"$here,$outDir`" --allow-write=`"$here\cookies,$outDir`" --allow-run=`"$run`" `"%~dp0host.ts`"`r`n",
    $utf8)

[IO.File]::WriteAllText("$here\$name.json", (@{
    name            = $name
    description     = 'Tako yt-dlp helper'
    path            = "$here\host.bat"
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$extId/")
} | ConvertTo-Json), $utf8)

[IO.File]::WriteAllText("$here\$name.firefox.json", (@{
    name               = $name
    description        = 'Tako yt-dlp helper'
    path               = "$here\host.bat"
    type               = 'stdio'
    allowed_extensions = @($firefoxId)
} | ConvertTo-Json), $utf8)

foreach ($b in $browsers.Keys) {
    $key = "$($browsers[$b])\$name"
    New-Item $key -Force | Out-Null
    Set-Item $key -Value "$here\$name.json"
}

New-Item "$firefoxKey\$name" -Force | Out-Null
Set-Item "$firefoxKey\$name" -Value "$here\$name.firefox.json"

Write-Host "Helper installed for $($browsers.Keys -join ', '), Firefox. Downloads go to $outDir"
Write-Host "Reload Tako in your browser's extensions page to start using it."

# Sets up the GrabmOJi Telegram bot: a private Python environment with Telethon, and bot\config.json.
# Run once (and again after updating Python):  powershell -ExecutionPolicy Bypass -File "bot\setup.ps1"
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot

if (-not (Test-Path "$here\..\native\config.json")) {
    throw "Install the helper first: powershell -ExecutionPolicy Bypass -File native\install.ps1"
}
if (-not (Test-Path "$here\.venv\Scripts\python.exe")) {
    if (-not (Get-Command py -ErrorAction SilentlyContinue)) { throw "Python is missing: winget install Python.Python.3.12" }
    py -3 -m venv "$here\.venv"
}
& "$here\.venv\Scripts\python.exe" -m pip install --quiet --disable-pip-version-check -r "$here\requirements.txt"
if ($LASTEXITCODE) { throw "Installing Telethon failed (see above)." }

if (-not (Test-Path "$here\config.json")) {
    Copy-Item "$here\config.example.json" "$here\config.json"
    Write-Host "Created bot\config.json - fill in api_id, api_hash and bot_token (README.txt, 'Telegram bot')."
}
Write-Host "Done. Start the bot with bot\start-bot.bat"

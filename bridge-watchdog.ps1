# Keeps the LLM Browser Pilot bridge alive: restarts it if port 4399 stops answering.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$server = Join-Path $root 'bridge\server.js'

while ($true) {
  $alive = $false
  try { $alive = (Invoke-RestMethod -Uri 'http://127.0.0.1:4399/api/health' -TimeoutSec 3).ok } catch {}
  if (-not $alive) {
    Start-Process -FilePath $node -ArgumentList "`"$server`"" -WorkingDirectory $root -WindowStyle Hidden
    Start-Sleep -Seconds 3
  }
  Start-Sleep -Seconds 10
}

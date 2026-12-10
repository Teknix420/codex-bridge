# CodexBridge setup: creates your config (if missing) and runs the self-test.
# It does not change Codex's settings. Registering the plugin with Claude Code is the
# two commands printed at the end, which you run yourself.
param([string]$Folder = "F:\Projects")

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$stateDir = if ($env:CODEX_BRIDGE_HOME) { $env:CODEX_BRIDGE_HOME } else { Join-Path $HOME ".codex-bridge" }
$config = Join-Path $stateDir "config.json"

foreach ($tool in "node", "git", "codex") {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Write-Warning "$tool was not found on PATH." }
}

New-Item -ItemType Directory -Force $stateDir | Out-Null
if (Test-Path $config) {
  Write-Host "Keeping existing config: $config"
} else {
  $cfg = [ordered]@{
    allowed_folders      = @(@{ path = $Folder; network = $false; allow_full_access = $false })
    max_parallel         = 2
    task_timeout_minutes = 60
    default_effort       = "medium"
    usage_floor_percent  = 5
    usage_warn_percent   = 15
    review_required      = $true
    protected_paths      = @(".env", "**/*.pem", "**/secrets/**")
    memory               = @{ inject = $true; max_chars = 12000 }
  }
  $json = $cfg | ConvertTo-Json -Depth 5
  [System.IO.File]::WriteAllText($config, $json, (New-Object System.Text.UTF8Encoding $false))
  Write-Host "Created $config (approved folder: $Folder). See config.example.json for every option."
}

Write-Host "`nSelf-test:"
$req = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"codex_selftest","arguments":{}}}'
$out = $req | node (Join-Path $root "server\server.js")
($out | ConvertFrom-Json).result.content[0].text

Write-Host "`nTo add the plugin to Claude Code, run these in Claude Code (or 'claude' in a terminal):"
Write-Host "  /plugin marketplace add $root"
Write-Host "  /plugin install codex-bridge@codex-bridge-local"

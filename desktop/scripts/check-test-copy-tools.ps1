# On a throwaway Windows runner only: does the packaged test copy find Node, Git and Claude Code where the
# normal app puts them for one user, with no other copy on the computer's PATH? Changes the machine PATH.
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path 'release\win-unpacked\YouCoded Mesh test.exe').Path
$node = (Get-Command node.exe).Source
$gitRoot = Split-Path (Split-Path (Get-Command git.exe).Source)
if (-not (Test-Path "$gitRoot\cmd\git.exe")) { $gitRoot = 'C:\Program Files\Git' }

$strip = { param($p) ($p -split ';' | Where-Object { $_ -and ($_ -notmatch 'node|\\git|npm|\.local') }) -join ';' }
foreach ($scope in 'Machine', 'User') {
  $v = [Environment]::GetEnvironmentVariable('Path', $scope)
  if ($v) { [Environment]::SetEnvironmentVariable('Path', (& $strip $v), $scope) }
}
$env:Path = & $strip $env:Path
foreach ($tool in 'node', 'git', 'claude') {
  if (Get-Command $tool -ErrorAction SilentlyContinue) { throw "$tool is still on PATH: $((Get-Command $tool).Source)" }
}

function Start-Copy($label, $withTools) {
  $user = Join-Path $env:RUNNER_TEMP "user-$label"
  foreach ($d in 'AppData\Roaming', 'AppData\Local\Temp', 'Documents', 'Downloads', 'Desktop', 'Pictures', 'Music', 'Videos') {
    New-Item -ItemType Directory -Force (Join-Path $user $d) | Out-Null
  }
  if ($withTools) {
    New-Item -ItemType Directory -Force "$user\.youcoded\node", "$user\.local\bin" | Out-Null
    Copy-Item $node "$user\.youcoded\node\node.exe"
    # Stands in for Claude Code: any program that answers --version. Only the folder is being checked.
    Copy-Item $node "$user\.local\bin\claude.exe"
    New-Item -ItemType Junction -Path "$user\.youcoded\git" -Target $gitRoot | Out-Null
  }
  $saved = @{}
  foreach ($k in 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA') { $saved[$k] = [Environment]::GetEnvironmentVariable($k) }
  $env:USERPROFILE = $user; $env:HOME = $user; $env:APPDATA = "$user\AppData\Roaming"; $env:LOCALAPPDATA = "$user\AppData\Local"
  $p = Start-Process -FilePath $exe -PassThru
  $state = "$user\YouCodedMeshTest\.claude\toolkit-state\first-run-state.json"
  $log = "$user\YouCodedMeshTest\.claude\desktop.log"
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep 5
    if ((Test-Path $log) -and (Select-String -Path $log -SimpleMatch 'Detection complete' -Quiet)) { break }
  }
  Start-Sleep 5
  cmd /c "taskkill /PID $($p.Id) /T /F >NUL 2>&1"
  foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
  Write-Host "===== $label"
  Select-String -Path $log -Pattern 'detected|Detection complete|install' | ForEach-Object { Write-Host $_.Line }
  $s = Get-Content $state -Raw | ConvertFrom-Json
  $found = @{}
  foreach ($r in $s.prerequisites) { $found[$r.name] = $r.status }
  Write-Host ("node=$($found.node) git=$($found.git) claude=$($found.claude) auth=$($found.auth)")
  return $found
}

$without = Start-Copy 'no-tools' $false
foreach ($t in 'node', 'git', 'claude') { if ($without[$t] -eq 'installed') { throw "control failed: $t found on a computer that should not have it" } }
$with = Start-Copy 'normal-app-tools' $true
foreach ($t in 'node', 'git', 'claude') { if ($with[$t] -ne 'installed') { throw "the test copy does not find $t in the normal app's folder" } }
Write-Host 'The test copy finds Node, Git and Claude Code where the normal app puts them.'
exit 0

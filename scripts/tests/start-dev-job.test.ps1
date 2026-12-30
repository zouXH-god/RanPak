$ErrorActionPreference = 'Stop'
$launcher = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot '../start-dev.ps1'))
$definition = [regex]::Match($launcher, "(?s)Add-Type -TypeDefinition @'\r?\n(.*?)\r?\n'@")
if (-not $definition.Success) { throw 'Missing Windows Job definition' }
Add-Type -TypeDefinition $definition.Groups[1].Value
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('ranpak-launcher-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $testRoot | Out-Null
$fixturePath = Join-Path $testRoot 'worker with spaces.js'
[System.IO.File]::WriteAllText($fixturePath, @'
const { spawn } = require('child_process');
if (process.argv[2] === 'grandchild') { setInterval(() => {}, 1000); }
else { process.stdin.once('data', () => { const child = spawn(process.execPath, [__filename, 'grandchild'], { windowsHide: true, stdio: 'ignore' }); console.log(JSON.stringify({ parent: process.pid, child: child.pid })); setInterval(() => {}, 1000); }); }
'@)
$worker = New-Object System.Diagnostics.Process
$job = New-Object RanPakDevJob
$started = $false
try {
    $worker.StartInfo.FileName = (Get-Command node.exe).Source
    $worker.StartInfo.Arguments = '"' + $fixturePath + '"'
    $worker.StartInfo.UseShellExecute = $false
    $worker.StartInfo.CreateNoWindow = $true
    $worker.StartInfo.RedirectStandardInput = $true
    $worker.StartInfo.RedirectStandardOutput = $true
    if (-not $worker.Start()) { throw 'Fixture did not start' }
    $started = $true
    $job.Assign($worker)
    $worker.StandardInput.WriteLine('start')
    $worker.StandardInput.Flush()
    $line = $worker.StandardOutput.ReadLineAsync()
    if (-not $line.Wait(10000)) { throw 'Fixture readiness timeout' }
    $pids = $line.Result | ConvertFrom-Json
    if (-not $pids.child) { throw 'Missing grandchild PID' }
    $child = [System.Diagnostics.Process]::GetProcessById($pids.child)
    $job.Dispose()
    if (-not $worker.WaitForExit(5000)) { throw 'Job disposal did not stop its worker' }
    if (-not $child.WaitForExit(5000)) { throw 'Job disposal left a descendant running' }
    $child.Dispose()
    Write-Host 'Windows Job cleanup test passed: parent and grandchild both stopped'
} finally {
    $job.Dispose()
    if ($started -and -not $worker.HasExited) { $worker.Kill(); $worker.WaitForExit() }
    $worker.Dispose()
    $resolvedTarget = [System.IO.Path]::GetFullPath($testRoot)
    $expectedPrefix = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), 'ranpak-launcher-test-')
    if (-not $resolvedTarget.StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid test cleanup path' }
    Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
}

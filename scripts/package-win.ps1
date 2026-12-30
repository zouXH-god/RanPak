param(
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$webDir = Join-Path $root "web"
$appDir = Join-Path $root "app"
$cloudDir = Join-Path $root "cloud"
$webDist = Join-Path $webDir "dist"
$bundledDist = Join-Path $appDir "web-dist"
$releaseDir = Join-Path $root "release"
$cloudReleaseDir = Join-Path $root "release-cloud"
$npmCache = Join-Path $root ".npm-cache"

function Build-CloudBinary {
    param(
        [Parameter(Mandatory = $true)][string]$TargetOS,
        [Parameter(Mandatory = $true)][string]$OutputPath
    )

    $previousGoOS = $env:GOOS
    $previousGoArch = $env:GOARCH
    $previousCgoEnabled = $env:CGO_ENABLED
    try {
        $env:GOOS = $TargetOS
        $env:GOARCH = "amd64"
        $env:CGO_ENABLED = "0"
        Push-Location $cloudDir
        try {
            & go build -trimpath '-ldflags=-s -w' -o $OutputPath .
            if ($LASTEXITCODE -ne 0) {
                throw "Cloud build failed for $TargetOS/amd64 (exit code $LASTEXITCODE)"
            }
        } finally {
            Pop-Location
        }
    } finally {
        $env:GOOS = $previousGoOS
        $env:GOARCH = $previousGoArch
        $env:CGO_ENABLED = $previousCgoEnabled
    }
}

function Remove-Live2dDataPackages {
    param([string]$Live2dRoot)
    if (-not (Test-Path $Live2dRoot)) {
        return
    }
    $resolvedRoot = (Resolve-Path -LiteralPath $Live2dRoot).Path
    $targets = Get-ChildItem -LiteralPath $resolvedRoot -Force | Where-Object {
        $_.Name -eq "covers" -or
        $_.Name -eq "default-models" -or
        $_.Name -eq "model-catalog.json" -or
        $_.Name -like "live2d-widget-model-*"
    }
    foreach ($target in $targets) {
        $resolvedTarget = (Resolve-Path -LiteralPath $target.FullName).Path
        if (-not $resolvedTarget.StartsWith($resolvedRoot)) {
            throw "Refusing to remove path outside Live2D root: $resolvedTarget"
        }
        Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
    }
}

if (-not $SkipInstall) {
    Write-Host "==> Installing dependencies"
    Push-Location $webDir
    npm install --cache $npmCache
    Pop-Location

    Push-Location $appDir
    npm install --cache $npmCache
    Pop-Location
} else {
    Write-Host "==> Skipping dependency install"
}

Write-Host "==> Building web"
Push-Location $webDir
npm run build
Pop-Location

Write-Host "==> Copying web dist into Electron app"
if (Test-Path $bundledDist) {
    Remove-Item -LiteralPath $bundledDist -Recurse -Force
}
Copy-Item -LiteralPath $webDist -Destination $bundledDist -Recurse
Remove-Live2dDataPackages (Join-Path $bundledDist "vendor\live2d-widget")

Write-Host "==> Copying bundled plugins"
$pluginsDir = Join-Path $root "plugins"
$bundledPlugins = Join-Path $appDir "bundled-plugins"
if (Test-Path $bundledPlugins) {
    Remove-Item -LiteralPath $bundledPlugins -Recurse -Force
}
if (Test-Path $pluginsDir) {
    Copy-Item -LiteralPath $pluginsDir -Destination $bundledPlugins -Recurse
}

Write-Host "==> Copying bundled batch plugins"
$batchPluginsDir = Join-Path $root "batch-plugins"
$bundledBatchPlugins = [System.IO.Path]::GetFullPath((Join-Path $appDir "bundled-batch-plugins"))
if ($bundledBatchPlugins -ne [System.IO.Path]::GetFullPath((Join-Path $root "app/bundled-batch-plugins"))) {
    throw "Invalid bundled batch plugin destination"
}
if (Test-Path -LiteralPath $bundledBatchPlugins) {
    Remove-Item -LiteralPath $bundledBatchPlugins -Recurse -Force
}
if (Test-Path -LiteralPath $batchPluginsDir) {
    Copy-Item -LiteralPath $batchPluginsDir -Destination $bundledBatchPlugins -Recurse
}

Write-Host "==> Building cloud server for Linux and Windows"
if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
    throw "Go was not found in PATH. Go 1.22 or newer is required to build the cloud server."
}
if (-not (Test-Path $cloudReleaseDir)) {
    New-Item -ItemType Directory -Path $cloudReleaseDir | Out-Null
}
$linuxCloudBinary = Join-Path $cloudReleaseDir "ranpak-cloud-linux-amd64"
$windowsCloudBinary = Join-Path $cloudReleaseDir "ranpak-cloud-windows-amd64.exe"
Build-CloudBinary -TargetOS "linux" -OutputPath $linuxCloudBinary
Build-CloudBinary -TargetOS "windows" -OutputPath $windowsCloudBinary
Write-Host "    Linux:   $linuxCloudBinary"
Write-Host "    Windows: $windowsCloudBinary"

Write-Host "==> Packaging Windows exe"
if (Test-Path $releaseDir) {
    # Only remove electron-builder artifacts, preserve user files (e.g. Live2D resources)
    $builderArtifacts = Get-ChildItem -LiteralPath $releaseDir -Force | Where-Object {
        $_.Name -eq "win-unpacked" -or
        $_.Name -eq "linux-unpacked" -or
        $_.Name -eq "mac" -or
        $_.Name -like "*.exe" -or
        $_.Name -like "*.exe.blockmap" -or
        $_.Name -like "*.dmg" -or
        $_.Name -like "*.AppImage" -or
        $_.Name -like "builder-*.yml" -or
        $_.Name -like "builder-*.yaml"
    }
    foreach ($artifact in $builderArtifacts) {
        Remove-Item -LiteralPath $artifact.FullName -Recurse -Force
    }
}
Push-Location $appDir
npm run dist:win
Pop-Location

Write-Host "==> Done. Desktop output: $releaseDir"
Write-Host "==> Cloud output: $cloudReleaseDir"

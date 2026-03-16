$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

Write-Host "[1/3] Checking pnpm..." -ForegroundColor Cyan
pnpm --version | Out-Null

Write-Host "[2/3] Installing dependencies..." -ForegroundColor Cyan
pnpm install --frozen-lockfile

Write-Host "[3/3] Building Windows desktop bundle..." -ForegroundColor Cyan
pnpm build:desktop:windows

Write-Host ""
Write-Host "Build complete." -ForegroundColor Green
Write-Host "Artifacts:" -ForegroundColor Green
Write-Host "apps/web/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/"

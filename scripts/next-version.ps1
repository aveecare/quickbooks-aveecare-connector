<#
.SYNOPSIS
  Work out the version the release workflow publishes for the current commit.

.DESCRIPTION
  The next version is one patch above the highest v1.2.3 tag. If package.json declares a
  higher version (someone bumped minor or major by hand), that version is used instead.
  With no tags at all, the package.json version is used.

  Prints nothing when HEAD already carries a version tag (a re-run of an already
  published commit), so the workflow skips publishing it twice.

  -Apply writes the version into package.json, src-tauri/Cargo.toml and src-tauri/Cargo.lock
  (the build reads it from there; the change is not committed).
#>
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

function ConvertTo-SemVer([string]$text) {
  if ($text -match '^v?(\d+)\.(\d+)\.(\d+)$') { return [version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3]) }
  return $null
}

if (git tag --points-at HEAD --list 'v*' | Where-Object { ConvertTo-SemVer $_ }) { return }

$latest = git tag --list 'v*' | ForEach-Object { ConvertTo-SemVer $_ } | Where-Object { $_ } |
  Sort-Object -Descending | Select-Object -First 1
$declaredText = (Get-Content package.json -Raw | ConvertFrom-Json).version
$declared = ConvertTo-SemVer $declaredText
if (-not $declared) { throw "package.json version '$declaredText' is not of the form 1.2.3." }

if (-not $latest -or $declared -gt $latest) { $next = $declared }
else { $next = [version]::new($latest.Major, $latest.Minor, $latest.Build + 1) }
$version = "$($next.Major).$($next.Minor).$($next.Build)"

if ($Apply) {
  $pkg = Get-Content package.json -Raw
  Set-Content package.json ($pkg -replace '"version":\s*"[^"]+"', "`"version`": `"$version`"") -NoNewline
  $cargo = Get-Content src-tauri/Cargo.toml -Raw
  Set-Content src-tauri/Cargo.toml ([regex]::Replace($cargo, '(?m)^version = "[^"]+"', "version = `"$version`"", 1)) -NoNewline
  $lock = Get-Content src-tauri/Cargo.lock -Raw
  $lock = [regex]::Replace($lock, '(name = "aveecare-qb-connector"\r?\nversion = )"[^"]+"', "`$1`"$version`"", 1)
  Set-Content src-tauri/Cargo.lock $lock -NoNewline
}
$version

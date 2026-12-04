# Install the pi-acp prebuilt binary on Windows.
#
#   irm https://raw.githubusercontent.com/luckzylp/pi-acp/main/scripts/install.ps1 | iex
#   .\install.ps1 -Version 0.4.0
#
# The binary is self-contained (Bun runtime embedded): no Node.js, npm or node_modules
# needed. `pi` itself is a separate install - see the README.
[CmdletBinding()]
param(
    [string]$Version = $env:PI_ACP_VERSION,
    [string]$Dir = $env:PI_ACP_INSTALL_DIR
)

$ErrorActionPreference = 'Stop'

$Repo = 'luckzylp/pi-acp'
$BinName = 'pi-acp'

function Get-TargetArch {
    try {
        $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    }
    catch {
        $arch = $env:PROCESSOR_ARCHITECTURE
    }

    switch -Regex ([string]$arch) {
        '^(X64|AMD64)$' { return 'x64' }
        '^(Arm64|ARM64)$' { throw 'Windows on ARM is not supported yet; use the npm install or build from source.' }
        default { throw "Unsupported architecture: $arch" }
    }
}

$arch = Get-TargetArch
$asset = "$BinName-windows-$arch.exe"

if (-not $Dir) {
    # Per-user install location used by other Windows CLI/app installers
    # (%LOCALAPPDATA%\Programs\<app>\bin); no admin rights required.
    $Dir = Join-Path $env:LOCALAPPDATA "Programs\$BinName\bin"
}

if ($Version) {
    $url = "https://github.com/$Repo/releases/download/v$($Version.TrimStart('v'))/$asset"
}
else {
    $url = "https://github.com/$Repo/releases/latest/download/$asset"
}

Write-Host "Installing $BinName ($asset) to $Dir"

New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$dest = Join-Path $Dir "$BinName.exe"
$tmp = "$dest.tmp"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}
catch {
    # Older hosts without TLS 1.2 support; the default protocol is used instead.
}

if (Test-Path $tmp) { Remove-Item -Force $tmp }
try {
    Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
}
catch {
    throw "Download failed: $url`n$($_.Exception.Message)"
}

Move-Item -Force $tmp $dest

$installed = & $dest --version
if (-not $installed) {
    throw "The installed binary did not run: $dest"
}
Write-Host "Installed $BinName $installed"

# Add the install dir to the user PATH (persisted, not machine-wide).
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $userPath) { $userPath = '' }

$entries = $userPath -split ';' | Where-Object { $_ }
if ($entries -notcontains $Dir) {
    $newPath = (@($entries) + $Dir) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    Write-Host "Added $Dir to your user PATH."
}
else {
    Write-Host "$Dir is already on your user PATH."
}

if (($env:Path -split ';') -notcontains $Dir) {
    $env:Path = "$env:Path;$Dir"
    Write-Host "Added $Dir to PATH for this session."
}

Write-Host ''
Write-Host 'Next steps:'
Write-Host '  1. Install pi if you have not already:'
Write-Host '       npm install -g @earendil-works/pi-coding-agent'
Write-Host "  2. Point your ACP client at `"$dest`" as a custom agent."
Write-Host '     Restart the client (or your terminal) so it picks up the new PATH.'

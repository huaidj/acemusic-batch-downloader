param([string]$ToolRoot = '', [switch]$DryRun)
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$name = 'com.acemusic.batchdownloader'
$origin = 'chrome-extension://abiaielnlhijedekadfkfonbpdaajkhf/'
$version = (Get-Content -LiteralPath (Join-Path $project 'manifest.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'The extension has an invalid version.' }
if (!$ToolRoot) {
    $ToolRoot = if (Test-Path -LiteralPath 'F:\DevData') { 'F:\DevData\Tools\ACE-Downloader' } else { Join-Path $env:LOCALAPPDATA 'AceMusicDL\versions' }
}
$installBase = [IO.Path]::GetFullPath($ToolRoot)
$target = Join-Path $installBase $version
$manifestPath = Join-Path $target 'host-manifest.json'
$stateDir = if ($env:ACE_STATE_DIR) { [IO.Path]::GetFullPath($env:ACE_STATE_DIR) } else { Join-Path $env:LOCALAPPDATA 'AceMusicDL' }
$routes = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$name",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$name"
)

$previous = @()
foreach ($key in $routes) {
    $value = if (Test-Path -LiteralPath $key) { (Get-Item -LiteralPath $key).GetValue('') }
    $digest = $null
    if ($value) {
        $installed = Get-Content -LiteralPath $value -Raw | ConvertFrom-Json
        if ($installed.name -ne $name -or $origin -notin $installed.allowed_origins) { throw 'Existing native host identity does not match. Registration was preserved.' }
        $digest = (Get-FileHash -LiteralPath $value).Hash
    }
    $previous += [ordered]@{ key = $key; manifest = $value; sha256 = $digest }
}

if ($DryRun) {
    [ordered]@{ version = $version; toolRoot = $target; nativeManifest = $manifestPath; previous = $previous; preservesActiveProcesses = $true } | ConvertTo-Json -Depth 5
    return
}
if (Test-Path -LiteralPath $target) { throw 'That version directory already exists. Nothing was overwritten.' }
New-Item -ItemType Directory -Path $target | Out-Null
if (!(Test-Path -LiteralPath $stateDir -PathType Container)) { New-Item -ItemType Directory -Path $stateDir | Out-Null }
$records = [Collections.Generic.List[object]]::new()
foreach ($part in @('agent', 'src', 'player', 'design', 'manifest.json')) {
    $source = Join-Path $project $part
    $entry = Get-Item -LiteralPath $source -Force
    $children = if ($entry.PSIsContainer) { @(Get-ChildItem -LiteralPath $source -Recurse -Force) } else { @() }
    if (@($entry) + @($children) | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) { throw 'Refusing to install a redirected source file.' }
    Copy-Item -LiteralPath $source -Destination $target -Recurse
    $files = if ($entry.PSIsContainer) { $children | Where-Object { !$_.PSIsContainer } } else { $entry }
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($project.Length + 1)
        $hash = (Get-FileHash -LiteralPath $file.FullName).Hash
        if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $target $relative)).Hash) { throw ('Code copy mismatch: ' + $relative) }
        $records.Add([ordered]@{ path = $relative; sha256 = $hash })
    }
}

& (Join-Path $PSScriptRoot 'build-host.ps1') -OutputDirectory $target
$build = Get-Content -LiteralPath (Join-Path $target 'host-build.json') -Raw | ConvertFrom-Json
if ((Get-FileHash -LiteralPath $build.executable).Hash -ne $build.sha256) { throw 'The built native host did not match its recorded hash.' }
[ordered]@{ name = $name; description = 'ACE Music local file tools'; path = $build.executable; type = 'stdio'; allowed_origins = @($origin) } |
    ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifestPath -Encoding utf8

[ordered]@{ purpose = 'Side-by-side native host installation'; owner = 'ACE Music downloader'; version = $version; createdAt = [DateTime]::UtcNow.ToString('o');
    previous = $previous; nativeManifest = $manifestPath; hostHash = $build.sha256; files = $records; retention = 'Preserve prior version while it may support active jobs or rollback.' } |
    ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $target 'deployment.json') -Encoding utf8

$switched = @()
try {
    foreach ($item in $previous) {
        if (Test-Path -LiteralPath $item.key) {
            if ((Get-Item -LiteralPath $item.key).GetValue('') -ne $item.manifest) { throw 'Native host registration changed during installation.' }
            if ($item.manifest -and (Get-FileHash -LiteralPath $item.manifest).Hash -ne $item.sha256) { throw 'The previous native host manifest changed during installation.' }
        } elseif ($item.manifest) { throw 'Native host registration was removed during installation.' }
        else { New-Item -Path $item.key -Force | Out-Null }
        Set-ItemProperty -LiteralPath $item.key -Name '(default)' -Value $manifestPath
        $switched += $item
        if ((Get-Item -LiteralPath $item.key).GetValue('') -ne $manifestPath) { throw 'Native host registration could not be read back.' }
    }
} catch {
    foreach ($item in $switched) {
        if ((Get-Item -LiteralPath $item.key).GetValue('') -eq $manifestPath) {
            if ($item.manifest) { Set-ItemProperty -LiteralPath $item.key -Name '(default)' -Value $item.manifest }
            else { Remove-ItemProperty -LiteralPath $item.key -Name '(default)' -ErrorAction SilentlyContinue }
        }
    }
    throw
}
[ordered]@{ version = $version; nativeManifest = $manifestPath; installedFiles = $records.Count; registrations = $switched.Count } | ConvertTo-Json

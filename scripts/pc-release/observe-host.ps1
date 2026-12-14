# Local Windows inventory only. The guest never receives an entry or startup command.
Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'
function Get-RegisteredVolumeSample {
    $entries = @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' | Microsoft.PowerShell.Core\Where-Object { $_.GetValue('DistributionName') -ceq 'EP-Production' })
    if ($entries.Count -ne 1) { throw 'distro-registration' }
    $key = $entries[0]
    if ([int]$key.GetValue('Version',0) -ne 2) { throw 'distro-version' }
    $registration = [guid]::Parse($key.PSChildName)
    $base = [Environment]::ExpandEnvironmentVariables([string]$key.GetValue('BasePath',''))
    if ($base.StartsWith('\\?\')) { $base = $base.Substring(4) }
    if ($base.TrimEnd([char]92) -ine 'D:\WSL\EP-Production') { throw 'registered-path' }
    if ([string]$key.GetValue('VhdFileName','ext4.vhdx') -ine 'ext4.vhdx') { throw 'registered-filename' }
    $path = 'D:\WSL\EP-Production\ext4.vhdx'
    foreach ($directory in @('D:\WSL','D:\WSL\EP-Production')) {
        $dir = Microsoft.PowerShell.Management\Get-Item -LiteralPath $directory -Force
        if (-not $dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'directory-identity' }
    }
    $file = Microsoft.PowerShell.Management\Get-Item -LiteralPath $path -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -le 0) { throw 'disk-file' }

    $files = @(Storage\Get-Volume -FilePath $path)
    $drives = @(Storage\Get-Volume -DriveLetter D)
    if ($files.Count -ne 1 -or $drives.Count -ne 1) { throw 'volume-count' }
    $vol = $files[0]
    if ([string]::IsNullOrWhiteSpace($vol.UniqueId) -or $vol.UniqueId -ine $drives[0].UniqueId -or
        [string]$vol.DriveLetter -ine 'D') { throw 'volume-identity' }
    $drive = [IO.DriveInfo]::new('D:\')
    if (-not $drive.IsReady -or $drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'drive-state' }
    if ($null -eq $vol.SizeRemaining -or $null -eq $vol.Size -or [long]$vol.Size -le 0) { throw 'volume-stat' }
    [long]$bytes = [Math]::Min([long]$vol.SizeRemaining,[long]$drive.AvailableFreeSpace)
    if ($bytes -lt 0 -or $bytes -gt [long]$vol.Size) { throw 'volume-stat' }
    return [pscustomobject]@{registration=$registration; volume=[string]$vol.UniqueId; created=$file.CreationTimeUtc.Ticks; size=[long]$vol.Size; free=$bytes}
}

function Confirm-Running {
    $rows = @(& "$env:SystemRoot\System32\wsl.exe" --list --running --quiet)
    if ($LASTEXITCODE -ne 0) { throw 'inventory' }
    $matched = @($rows | ForEach-Object { $_.Replace([string][char]0,'').Trim().Trim([char]0xFEFF) } |
        Where-Object { $_ -ceq 'EP-Production' })
    if ($matched.Count -ne 1) { throw 'guest-unavailable' }
}

function Write-Observation([string]$box, [byte[]]$key) {
    if ($key.Length -ne 32) { throw 'host-key' }
    Confirm-Running
    $first = Get-RegisteredVolumeSample
    $last = Get-RegisteredVolumeSample
    if ($first.registration -ne $last.registration -or $first.volume -ine $last.volume -or
        $first.created -ne $last.created -or $first.size -ne $last.size) { throw 'volume-drift' }
    Confirm-Running
    $free = [Math]::Min($first.free, $last.free)
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $line = "ep-running-d-v1|$($last.registration)|$now|$free"
    $mac = [Security.Cryptography.HMACSHA256]::new($key)
    try {
        $tag = [BitConverter]::ToString($mac.ComputeHash([Text.Encoding]::ASCII.GetBytes($line))).Replace('-','').ToLowerInvariant()
    } finally { $mac.Dispose() }
    $temp = [IO.Path]::Combine($box, [IO.Path]::GetRandomFileName())
    $dest = [IO.Path]::Combine($box, 'host.txt')
    $stream = [IO.File]::Open($temp, 'CreateNew','Write','None')
    try {
        $raw = [Text.Encoding]::ASCII.GetBytes("$line|$tag")
        $stream.Write($raw,0,$raw.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    if ([IO.File]::Exists($dest)) {
        [IO.File]::Replace($temp, $dest, [System.Management.Automation.Language.NullString]::Value)
    }
    else { [IO.File]::Move($temp,$dest) }
}

try {
    $box = 'D:\EverywherePoster\release'
    $key = [IO.File]::ReadAllBytes([IO.Path]::Combine($env:LOCALAPPDATA,'EverywherePoster','host.key'))
    while ($true) {
        Write-Observation $box $key
        Start-Sleep -Seconds 2
    }
} catch { Write-Output 'STOP host-observation'; exit 1 }

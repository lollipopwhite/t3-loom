# Smart T3 Code <-> Google Drive Sync Script (Windows PowerShell 5.1+)
# Features:
#   - Checks rclone + Google Drive connectivity
#   - Checks T3 Code processes are fully stopped
#   - Schema migration version guard (prevents older T3 Code from loading a newer DB schema)
#   - Auto-detects scenario: FIRST_PUSH / FIRST_PULL / PUSH / PULL / UP_TO_DATE / MERGE (CONFLICT)
#   - True Project + Chat(Thread) level SQLite MERGE with automatic fork/branch preservation
#   - Automatic cross-PC path remapping (UserProfile & equivalent drive roots like C:\Projects <-> D:\Projects)
#   - Fast Scratch workspace sync (auto-excludes node_modules, build artifacts, >25MB binaries)
#   - Optional -Reconnect switch to refresh Google Drive OAuth token after publishing app

param(
    [switch]$Reconnect
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "t3-gdrive-config.ps1")

$T3Root          = Join-Path $env:USERPROFILE ".t3"
$T3UserData      = Join-Path $T3Root "userdata"
$T3Scratch       = Join-Path $T3Root "scratch"
$LocalStateFile  = Join-Path $T3Root "sync-local-state.json"
$LocalBackupRoot = Join-Path $T3Root "sync-backups"
$RemoteRoot      = "{0}:{1}" -f $RemoteName, $RemoteFolder
$MergeScriptPath  = Join-Path $PSScriptRoot "t3-merge-db.mjs"
$BundleScriptPath = Join-Path $PSScriptRoot "t3-scratch-bundle.mjs"
if ($null -eq $SyncScratchBundle) { $SyncScratchBundle = $true }

$RclonePerfArgs = @(
    "--fast-list",
    "--transfers", "$RcloneTransfers",
    "--checkers", "$RcloneCheckers",
    "--drive-chunk-size", "$DriveChunkSize",
    "--drive-pacer-min-sleep", "10ms",
    "--drive-pacer-burst", "200",
    "--skip-links"
)

$ScratchFilterArgs = @(
    "--max-size", "$ScratchMaxFileSize",
    "--exclude", "node_modules/**",
    "--exclude", ".git/**",
    "--exclude", "dist/**",
    "--exclude", "build/**",
    "--exclude", ".wrangler/**",
    "--exclude", ".gradle/**",
    "--exclude", ".next/**",
    "--exclude", ".venv/**",
    "--exclude", "__pycache__/**",
    "--exclude", "target/**",
    "--exclude", "release-builds/**",
    "--exclude", ".cache/**",
    "--exclude", ".idea/**",
    "--exclude", "t3-gdrive-sync/**",
    "--exclude", "slprj/**",
    "--exclude", ".cxx/**",
    "--exclude", "*.apk",
    "--exclude", "*.aab",
    "--exclude", "*.dex"
)

# ---------------------------------------------------------------------------
# Helper Functions
# ---------------------------------------------------------------------------

function Find-RcloneExe {
    $cmd = Get-Command rclone -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $candidates = @(
        (Join-Path $PSScriptRoot "rclone.exe"),
        (Join-Path $PSScriptRoot "bin\rclone.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\rclone.exe")
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { return $c }
    }

    $wingetPkg = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages\Rclone.Rclone*") -Recurse -Filter "rclone.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($wingetPkg) { return $wingetPkg.FullName }

    return $null
}

function Ensure-RcloneReady {
    $exe = Find-RcloneExe
    if (-not $exe) {
        Write-Host "[CHECK] rclone not found (lightweight CLI tool for Google Drive)." -ForegroundColor Yellow
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            $ans = Read-Host "Install rclone automatically via winget now? [Y/n]"
            if ($ans -eq "" -or $ans -match "^[Yy]") {
                Write-Host "Installing Rclone.Rclone via winget..." -ForegroundColor Cyan
                & winget install --id Rclone.Rclone -e --accept-source-agreements --accept-package-agreements
                $exe = Find-RcloneExe
            }
        }
        if (-not $exe) {
            throw "rclone is required. Install it via 'winget install Rclone.Rclone' or place rclone.exe next to this script."
        }
    }
    return $exe
}

function Find-NodeSqliteRuntime {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $prev = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $check = & $nodeCmd.Source -e "try{require('node:sqlite');console.log('OK')}catch{}" 2>$null
            if ($check -eq "OK") {
                return @{ Kind = "node"; Exe = $nodeCmd.Source }
            }
        } finally {
            $ErrorActionPreference = $prev
        }
    }

    $t3Exe = Join-Path $env:LOCALAPPDATA "Programs\t3code\T3 Code (Beta).exe"
    if (Test-Path $t3Exe) {
        return @{ Kind = "electron"; Exe = $t3Exe }
    }
    return $null
}

function Invoke-DbHelper {
    param(
        [Parameter(Mandatory=$true)][hashtable]$Runtime,
        [Parameter(Mandatory=$true)][string[]]$ScriptArgs
    )

    if (-not (Test-Path $MergeScriptPath)) {
        throw "Merge helper not found: $MergeScriptPath"
    }

    $reportFile = Join-Path $env:TEMP ("t3-db-report-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
    try {
        $allArgs = @($MergeScriptPath) + $ScriptArgs + @($reportFile)
        if ($Runtime.Kind -eq "node") {
            $prev = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & $Runtime.Exe @allArgs | Out-Null
                $exitCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prev
            }
            if ($exitCode -ne 0) {
                throw "DB helper failed (exit code $exitCode)."
            }
        } else {
            $prevElectron = $env:ELECTRON_RUN_AS_NODE
            $env:ELECTRON_RUN_AS_NODE = "1"
            try {
                $quoted = ($allArgs | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join " "
                $proc = Start-Process -FilePath $Runtime.Exe -ArgumentList $quoted -NoNewWindow -Wait -PassThru
                if ($proc.ExitCode -ne 0) {
                    throw "DB helper (Electron runtime) failed with exit code $($proc.ExitCode)."
                }
            } finally {
                if ($null -eq $prevElectron) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
                else { $env:ELECTRON_RUN_AS_NODE = $prevElectron }
            }
        }

        if (-not (Test-Path $reportFile)) {
            throw "DB helper did not produce a report file."
        }
        $res = Get-Content -Path $reportFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if (-not $res.ok) {
            throw ("DB helper error: " + $res.error)
        }
        return $res
    } finally {
        if (Test-Path $reportFile) { Remove-Item $reportFile -Force -ErrorAction SilentlyContinue }
    }
}

function Invoke-ScratchBundleSync {
    param(
        [Parameter(Mandatory=$true)][string]$Mode,
        [Parameter(Mandatory=$true)][string]$RcloneExe,
        [Parameter(Mandatory=$true)][hashtable]$DbRuntime,
        [Parameter(Mandatory=$true)][string]$StageDir
    )
    if (-not (Test-Path $BundleScriptPath)) {
        throw "Scratch bundle helper not found: $BundleScriptPath"
    }
    $paramsFile = Join-Path $env:TEMP ("t3-bundle-params-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
    $reportFile = Join-Path $env:TEMP ("t3-bundle-report-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
    try {
        Write-JsonUtf8 -Path $paramsFile -Object ([ordered]@{
            mode          = $Mode
            scratchDir    = $T3Scratch
            rcloneExe     = $RcloneExe
            remoteRoot    = $RemoteRoot
            perfArgs      = $RclonePerfArgs
            scratchConfig = @{ scratchMaxFileSize = $ScratchMaxFileSize; scratchExtraExcludes = "" }
            stageDir      = $StageDir
        })

        $allArgs = @($BundleScriptPath, "sync-bundles", $paramsFile, $reportFile)
        if ($DbRuntime.Kind -eq "node") {
            $prev = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & $DbRuntime.Exe @allArgs | Out-Host
                $exitCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prev
            }
            if ($exitCode -ne 0) { throw "Scratch bundle sync failed (exit code $exitCode)." }
        } else {
            $prevElectron = $env:ELECTRON_RUN_AS_NODE
            $env:ELECTRON_RUN_AS_NODE = "1"
            try {
                $quoted = ($allArgs | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join " "
                $proc = Start-Process -FilePath $DbRuntime.Exe -ArgumentList $quoted -NoNewWindow -Wait -PassThru
                if ($proc.ExitCode -ne 0) { throw "Scratch bundle sync (Electron runtime) failed with exit code $($proc.ExitCode)." }
            } finally {
                if ($null -eq $prevElectron) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
                else { $env:ELECTRON_RUN_AS_NODE = $prevElectron }
            }
        }

        if (-not (Test-Path $reportFile)) { throw "Scratch bundle helper did not produce a report file." }
        $res = Get-Content -Path $reportFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if (-not $res.ok) { throw ("Scratch bundle sync error: " + $res.error) }
        return $res
    } finally {
        if (Test-Path $paramsFile) { Remove-Item $paramsFile -Force -ErrorAction SilentlyContinue }
        if (Test-Path $reportFile) { Remove-Item $reportFile -Force -ErrorAction SilentlyContinue }
    }
}

function Invoke-RcloneQuiet {
    param([string]$RcloneExe, [string[]]$Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $RcloneExe @Arguments 2>$null | Out-Null
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Invoke-RcloneOutput {
    param([string]$RcloneExe, [string[]]$Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & $RcloneExe @Arguments 2>$null
        return @{ ExitCode = $LASTEXITCODE; Output = @($out) }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Invoke-RcloneChecked {
    param([string]$RcloneExe, [string[]]$Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $RcloneExe @Arguments
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    if ($code -ne 0) {
        throw "rclone failed (exit code $code): rclone $($Arguments -join ' ')"
    }
}

function Configure-GDriveRemote {
    param([string]$RcloneExe)

    Write-Host ""
    Write-Host "NOTE: rclone's default shared Google Drive client_id hits Google's 403 rate_limit_exceeded." -ForegroundColor Yellow
    Write-Host "Create your own free Desktop App client_id at: https://console.cloud.google.com/apis/credentials" -ForegroundColor Cyan
    Write-Host "(Enable 'Google Drive API', click 'Publish app' on Audience page so token never expires, create Desktop App ID)" -ForegroundColor Cyan
    Write-Host ""

    $clientId     = (Read-Host "Paste your Google OAuth Client ID (leave blank to try shared ID)").Trim()
    $clientSecret = ""
    if (-not [string]::IsNullOrWhiteSpace($clientId)) {
        $clientSecret = (Read-Host "Paste your Google OAuth Client Secret").Trim()
    }

    Write-Host "Opening browser for Google Drive authorization..." -ForegroundColor Cyan
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $RcloneExe config delete $RemoteName 2>$null | Out-Null
        if (-not [string]::IsNullOrWhiteSpace($clientId)) {
            & $RcloneExe config create $RemoteName drive client_id $clientId client_secret $clientSecret scope drive
        } else {
            & $RcloneExe config create $RemoteName drive scope drive
        }
        $cfgExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    if ($cfgExit -ne 0) {
        throw "Failed to configure Google Drive remote '$RemoteName`:'."
    }
}

function Ensure-GDriveRemoteReady {
    param([string]$RcloneExe)

    $res = Invoke-RcloneOutput $RcloneExe @("listremotes")
    $remotes = $res.Output
    $target = "$RemoteName`:"

    if ($Reconnect -and ($remotes -contains $target)) {
        Write-Host "[RECONNECT] Refreshing Google Drive OAuth token for '$target'..." -ForegroundColor Cyan
        $prev = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & $RcloneExe config reconnect $target
            if ($LASTEXITCODE -ne 0) { throw "rclone config reconnect failed." }
        } finally {
            $ErrorActionPreference = $prev
        }
    }

    if (-not ($remotes -contains $target)) {
        Write-Host ""
        Write-Host "[CHECK] Google Drive remote '$target' is not configured yet (one-time browser login required)." -ForegroundColor Yellow
        $ans = Read-Host "Configure Google Drive now? [Y/n]"
        if ($ans -eq "" -or $ans -match "^[Yy]") {
            Configure-GDriveRemote -RcloneExe $RcloneExe
        } else {
            throw "Google Drive remote '$target' is not configured."
        }
    }

    Write-Host -NoNewline "[CHECK] Testing Google Drive connection ($target)... "
    $pingExit = Invoke-RcloneQuiet $RcloneExe @("lsd", $target, "--contimeout", "10s", "--timeout", "15s", "--retries", "1", "--max-depth", "1")
    if ($pingExit -ne 0) {
        Write-Host "FAILED" -ForegroundColor Red
        Write-Host "Could not reach Google Drive (missing/expired token or shared client_id rate-limited)." -ForegroundColor Yellow
        $reauth = Read-Host "Re-authorize '$target' now? [Y/n]"
        if ($reauth -eq "" -or $reauth -match "^[Yy]") {
            $prev = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & $RcloneExe config reconnect $target
                $rcCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prev
            }
            if ($rcCode -ne 0) {
                Configure-GDriveRemote -RcloneExe $RcloneExe
            }
            $pingExit2 = Invoke-RcloneQuiet $RcloneExe @("lsd", $target, "--contimeout", "10s", "--timeout", "15s", "--retries", "1", "--max-depth", "1")
            if ($pingExit2 -ne 0) {
                Configure-GDriveRemote -RcloneExe $RcloneExe
                $pingExit3 = Invoke-RcloneQuiet $RcloneExe @("lsd", $target, "--contimeout", "10s", "--timeout", "15s", "--retries", "1", "--max-depth", "1")
                if ($pingExit3 -ne 0) {
                    throw "Still unable to connect to Google Drive."
                }
            }
            Write-Host "[CHECK] Google Drive connection OK!" -ForegroundColor Green
        } else {
            throw "Google Drive connection check failed."
        }
    } else {
        Write-Host "OK" -ForegroundColor Green
    }
}

function Get-RunningT3Processes {
    $selfProc = Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction SilentlyContinue
    $ignoreIds = @($PID)
    if ($selfProc -and $selfProc.ParentProcessId) {
        $ignoreIds += $selfProc.ParentProcessId
    }

    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        ($ignoreIds -notcontains $_.ProcessId) -and (
            ($_.Name -like "T3 Code*") -or
            ($_.Name -like "t3-resource-monitor*") -or
            ($_.ExecutablePath -and ($_.ExecutablePath -like "*\t3code\*" -or $_.ExecutablePath -like "*\.t3\userdata\*")) -or
            ($_.CommandLine -and ($_.CommandLine -like "*\t3code\*" -or $_.CommandLine -like "*\.t3\userdata*"))
        )
    }
    return @($procs)
}

function Wait-UntilT3Closed {
    while ($true) {
        $running = Get-RunningT3Processes
        if ($running.Count -eq 0) {
            Write-Host "[CHECK] T3 Code running check: STOPPED (OK)" -ForegroundColor Green
            return
        }

        Write-Host ""
        Write-Host "[BLOCKED] T3 Code is currently running! Close it cleanly (including system tray) before syncing." -ForegroundColor Red
        Write-Host "Detected processes:" -ForegroundColor Yellow
        $running | ForEach-Object {
            Write-Host ("  - PID {0}: {1}" -f $_.ProcessId, $_.Name) -ForegroundColor Yellow
        }
        Write-Host ""
        $choice = Read-Host "Close T3 Code, then press [Enter] to re-check (or type Q to quit)"
        if ($choice -match "^[Qq]") {
            throw "Aborted by user while T3 Code was running."
        }
    }
}

function Assert-T3StillStopped {
    $running = Get-RunningT3Processes
    if ($running.Count -gt 0) {
        throw "T3 Code was started during sync! Aborting to protect database integrity."
    }
}

function Get-DbFingerprint {
    param([string]$Dir)
    $dbPath = Join-Path $Dir "statev2.sqlite"
    if (-not (Test-Path $dbPath)) { return $null }

    $parts = @()
    $dbHash = (Get-FileHash -Path $dbPath -Algorithm SHA256).Hash
    $parts += "db:$dbHash"

    $walPath = Join-Path $Dir "statev2.sqlite-wal"
    if (Test-Path $walPath) {
        $walHash = (Get-FileHash -Path $walPath -Algorithm SHA256).Hash
        $parts += "wal:$walHash"
    }
    return ($parts -join "|")
}

function Get-LatestDbWriteTimeUtc {
    param([string]$Dir)
    $times = @()
    foreach ($name in @("statev2.sqlite", "statev2.sqlite-wal")) {
        $p = Join-Path $Dir $name
        if (Test-Path $p) {
            $times += (Get-Item $p).LastWriteTimeUtc
        }
    }
    if ($times.Count -eq 0) { return $null }
    return ($times | Sort-Object -Descending | Select-Object -First 1)
}

function Read-JsonIfExists {
    param([string]$Path)
    if (Test-Path $Path) {
        return Get-Content -Path $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    return $null
}

function Write-JsonUtf8 {
    param([string]$Path, [object]$Object)
    $parent = Split-Path -Path $Path -Parent
    if ($parent -and -not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $json = $Object | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($Path, $json, [System.Text.UTF8Encoding]::new($false))
}

function Copy-SqliteTriplet {
    param(
        [Parameter(Mandatory=$true)][string]$SourceDir,
        [Parameter(Mandatory=$true)][string]$DestDir,
        [Parameter(Mandatory=$true)][string]$DbFileName
    )
    $srcDb = Join-Path $SourceDir $DbFileName
    if (-not (Test-Path $srcDb)) {
        throw "Database file not found: $srcDb"
    }
    if (-not (Test-Path $DestDir)) {
        New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
    }
    Copy-Item -Path $srcDb -Destination (Join-Path $DestDir $DbFileName) -Force
    foreach ($suffix in @("-wal", "-shm")) {
        $sidecar = "$DbFileName$suffix"
        $s = Join-Path $SourceDir $sidecar
        $d = Join-Path $DestDir $sidecar
        if (Test-Path $s) {
            Copy-Item -Path $s -Destination $d -Force
        } elseif (Test-Path $d) {
            Remove-Item -Path $d -Force
        }
    }
}

function Get-SettingsFilesToSync {
    $files = @("settings.json", "keybindings.json")
    if ($SyncClientUiSettings) {
        $files += "client-settings.json"
    }
    return $files
}

function Backup-LocalState {
    if (-not (Test-Path (Join-Path $T3UserData "statev2.sqlite"))) { return }
    $stamp     = (Get-Date).ToString("yyyyMMdd-HHmmss")
    $backupDir = Join-Path $LocalBackupRoot $stamp
    Write-Host "  Backing up current local DB to $backupDir ..."
    Copy-SqliteTriplet -SourceDir $T3UserData -DestDir $backupDir -DbFileName "statev2.sqlite"
    foreach ($cfg in @("settings.json", "client-settings.json", "keybindings.json")) {
        $src = Join-Path $T3UserData $cfg
        if (Test-Path $src) {
            Copy-Item -Path $src -Destination (Join-Path $backupDir $cfg) -Force
        }
    }
    $oldBackups = Get-ChildItem -Path $LocalBackupRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
    if ($oldBackups.Count -gt $MaxLocalBackups) {
        $oldBackups | Select-Object -Skip $MaxLocalBackups | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-RemotePathExists {
    param([string]$RcloneExe, [string]$RemotePath)
    $code = Invoke-RcloneQuiet $RcloneExe @("lsf", $RemotePath, "--max-depth", "1", "--retries", "1")
    return ($code -eq 0)
}

function Get-BrainExcludeArgs {
    if ($ExcludeBrainTemp) {
        return @(
            "--filter", "+ .system_generated/swarm/**",
            "--filter", "- .system_generated/**",
            "--filter", "- temp/**"
        )
    }
    return @()
}

function Get-LocalMigrationId {
    param([hashtable]$DbRuntime)
    $localDb = Join-Path $T3UserData "statev2.sqlite"
    if (-not $DbRuntime -or -not (Test-Path $localDb)) { return $null }
    try {
        $info = Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("inspect", $localDb)
        return $info.maxMigrationId
    } catch {
        return $null
    }
}

function Assert-SchemaCompatibleForInbound {
    param(
        [object]$LocalMigrationId,
        [object]$RemoteMeta,
        [string]$ActionName
    )
    if ($null -eq $LocalMigrationId -or $null -eq $RemoteMeta -or $null -eq $RemoteMeta.DbMaxMigrationId) {
        return
    }
    $localVer  = [int]$LocalMigrationId
    $remoteVer = [int]$RemoteMeta.DbMaxMigrationId
    if ($remoteVer -gt $localVer) {
        Write-Host ""
        Write-Host "[SCHEMA VERSION WARNING] Cloud database is from a NEWER version of T3 Code!" -ForegroundColor Red
        Write-Host ("  Cloud DB schema version : {0} (from {1})" -f $remoteVer, $RemoteMeta.MachineName) -ForegroundColor Yellow
        Write-Host ("  Local DB schema version : {0} (this PC)" -f $localVer) -ForegroundColor Yellow
        Write-Host "  Please update T3 Code on THIS PC first, then run sync again." -ForegroundColor Yellow
        Write-Host ""
        $ans = Read-Host "Type YES to force $ActionName anyway (NOT recommended), or press Enter to cancel"
        if ($ans -ne "YES") {
            throw "Aborted $ActionName because cloud T3 Code DB schema ($remoteVer) is newer than local ($localVer)."
        }
    } elseif ($localVer -gt $remoteVer) {
        Write-Host ("[NOTE] This PC's T3 Code schema ({0}) is newer than cloud ({1}). Remember to update T3 Code on the other PC too." -f $localVer, $remoteVer) -ForegroundColor Yellow
    }
}

function Invoke-AutoPathRemap {
    param(
        [hashtable]$DbRuntime,
        [object]$RemoteMeta
    )
    if (-not $DbRuntime) { return }
    $localDb = Join-Path $T3UserData "statev2.sqlite"
    if (-not (Test-Path $localDb)) { return }

    $rulesFile = Join-Path $env:TEMP ("t3-path-rules-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
    try {
        $srcProfile = if ($RemoteMeta -and $RemoteMeta.UserProfile) { [string]$RemoteMeta.UserProfile } else { "" }
        $eqRoots = @()
        if ($EquivalentPathRoots) {
            foreach ($grp in $EquivalentPathRoots) {
                if ($grp -and @($grp).Count -ge 2) {
                    $eqRoots += ,@($grp | ForEach-Object { [string]$_ })
                }
            }
        }
        Write-JsonUtf8 -Path $rulesFile -Object ([ordered]@{
            sourceUserProfile = $srcProfile
            targetUserProfile = $env:USERPROFILE
            equivalentRoots   = $eqRoots
        })

        $remapRes = Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("remap-paths", $localDb, $rulesFile)
        if ($remapRes.remappedProjects -and $remapRes.remappedProjects.Count -gt 0) {
            Write-Host ("[PATH REMAP] Automatically adapted {0} project path(s) for this PC:" -f $remapRes.remappedProjects.Count) -ForegroundColor Cyan
            foreach ($p in $remapRes.remappedProjects) {
                Write-Host ("  * {0}: {1} -> {2}" -f $p.title, $p.from, $p.to) -ForegroundColor Cyan
            }
        }
        if ($remapRes.missingProjects -and $remapRes.missingProjects.Count -gt 0) {
            Write-Host "[NOTE] The following project folder(s) do not exist on this PC yet (chat history still works; clone via Git if needed):" -ForegroundColor Yellow
            foreach ($m in $remapRes.missingProjects) {
                Write-Host ("  - {0}: {1}" -f $m.title, $m.workspaceRoot) -ForegroundColor Yellow
            }
        }
    } finally {
        if (Test-Path $rulesFile) { Remove-Item $rulesFile -Force -ErrorAction SilentlyContinue }
    }
}

function Publish-SyncMeta {
    param(
        [string]$RcloneExe,
        [string]$StageDir,
        [string]$ActionLabel,
        [hashtable]$DbRuntime
    )
    $nowUtc   = (Get-Date).ToUniversalTime()
    $nowLocal = Get-Date
    $fp       = Get-DbFingerprint $T3UserData
    $migId    = Get-LocalMigrationId -DbRuntime $DbRuntime
    $syncId   = "{0}_{1}_{2}" -f $nowUtc.ToString("yyyyMMddTHHmmssZ"), $env:COMPUTERNAME, ([guid]::NewGuid().ToString("N").Substring(0, 8))

    $meta = [ordered]@{
        SyncId           = $syncId
        MachineName      = $env:COMPUTERNAME
        UserName         = $env:USERNAME
        UserProfile      = $env:USERPROFILE
        LastAction       = $ActionLabel
        PushedAtUtc      = $nowUtc.ToString("o")
        PushedAtLocal    = $nowLocal.ToString("yyyy-MM-dd HH:mm:ss")
        DbLastWriteUtc   = (Get-LatestDbWriteTimeUtc $T3UserData).ToString("o")
        DbFingerprint    = $fp
        DbSizeBytes      = (Get-Item (Join-Path $T3UserData "statev2.sqlite")).Length
        DbMaxMigrationId = $migId
    }

    $metaStage = Join-Path $StageDir "sync-meta.json"
    Write-JsonUtf8 -Path $metaStage -Object $meta
    Invoke-RcloneChecked $RcloneExe @("copyto", $metaStage, "$RemoteRoot/sync-meta.json")

    Write-JsonUtf8 -Path $LocalStateFile -Object ([ordered]@{
        LastSyncId        = $syncId
        LastDbFingerprint = $fp
        LastAction        = $ActionLabel
        LastActionAt      = $nowLocal.ToString("yyyy-MM-dd HH:mm:ss")
        RemoteRoot        = $RemoteRoot
    })
    return $syncId
}

# ---------------------------------------------------------------------------
# Push, Pull, and Smart Merge Routines
# ---------------------------------------------------------------------------

function Invoke-Push {
    param([string]$RcloneExe, [hashtable]$DbRuntime)

    Assert-T3StillStopped
    $stage = Join-Path $env:TEMP ("t3-gdrive-push-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Path $stage -Force | Out-Null

    try {
        Write-Host ""
        Write-Host ">>> Starting PUSH (Local -> Google Drive)..." -ForegroundColor Cyan

        # 1. Stage + checkpoint DB
        Write-Host "[1/6] Preparing & uploading statev2.sqlite..."
        $dbStage = Join-Path $stage "db"
        Copy-SqliteTriplet -SourceDir $T3UserData -DestDir $dbStage -DbFileName "statev2.sqlite"
        if ($DbRuntime) {
            Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("checkpoint", (Join-Path $dbStage "statev2.sqlite")) | Out-Null
        }
        Invoke-RcloneChecked $RcloneExe (@("sync", $dbStage, "$RemoteRoot/db", "--stats-one-line", "-P") + $RclonePerfArgs)

        # 2. Attachments & browser-artifacts
        Write-Host "[2/6] Syncing attachments & browser-artifacts..."
        foreach ($folder in @("attachments", "browser-artifacts")) {
            $localDir = Join-Path $T3UserData $folder
            if (Test-Path $localDir) {
                Invoke-RcloneChecked $RcloneExe (@("sync", $localDir, "$RemoteRoot/$folder", "--stats-one-line", "-P") + $RclonePerfArgs)
            }
        }

        # 3. Settings
        if ($SyncSettings) {
            $cfgFiles = Get-SettingsFilesToSync
            Write-Host ("[3/6] Uploading settings ({0})..." -f ($cfgFiles -join ", "))
            $cfgStage = Join-Path $stage "settings"
            New-Item -ItemType Directory -Path $cfgStage -Force | Out-Null
            foreach ($cfg in $cfgFiles) {
                $src = Join-Path $T3UserData $cfg
                if (Test-Path $src) {
                    Copy-Item -Path $src -Destination (Join-Path $cfgStage $cfg) -Force
                }
            }
            Invoke-RcloneChecked $RcloneExe (@("sync", $cfgStage, "$RemoteRoot/settings") + $RclonePerfArgs)
        } else {
            Write-Host "[3/6] Skipping settings (disabled in config)."
        }

        # 4. Antigravity provider conversation state
        if ($SyncProviders) {
            Write-Host "[4/6] Syncing provider conversation data (keeping .system_generated/swarm, skipping temp logs)..."
            $agRoot = Join-Path $T3UserData "providers\antigravity"
            if (Test-Path $agRoot) {
                $hashDirs = Get-ChildItem -Path $agRoot -Directory -ErrorAction SilentlyContinue
                foreach ($hd in $hashDirs) {
                    $acpDir = Join-Path $hd.FullName "antigravity-acp"
                    if (-not (Test-Path $acpDir)) { continue }
                    $remoteAcp = "$RemoteRoot/providers/antigravity/$($hd.Name)/antigravity-acp"

                    foreach ($sub in @("conversations", "brain", "annotations")) {
                        $localSub = Join-Path $acpDir $sub
                        if (Test-Path $localSub) {
                            Write-Host "  - Syncing antigravity/$sub ..."
                            $extra = if ($sub -eq "brain") { Get-BrainExcludeArgs } else { @() }
                            Invoke-RcloneChecked $RcloneExe (@("sync", $localSub, "$remoteAcp/$sub", "--stats-one-line", "-P") + $RclonePerfArgs + $extra)
                        }
                    }

                    $sumDb = Join-Path $acpDir "conversation_summaries.db"
                    if (Test-Path $sumDb) {
                        $sumStage = Join-Path $stage ("sum-" + $hd.Name)
                        Copy-SqliteTriplet -SourceDir $acpDir -DestDir $sumStage -DbFileName "conversation_summaries.db"
                        if ($DbRuntime) {
                            Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("checkpoint", (Join-Path $sumStage "conversation_summaries.db")) | Out-Null
                        }
                        Invoke-RcloneChecked $RcloneExe (@("sync", $sumStage, "$remoteAcp/summaries-db") + $RclonePerfArgs)
                    }
                }
            }
        } else {
            Write-Host "[4/6] Skipping provider data (disabled in config)."
        }

        # 5. Scratch workspace files (bundled per-folder .tar.gz or legacy per-file)
        if ($SyncScratch -and (Test-Path $T3Scratch)) {
            if ($SyncScratchBundle -and $DbRuntime) {
                Write-Host "[5/6] Syncing scratch workspace via per-folder .tar.gz bundles (fast mode)..."
                Invoke-ScratchBundleSync -Mode "push" -RcloneExe $RcloneExe -DbRuntime $DbRuntime -StageDir $stage | Out-Null
            } else {
                Write-Host "[5/6] Syncing scratch workspace files (excluding node_modules/build/files>$ScratchMaxFileSize)..."
                Invoke-RcloneChecked $RcloneExe (@("sync", $T3Scratch, "$RemoteRoot/scratch", "--stats-one-line", "-P") + $RclonePerfArgs + $ScratchFilterArgs)
            }
        } else {
            Write-Host "[5/6] Skipping scratch workspace files."
        }

        # 6. Upload sync-meta.json LAST
        Write-Host "[6/6] Updating cloud sync metadata..."
        $syncId = Publish-SyncMeta -RcloneExe $RcloneExe -StageDir $stage -ActionLabel "Push" -DbRuntime $DbRuntime

        Write-Host ""
        Write-Host "[SUCCESS] Push to Google Drive completed!" -ForegroundColor Green
        Write-Host "  SyncId: $syncId"
    } finally {
        if (Test-Path $stage) {
            Remove-Item -Path $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-Pull {
    param([string]$RcloneExe, [object]$RemoteMeta, [hashtable]$DbRuntime, [object]$LocalMigrationId)

    Assert-T3StillStopped
    Assert-SchemaCompatibleForInbound -LocalMigrationId $LocalMigrationId -RemoteMeta $RemoteMeta -ActionName "PULL"

    $stage = Join-Path $env:TEMP ("t3-gdrive-pull-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Path $stage -Force | Out-Null

    try {
        Write-Host ""
        Write-Host ">>> Starting PULL (Google Drive -> Local)..." -ForegroundColor Cyan

        # 1. Download DB into staging FIRST
        Write-Host "[1/6] Downloading statev2.sqlite to staging..."
        $dbStage = Join-Path $stage "db"
        New-Item -ItemType Directory -Path $dbStage -Force | Out-Null
        Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/db", $dbStage, "--stats-one-line", "-P") + $RclonePerfArgs)

        $stagedDb = Join-Path $dbStage "statev2.sqlite"
        if (-not (Test-Path $stagedDb) -or (Get-Item $stagedDb).Length -eq 0) {
            throw "Downloaded statev2.sqlite is missing or empty! Local database was NOT modified."
        }

        # 2. Automatic local backup before overwriting
        Write-Host "[2/6] Backing up & updating local database..."
        Backup-LocalState
        if (-not (Test-Path $T3UserData)) {
            New-Item -ItemType Directory -Path $T3UserData -Force | Out-Null
        }
        Copy-SqliteTriplet -SourceDir $dbStage -DestDir $T3UserData -DbFileName "statev2.sqlite"

        # Automatically adapt project paths for this PC (username / drive root)
        Invoke-AutoPathRemap -DbRuntime $DbRuntime -RemoteMeta $RemoteMeta

        # 3. Attachments & browser-artifacts
        Write-Host "[3/6] Syncing attachments & browser-artifacts..."
        foreach ($folder in @("attachments", "browser-artifacts")) {
            if (Test-RemotePathExists $RcloneExe "$RemoteRoot/$folder") {
                $localDir = Join-Path $T3UserData $folder
                if (-not (Test-Path $localDir)) { New-Item -ItemType Directory -Path $localDir -Force | Out-Null }
                Invoke-RcloneChecked $RcloneExe (@("sync", "$RemoteRoot/$folder", $localDir, "--stats-one-line", "-P") + $RclonePerfArgs)
            }
        }

        # 4. Settings
        if ($SyncSettings -and (Test-RemotePathExists $RcloneExe "$RemoteRoot/settings")) {
            $cfgFiles = Get-SettingsFilesToSync
            Write-Host ("[4/6] Restoring settings ({0})..." -f ($cfgFiles -join ", "))
            $cfgStage = Join-Path $stage "settings"
            New-Item -ItemType Directory -Path $cfgStage -Force | Out-Null
            Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/settings", $cfgStage) + $RclonePerfArgs)
            foreach ($cfg in $cfgFiles) {
                $src = Join-Path $cfgStage $cfg
                if (Test-Path $src) {
                    Copy-Item -Path $src -Destination (Join-Path $T3UserData $cfg) -Force
                }
            }
        } else {
            Write-Host "[4/6] Skipping settings."
        }

        # 5. Antigravity provider conversation data
        if ($SyncProviders -and (Test-RemotePathExists $RcloneExe "$RemoteRoot/providers/antigravity")) {
            Write-Host "[5/6] Syncing provider conversation data (preserving local tokens/device ID)..."
            $lsRes = Invoke-RcloneOutput $RcloneExe @("lsf", "$RemoteRoot/providers/antigravity", "--dirs-only")
            foreach ($line in $lsRes.Output) {
                $hashName = $line.Trim().TrimEnd("/")
                if ([string]::IsNullOrWhiteSpace($hashName)) { continue }
                $remoteAcp = "$RemoteRoot/providers/antigravity/$hashName/antigravity-acp"
                $localAcp  = Join-Path $T3UserData "providers\antigravity\$hashName\antigravity-acp"
                if (-not (Test-Path $localAcp)) { New-Item -ItemType Directory -Path $localAcp -Force | Out-Null }

                foreach ($sub in @("conversations", "brain", "annotations")) {
                    if (Test-RemotePathExists $RcloneExe "$remoteAcp/$sub") {
                        Write-Host "  - Syncing antigravity/$sub ..."
                        $localSub = Join-Path $localAcp $sub
                        if (-not (Test-Path $localSub)) { New-Item -ItemType Directory -Path $localSub -Force | Out-Null }
                        $extra = if ($sub -eq "brain") { Get-BrainExcludeArgs } else { @() }
                        Invoke-RcloneChecked $RcloneExe (@("sync", "$remoteAcp/$sub", $localSub, "--stats-one-line", "-P") + $RclonePerfArgs + $extra)
                    }
                }

                if (Test-RemotePathExists $RcloneExe "$remoteAcp/summaries-db") {
                    $sumStage = Join-Path $stage ("sum-" + $hashName)
                    New-Item -ItemType Directory -Path $sumStage -Force | Out-Null
                    Invoke-RcloneChecked $RcloneExe (@("copy", "$remoteAcp/summaries-db", $sumStage) + $RclonePerfArgs)
                    if (Test-Path (Join-Path $sumStage "conversation_summaries.db")) {
                        Copy-SqliteTriplet -SourceDir $sumStage -DestDir $localAcp -DbFileName "conversation_summaries.db"
                    }
                }
            }
        } else {
            Write-Host "[5/6] Skipping provider data."
        }

        # 6. Scratch workspace files (per-folder .tar.gz bundles with legacy fallback)
        if ($SyncScratch) {
            if ($SyncScratchBundle -and $DbRuntime) {
                Write-Host "[6/6] Pulling scratch workspace via per-folder .tar.gz bundles..."
                $bRes = Invoke-ScratchBundleSync -Mode "pull" -RcloneExe $RcloneExe -DbRuntime $DbRuntime -StageDir $stage
                if ($bRes.fallbackLegacy -and (Test-RemotePathExists $RcloneExe "$RemoteRoot/scratch")) {
                    Write-Host "  [NOTE] No bundle manifest on cloud yet; falling back to legacy scratch copy..." -ForegroundColor Yellow
                    if (-not (Test-Path $T3Scratch)) { New-Item -ItemType Directory -Path $T3Scratch -Force | Out-Null }
                    Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/scratch", $T3Scratch, "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $ScratchFilterArgs)
                }
            } elseif (Test-RemotePathExists $RcloneExe "$RemoteRoot/scratch") {
                Write-Host "[6/6] Syncing scratch workspace files..."
                if (-not (Test-Path $T3Scratch)) { New-Item -ItemType Directory -Path $T3Scratch -Force | Out-Null }
                Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/scratch", $T3Scratch, "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $ScratchFilterArgs)
            }
        } else {
            Write-Host "[6/6] Skipping scratch workspace files."
        }

        $newFp  = Get-DbFingerprint $T3UserData
        $syncId = if ($RemoteMeta -and $RemoteMeta.SyncId) { $RemoteMeta.SyncId } else { "manual-pull-" + (Get-Date).ToString("yyyyMMddHHmmss") }
        Write-JsonUtf8 -Path $LocalStateFile -Object ([ordered]@{
            LastSyncId        = $syncId
            LastDbFingerprint = $newFp
            LastAction        = "Pull"
            LastActionAt      = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
            RemoteRoot        = $RemoteRoot
        })

        Write-Host ""
        Write-Host "[SUCCESS] Pull from Google Drive completed! You can now launch T3 Code." -ForegroundColor Green
    } finally {
        if (Test-Path $stage) {
            Remove-Item -Path $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-Merge {
    param([string]$RcloneExe, [hashtable]$DbRuntime, [object]$RemoteMeta, [object]$LocalMigrationId)

    if (-not $DbRuntime) {
        throw "MERGE requires Node.js 22.5+ or T3 Code installed locally (for node:sqlite)."
    }

    Assert-T3StillStopped
    Assert-SchemaCompatibleForInbound -LocalMigrationId $LocalMigrationId -RemoteMeta $RemoteMeta -ActionName "MERGE"

    $stage = Join-Path $env:TEMP ("t3-gdrive-merge-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Path $stage -Force | Out-Null

    try {
        Write-Host ""
        Write-Host ">>> Starting SMART MERGE (Projects, Chats & Scratch: Local <-> Google Drive)..." -ForegroundColor Cyan

        # 1. Download Cloud DB into staging
        Write-Host "[1/7] Downloading cloud statev2.sqlite for merge..."
        $cloudDbDir = Join-Path $stage "cloud-db"
        New-Item -ItemType Directory -Path $cloudDbDir -Force | Out-Null
        Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/db", $cloudDbDir, "--stats-one-line", "-P") + $RclonePerfArgs)

        $cloudDbPath = Join-Path $cloudDbDir "statev2.sqlite"
        if (-not (Test-Path $cloudDbPath) -or (Get-Item $cloudDbPath).Length -eq 0) {
            throw "Cloud statev2.sqlite is missing or empty. Aborting merge."
        }

        # 2. Run SQLite project + chat merge (with fork/branch preservation)
        Write-Host "[2/7] Merging projects and chat threads..."
        $mergedDbDir  = Join-Path $stage "merged-db"
        New-Item -ItemType Directory -Path $mergedDbDir -Force | Out-Null
        $mergedDbPath = Join-Path $mergedDbDir "statev2.sqlite"
        $localDbPath  = Join-Path $T3UserData "statev2.sqlite"

        $mergeReport = Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("merge-state", $localDbPath, $cloudDbPath, $mergedDbPath)

        Write-Host ""
        Write-Host "  --- Merge Summary (Cloud <-> Local) ---" -ForegroundColor Green
        Write-Host ("  Projects : +{0} added, ~{1} updated from cloud, {2} kept local" -f $mergeReport.projectsAdded.Count, $mergeReport.projectsUpdated.Count, $mergeReport.projectsKeptLocal) -ForegroundColor Green
        Write-Host ("  Chats    : +{0} added, ~{1} updated from cloud, {2} kept local" -f $mergeReport.threadsAdded.Count, $mergeReport.threadsUpdated.Count, $mergeReport.threadsKeptLocal) -ForegroundColor Green
        if ($mergeReport.threadsAdded.Count -gt 0) {
            Write-Host "  Added chats from cloud:" -ForegroundColor DarkGreen
            $mergeReport.threadsAdded | ForEach-Object { Write-Host ("    + {0}" -f $_.title) -ForegroundColor DarkGreen }
        }
        if ($mergeReport.threadsUpdated.Count -gt 0) {
            Write-Host "  Updated chats from cloud:" -ForegroundColor DarkGreen
            $mergeReport.threadsUpdated | ForEach-Object { Write-Host ("    ~ {0}" -f $_.title) -ForegroundColor DarkGreen }
        }
        if ($mergeReport.branchesPreserved -and $mergeReport.branchesPreserved.Count -gt 0) {
            Write-Host ("  [FORK PRESERVED] {0} diverged chat(s) kept BOTH branches (zero messages lost):" -f $mergeReport.branchesPreserved.Count) -ForegroundColor Yellow
            $mergeReport.branchesPreserved | ForEach-Object {
                Write-Host ("    * Preserved {0} branch as: {1} (local-only msgs: {2}, cloud-only msgs: {3})" -f $_.preservedSide, $_.branchTitle, $_.localOnlyMessages, $_.cloudOnlyMessages) -ForegroundColor Yellow
            }
        }
        Write-Host ""

        # 3. Backup local DB, apply merged DB locally, auto-remap paths, then upload merged DB to Google Drive
        Write-Host "[3/7] Backing up local DB, applying merged DB locally, adapting paths, and uploading to cloud..."
        Backup-LocalState
        Copy-SqliteTriplet -SourceDir $mergedDbDir -DestDir $T3UserData -DbFileName "statev2.sqlite"
        Invoke-AutoPathRemap -DbRuntime $DbRuntime -RemoteMeta $RemoteMeta

        # Re-stage the clean checkpointed merged DB for upload
        $uploadDbDir = Join-Path $stage "upload-db"
        Copy-SqliteTriplet -SourceDir $T3UserData -DestDir $uploadDbDir -DbFileName "statev2.sqlite"
        Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("checkpoint", (Join-Path $uploadDbDir "statev2.sqlite")) | Out-Null
        Invoke-RcloneChecked $RcloneExe (@("sync", $uploadDbDir, "$RemoteRoot/db", "--stats-one-line", "-P") + $RclonePerfArgs)

        # 4. Additive two-way merge for attachments & browser-artifacts
        Write-Host "[4/7] Merging attachments & browser-artifacts (two-way union)..."
        foreach ($folder in @("attachments", "browser-artifacts")) {
            $localDir = Join-Path $T3UserData $folder
            if (-not (Test-Path $localDir)) { New-Item -ItemType Directory -Path $localDir -Force | Out-Null }
            if (Test-RemotePathExists $RcloneExe "$RemoteRoot/$folder") {
                Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/$folder", $localDir, "--update", "--stats-one-line", "-P") + $RclonePerfArgs)
            }
            Invoke-RcloneChecked $RcloneExe (@("copy", $localDir, "$RemoteRoot/$folder", "--update", "--stats-one-line", "-P") + $RclonePerfArgs)
        }

        # 5. Settings & Provider data
        if ($SyncSettings) {
            $cfgFiles = Get-SettingsFilesToSync
            $cfgStage = Join-Path $stage "settings"
            New-Item -ItemType Directory -Path $cfgStage -Force | Out-Null
            if (Test-RemotePathExists $RcloneExe "$RemoteRoot/settings") {
                Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/settings", $cfgStage) + $RclonePerfArgs)
            }
            foreach ($cfg in $cfgFiles) {
                $l = Join-Path $T3UserData $cfg
                $r = Join-Path $cfgStage $cfg
                if ((Test-Path $r) -and (-not (Test-Path $l) -or (Get-Item $r).LastWriteTimeUtc -gt (Get-Item $l).LastWriteTimeUtc)) {
                    Copy-Item -Path $r -Destination $l -Force
                } elseif (Test-Path $l) {
                    Copy-Item -Path $l -Destination $r -Force
                }
            }
            Invoke-RcloneChecked $RcloneExe (@("sync", $cfgStage, "$RemoteRoot/settings") + $RclonePerfArgs)
        }

        if ($SyncProviders) {
            Write-Host "[5/7] Merging provider conversation data (two-way union, keeping .system_generated/swarm)..."
            $hashSet = New-Object System.Collections.Generic.HashSet[string]
            $localAg = Join-Path $T3UserData "providers\antigravity"
            if (Test-Path $localAg) {
                Get-ChildItem -Path $localAg -Directory -ErrorAction SilentlyContinue | ForEach-Object { [void]$hashSet.Add($_.Name) }
            }
            if (Test-RemotePathExists $RcloneExe "$RemoteRoot/providers/antigravity") {
                $lsRes = Invoke-RcloneOutput $RcloneExe @("lsf", "$RemoteRoot/providers/antigravity", "--dirs-only")
                foreach ($line in $lsRes.Output) {
                    $h = $line.Trim().TrimEnd("/")
                    if (-not [string]::IsNullOrWhiteSpace($h)) { [void]$hashSet.Add($h) }
                }
            }

            foreach ($hashName in $hashSet) {
                $localAcp  = Join-Path $T3UserData "providers\antigravity\$hashName\antigravity-acp"
                $remoteAcp = "$RemoteRoot/providers/antigravity/$hashName/antigravity-acp"
                if (-not (Test-Path $localAcp)) { New-Item -ItemType Directory -Path $localAcp -Force | Out-Null }

                foreach ($sub in @("conversations", "brain", "annotations")) {
                    Write-Host "  - Merging antigravity/$sub ..."
                    $localSub = Join-Path $localAcp $sub
                    if (-not (Test-Path $localSub)) { New-Item -ItemType Directory -Path $localSub -Force | Out-Null }
                    $extra = if ($sub -eq "brain") { Get-BrainExcludeArgs } else { @() }
                    if (Test-RemotePathExists $RcloneExe "$remoteAcp/$sub") {
                        Invoke-RcloneChecked $RcloneExe (@("copy", "$remoteAcp/$sub", $localSub, "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $extra)
                    }
                    Invoke-RcloneChecked $RcloneExe (@("copy", $localSub, "$remoteAcp/$sub", "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $extra)
                }

                $localSum = Join-Path $localAcp "conversation_summaries.db"
                $hasRemoteSum = Test-RemotePathExists $RcloneExe "$remoteAcp/summaries-db"
                $sumStageCloud = Join-Path $stage ("sum-cloud-" + $hashName)
                $sumStageOut   = Join-Path $stage ("sum-out-" + $hashName)
                New-Item -ItemType Directory -Path $sumStageCloud -Force | Out-Null
                New-Item -ItemType Directory -Path $sumStageOut -Force | Out-Null

                if ($hasRemoteSum) {
                    Invoke-RcloneChecked $RcloneExe (@("copy", "$remoteAcp/summaries-db", $sumStageCloud) + $RclonePerfArgs)
                }
                $remoteSumFile = Join-Path $sumStageCloud "conversation_summaries.db"
                if ((Test-Path $localSum) -and (Test-Path $remoteSumFile)) {
                    $outSumFile = Join-Path $sumStageOut "conversation_summaries.db"
                    Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("merge-summaries", $localSum, $remoteSumFile, $outSumFile) | Out-Null
                    Copy-SqliteTriplet -SourceDir $sumStageOut -DestDir $localAcp -DbFileName "conversation_summaries.db"
                    Invoke-RcloneChecked $RcloneExe (@("sync", $sumStageOut, "$remoteAcp/summaries-db") + $RclonePerfArgs)
                } elseif (Test-Path $remoteSumFile) {
                    Copy-SqliteTriplet -SourceDir $sumStageCloud -DestDir $localAcp -DbFileName "conversation_summaries.db"
                } elseif (Test-Path $localSum) {
                    Copy-SqliteTriplet -SourceDir $localAcp -DestDir $sumStageOut -DbFileName "conversation_summaries.db"
                    Invoke-DbHelper -Runtime $DbRuntime -ScriptArgs @("checkpoint", (Join-Path $sumStageOut "conversation_summaries.db")) | Out-Null
                    Invoke-RcloneChecked $RcloneExe (@("sync", $sumStageOut, "$remoteAcp/summaries-db") + $RclonePerfArgs)
                }
            }
        } else {
            Write-Host "[5/7] Skipping provider data (disabled in config)."
        }

        # 6. Two-way union merge for Scratch workspace files
        if ($SyncScratch) {
            if (-not (Test-Path $T3Scratch)) { New-Item -ItemType Directory -Path $T3Scratch -Force | Out-Null }
            if ($SyncScratchBundle -and $DbRuntime) {
                Write-Host "[6/7] Merging scratch workspace via per-folder .tar.gz bundles (file-level newer mtime union)..."
                $mRes = Invoke-ScratchBundleSync -Mode "merge" -RcloneExe $RcloneExe -DbRuntime $DbRuntime -StageDir $stage
                if ($mRes.fallbackLegacy) {
                    if (Test-RemotePathExists $RcloneExe "$RemoteRoot/scratch") {
                        Write-Host "  [NOTE] First-time bundle migration: merging legacy cloud scratch first..." -ForegroundColor Yellow
                        Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/scratch", $T3Scratch, "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $ScratchFilterArgs)
                    }
                    Invoke-ScratchBundleSync -Mode "push" -RcloneExe $RcloneExe -DbRuntime $DbRuntime -StageDir $stage | Out-Null
                }
            } else {
                Write-Host "[6/7] Merging scratch workspace files (two-way union, excluding node_modules/build/files>$ScratchMaxFileSize)..."
                if (Test-RemotePathExists $RcloneExe "$RemoteRoot/scratch") {
                    Invoke-RcloneChecked $RcloneExe (@("copy", "$RemoteRoot/scratch", $T3Scratch, "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $ScratchFilterArgs)
                }
                Invoke-RcloneChecked $RcloneExe (@("copy", $T3Scratch, "$RemoteRoot/scratch", "--update", "--stats-one-line", "-P") + $RclonePerfArgs + $ScratchFilterArgs)
            }
        } else {
            Write-Host "[6/7] Skipping scratch workspace files."
        }

        # 7. Publish unified sync metadata
        Write-Host "[7/7] Updating cloud sync metadata..."
        $syncId = Publish-SyncMeta -RcloneExe $RcloneExe -StageDir $stage -ActionLabel "Merge" -DbRuntime $DbRuntime

        Write-Host ""
        Write-Host "[SUCCESS] Smart MERGE completed! Both this PC and Google Drive now have the merged projects, chats & scratch files." -ForegroundColor Green
        Write-Host "  SyncId: $syncId"
    } finally {
        if (Test-Path $stage) {
            Remove-Item -Path $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

# ---------------------------------------------------------------------------
# Main Entry: Pre-flight Checks -> Scenario Analysis -> Action
# ---------------------------------------------------------------------------

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "       T3 Code <-> Google Drive Smart Sync" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "PC Name        : $env:COMPUTERNAME ($env:USERPROFILE)"
Write-Host "Cloud Target   : $RemoteRoot"
Write-Host ""

# Step 1: Check rclone, SQLite merge runtime, and Google Drive connectivity
$rcloneExe = Ensure-RcloneReady
Write-Host "[CHECK] rclone found: $rcloneExe" -ForegroundColor Green

$dbRuntime = Find-NodeSqliteRuntime
if ($dbRuntime) {
    Write-Host ("[CHECK] SQLite Merge & Path Engine: READY ({0})" -f $dbRuntime.Kind) -ForegroundColor Green
} else {
    Write-Host "[CHECK] SQLite Merge & Path Engine: UNAVAILABLE (install Node.js 22+ to enable MERGE/auto-path)" -ForegroundColor Yellow
}

Ensure-GDriveRemoteReady -RcloneExe $rcloneExe

# Step 2: Check T3 Code is not running
Wait-UntilT3Closed

# Step 3: Compare Local & Cloud states
Write-Host "[CHECK] Inspecting local and cloud sync status..." -ForegroundColor Cyan

$localDbPath      = Join-Path $T3UserData "statev2.sqlite"
$hasLocalDb       = Test-Path $localDbPath
$localState       = Read-JsonIfExists $LocalStateFile
$localFp          = if ($hasLocalDb) { Get-DbFingerprint $T3UserData } else { $null }
$localWrite       = if ($hasLocalDb) { (Get-LatestDbWriteTimeUtc $T3UserData).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss") } else { "N/A" }
$localMigrationId = Get-LocalMigrationId -DbRuntime $dbRuntime

$tempMeta = Join-Path $env:TEMP ("t3-meta-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
$remoteMeta = $null
try {
    $metaCode = Invoke-RcloneQuiet $rcloneExe @("copyto", "$RemoteRoot/sync-meta.json", $tempMeta, "--retries", "1")
    if ($metaCode -eq 0 -and (Test-Path $tempMeta)) {
        $remoteMeta = Read-JsonIfExists $tempMeta
    }
} finally {
    if (Test-Path $tempMeta) { Remove-Item $tempMeta -Force -ErrorAction SilentlyContinue }
}

$hasRemote = ($null -ne $remoteMeta)

$localChanged = $false
if ($hasLocalDb) {
    if (-not $localState -or -not $localState.LastDbFingerprint) {
        $localChanged = $true
    } elseif ($localFp -ne $localState.LastDbFingerprint) {
        $localChanged = $true
    }
}

$remoteChanged = $false
if ($hasRemote) {
    if (-not $localState -or -not $localState.LastSyncId) {
        $remoteChanged = $true
    } elseif ($remoteMeta.SyncId -ne $localState.LastSyncId) {
        $remoteChanged = $true
    }
}

Write-Host ""
Write-Host "------------------ SYNC STATUS ------------------" -ForegroundColor DarkCyan
if ($hasLocalDb) {
    $localSizeMB = [math]::Round((Get-Item $localDbPath).Length / 1MB, 2)
    $localTag = if ($localChanged) { "MODIFIED since last sync" } else { "Unchanged" }
    $localVerStr = if ($null -ne $localMigrationId) { " | Schema v$localMigrationId" } else { "" }
    Write-Host ("Local  DB : {0} MB{1} | Updated: {2} | {3}" -f $localSizeMB, $localVerStr, $localWrite, $localTag)
} else {
    Write-Host "Local  DB : NOT FOUND (new T3 install)"
}

if ($hasRemote) {
    $remoteSizeMB = [math]::Round($remoteMeta.DbSizeBytes / 1MB, 2)
    $remoteTag = if ($remoteChanged) { "NEWER snapshot available" } else { "Matches last sync" }
    $remoteVerStr = if ($null -ne $remoteMeta.DbMaxMigrationId) { " | Schema v$($remoteMeta.DbMaxMigrationId)" } else { "" }
    Write-Host ("Cloud  DB : {0} MB{1} | Pushed : {2} by {3} | {4}" -f $remoteSizeMB, $remoteVerStr, $remoteMeta.PushedAtLocal, $remoteMeta.MachineName, $remoteTag)
    if ($remoteMeta.UserProfile -and ($remoteMeta.UserProfile -ne $env:USERPROFILE)) {
        Write-Host ("[AUTO-PATH] Different user profile detected ({0} -> {1}): paths will be remapped automatically." -f $remoteMeta.UserProfile, $env:USERPROFILE) -ForegroundColor Cyan
    }
} else {
    Write-Host "Cloud  DB : EMPTY (no snapshot on Google Drive yet)"
}
Write-Host "-------------------------------------------------" -ForegroundColor DarkCyan
Write-Host ""

# Step 4: Determine Scenario & Prompt Action
if (-not $hasLocalDb -and -not $hasRemote) {
    Write-Host "[INFO] Neither local PC nor Google Drive has a T3 database yet. Open T3 Code once first." -ForegroundColor Yellow
    exit 0
}

$scenario = ""
if (-not $hasRemote -and $hasLocalDb) {
    $scenario = "FIRST_PUSH"
} elseif (-not $hasLocalDb -and $hasRemote) {
    $scenario = "FIRST_PULL"
} elseif (-not $remoteChanged -and -not $localChanged) {
    $scenario = "UP_TO_DATE"
} elseif (-not $remoteChanged -and $localChanged) {
    $scenario = "PUSH"
} elseif ($remoteChanged -and -not $localChanged) {
    $scenario = "PULL"
} else {
    $scenario = "CONFLICT"
}

switch ($scenario) {
    "FIRST_PUSH" {
        Write-Host "[RECOMMENDED] PUSH (First-time upload: Local -> Google Drive)" -ForegroundColor Green
        $ans = Read-Host "Press [Enter] to PUSH now, or type Q to cancel"
        if ($ans -eq "") { Invoke-Push -RcloneExe $rcloneExe -DbRuntime $dbRuntime }
        else { Write-Host "Cancelled." }
    }
    "FIRST_PULL" {
        Write-Host "[RECOMMENDED] PULL (First-time download: Google Drive -> This PC)" -ForegroundColor Green
        $ans = Read-Host "Press [Enter] to PULL now, or type Q to cancel"
        if ($ans -eq "") { Invoke-Pull -RcloneExe $rcloneExe -RemoteMeta $remoteMeta -DbRuntime $dbRuntime -LocalMigrationId $localMigrationId }
        else { Write-Host "Cancelled." }
    }
    "PUSH" {
        Write-Host "[RECOMMENDED] PUSH (Local has new chats/projects, Google Drive has no newer changes)" -ForegroundColor Green
        Write-Host "  [Enter] PUSH  (Local -> Google Drive)"
        Write-Host "  [M]     MERGE (Combine projects, chats & scratch from both sides, then update both)"
        Write-Host "  [2]     Force PULL (discard local changes, auto-backup first)"
        Write-Host "  [Q]     Cancel"
        $ans = Read-Host "Choose"
        if ($ans -eq "" -or $ans -eq "1") { Invoke-Push -RcloneExe $rcloneExe -DbRuntime $dbRuntime }
        elseif ($ans -match "^[Mm]") { Invoke-Merge -RcloneExe $rcloneExe -DbRuntime $dbRuntime -RemoteMeta $remoteMeta -LocalMigrationId $localMigrationId }
        elseif ($ans -eq "2") { Invoke-Pull -RcloneExe $rcloneExe -RemoteMeta $remoteMeta -DbRuntime $dbRuntime -LocalMigrationId $localMigrationId }
        else { Write-Host "Cancelled." }
    }
    "PULL" {
        Write-Host "[RECOMMENDED] PULL (Google Drive has newer data from $($remoteMeta.MachineName), local is unchanged)" -ForegroundColor Green
        Write-Host "  [Enter] PULL  (Google Drive -> Local, with auto-backup)"
        Write-Host "  [M]     MERGE (Combine projects, chats & scratch from both sides, then update both)"
        Write-Host "  [1]     Force PUSH (overwrite Google Drive with local)"
        Write-Host "  [Q]     Cancel"
        $ans = Read-Host "Choose"
        if ($ans -eq "" -or $ans -eq "2") { Invoke-Pull -RcloneExe $rcloneExe -RemoteMeta $remoteMeta -DbRuntime $dbRuntime -LocalMigrationId $localMigrationId }
        elseif ($ans -match "^[Mm]") { Invoke-Merge -RcloneExe $rcloneExe -DbRuntime $dbRuntime -RemoteMeta $remoteMeta -LocalMigrationId $localMigrationId }
        elseif ($ans -eq "1") { Invoke-Push -RcloneExe $rcloneExe -DbRuntime $dbRuntime }
        else { Write-Host "Cancelled." }
    }
    "UP_TO_DATE" {
        Write-Host "[UP TO DATE] Local PC and Google Drive are already in sync! Nothing to do." -ForegroundColor Green
        Write-Host "  [Enter] Exit"
        Write-Host "  [M]     MERGE anyway"
        Write-Host "  [1]     Force PUSH anyway"
        Write-Host "  [2]     Force PULL anyway"
        $ans = Read-Host "Choose"
        if ($ans -match "^[Mm]") { Invoke-Merge -RcloneExe $rcloneExe -DbRuntime $dbRuntime -RemoteMeta $remoteMeta -LocalMigrationId $localMigrationId }
        elseif ($ans -eq "1") { Invoke-Push -RcloneExe $rcloneExe -DbRuntime $dbRuntime }
        elseif ($ans -eq "2") { Invoke-Pull -RcloneExe $rcloneExe -RemoteMeta $remoteMeta -DbRuntime $dbRuntime -LocalMigrationId $localMigrationId }
        else { Write-Host "Exited." }
    }
    "CONFLICT" {
        Write-Host "[BOTH SIDES CHANGED] This PC AND $($remoteMeta.MachineName) both have updates!" -ForegroundColor Yellow
        Write-Host "[RECOMMENDED] MERGE (Keep different projects/chats from BOTH PCs; auto-preserve diverged chat branches)" -ForegroundColor Green
        Write-Host "  [Enter] MERGE (Recommended! Merge Local + Cloud, auto-backup local, update both sides)"
        Write-Host "  [1]     PULL  (Overwrite local with $($remoteMeta.MachineName) from $($remoteMeta.PushedAtLocal), auto-backup first)"
        Write-Host "  [2]     PUSH  (Overwrite Google Drive with this PC's version from $localWrite)"
        Write-Host "  [Q]     Cancel (do nothing)"
        $ans = Read-Host "Choose [Enter=MERGE / 1 / 2 / Q]"
        if ($ans -eq "" -or $ans -match "^[Mm]") { Invoke-Merge -RcloneExe $rcloneExe -DbRuntime $dbRuntime -RemoteMeta $remoteMeta -LocalMigrationId $localMigrationId }
        elseif ($ans -eq "1") { Invoke-Pull -RcloneExe $rcloneExe -RemoteMeta $remoteMeta -DbRuntime $dbRuntime -LocalMigrationId $localMigrationId }
        elseif ($ans -eq "2") { Invoke-Push -RcloneExe $rcloneExe -DbRuntime $dbRuntime }
        else { Write-Host "Cancelled." }
    }
}
